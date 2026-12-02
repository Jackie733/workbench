import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../core/code_lock.ts";
import { addDiscussion, getRequirement, saveAgentRunContext, setRequirementNeedsHuman, startAgentRunWithReservation } from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { canonicalRoot, resolveSafePath } from "../../core/fs.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { resolveCodeRoot } from "../../core/sandbox.ts";
import { screenshotStagingDir } from "../../core/screenshots.ts";
import { MAX_RUN_LOG_BYTES, WORKBENCH_DIR, type AgentRunRecord, type RequirementDetail, type RunContextSnapshot, type RunTokenUsage } from "../../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";
import { evaluateApproval } from "../../core/validity.ts";
import { prepareSandboxConflictResolution, syncCleanSandboxBeforeFirstImplement, syncRequirementMirrorToSandbox } from "../../core/worktree.ts";
import { buildHarnessCommand, buildHarnessIsolationEnv, buildOpencodeNonInteractiveConfig, ensureWbShim, resolveRunTimeouts } from "../harness_cmd.ts";
import { estimateTokens, resolveModelSpec, resolveQuotaPool } from "../pricing.ts";
import { readHubConfig } from "../registry.ts";
import { resolveRouteCandidates } from "../routing.ts";
import { driveCodexAppServerProcess } from "../codex_app_server.ts";
import { driveOpencodeAcpProcess } from "../opencode_acp.ts";
import { createHarnessStreamAdapter, stripCliNoise } from "../stream_adapters.ts";
import { isModelCoolingDown } from "../telemetry.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessId, ModelTarget } from "../types.ts";
import { finalizeRequirementRun } from "./requirement_finalize.ts";
import { prepareRequirementHandoff } from "./requirement_handoff.ts";
import { resolveChainStartSignature } from "./attention.ts";
import { type ActiveJob, type ExecutorHost, globalActiveRunIds, type StartRunInput } from "./types.ts";

export async function executeRequirementRun(
  host: ExecutorHost,
  input: StartRunInput,
): Promise<{ run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget }> {
  const base = canonicalRoot(input.root);
  const id = input.requirementId;

  const isAskTrack = input.action === "ask";
  for (const job of host.activeJobs.values()) {
    if (job.root !== base || job.requirementId !== id) continue;
    // 双轨并发：只读探讨（ask）与主任务执行（design/implement/fix/review）互不互斥，仅同轨道内串行。
    if ((job.action === "ask") === isAskTrack) {
      throw new WorkbenchError(
        "revision_conflict",
        isAskTrack
          ? `${id} 当前已有正在进行的提问探讨（${job.target.harness}/${job.target.model}），请等待回复完成或先停止`
          : `${id} 当前已有正在执行的 Agent 任务（${job.target.harness}/${job.target.model}），请等待完成或先终止`,
      );
    }
  }

  const prefs = host.getHubPreferences?.();
  const harnesses = await host.getHarnesses(false);
  const activeRouting = host.resolveProjectRouting(base);
  const cfg = prefs?.outputLanguage !== undefined && prefs?.observability !== undefined ? null : readHubConfig();
  const hubOutputLanguage = prefs?.outputLanguage ?? cfg?.outputLanguage;
  const observability = prefs?.observability ?? cfg?.observability;

  const codeRoot = resolveCodeRoot(base, id);
  // ask 属于无副作用的轻量只读探讨，不抢占 codeRoot 读写锁，允许在编码/验证等任务运行期间并发提问。
  const lockMode =
    input.action === "implement" || input.action === "fix"
      ? ("write" as const)
      : input.action === "review"
        ? ("read" as const)
        : null;
  const codeRootLockLease = lockMode
    ? acquireCodeRootLock(codeRoot, lockMode, { kind: input.action, requirementId: id })
    : undefined;

  try {
    let currentDetail = getRequirement(base, id, {
      currentCodeSnapshotHash: (await observeGitSnapshot(codeRoot))?.fingerprint ?? null,
    });
    if (input.action === "fix" && input.resolveConflict && currentDetail.state.stage === "done") {
      currentDetail = await prepareSandboxConflictResolution(base, id);
    }
    if (input.action === "implement" || input.action === "fix") {
      const stage = currentDetail.state.stage;
      if (stage !== "coding") {
        throw new WorkbenchError(
          "approval_required",
          `${id} 当前阶段（${stage}）不能执行 ${input.action}；必须先由人类批准方案或启用快速通道进入编码阶段`,
        );
      }
      const approval = evaluateApproval(currentDetail.state);
      if (!approval.valid) {
        throw new WorkbenchError(
          "approval_required",
          `${id} 尚未获得有效方案批准：${approval.reason ?? "请先由人类批准方案"}`,
        );
      }
    }

    // FLOW §2.1: before first `implement` on a clean isolated sandbox with zero ahead commits, auto fast-forward to latest main.
    const preRunsList = currentDetail.state.agentRuns ?? [];
    if (
      input.action === "implement" &&
      codeRoot !== base &&
      !preRunsList.some((r) => r.action === "implement" || r.action === "fix")
    ) {
      const synced = await syncCleanSandboxBeforeFirstImplement(base, id, {
        parentLeaseId: codeRootLockLease?.id,
      }).catch(() => ({ synced: false }));
      if (synced.synced) {
        currentDetail = getRequirement(base, id, {
          currentCodeSnapshotHash: (await observeGitSnapshot(codeRoot))?.fingerprint ?? null,
        });
      }
    }

    const tier = currentDetail.state.tier;
    const runsList = currentDetail.state.agentRuns ?? [];
    const prevRun = runsList.slice(-1)[0] ?? null;

  let sessionAffinityApplied = false;
  let override: Partial<ModelTarget> | null = input.reviewFormatRescue
    ? {
        harness: input.reviewFormatRescue.harness,
        model: input.reviewFormatRescue.model,
        reasoningEffort: input.reviewFormatRescue.reasoningEffort,
      }
    : input.harness && input.model
      ? { harness: input.harness as ModelTarget["harness"], model: input.model, reasoningEffort: input.reasoningEffort }
      : input.reasoningEffort
        ? { reasoningEffort: input.reasoningEffort }
        : null;

  const tierCandidates = resolveRouteCandidates(activeRouting, harnesses, input.action, tier);
  const tierCandidateKeys = new Set(tierCandidates.map((c) => `${c.harness}::${c.model}`));

  // Session affinity: keep design/implement/fix single-threaded on the active tier's most recent lead runner
  // (never locking back onto a standard model after the user escalated to SOTA tier).
  if (
    !override &&
    !input.useFallback &&
    !input.forceFreshSession &&
    input.dispatchReasonOverride !== "sota_escalate" &&
    (input.action === "implement" || input.action === "fix")
  ) {
    const lastLeadRun = [...runsList]
      .reverse()
      .find(
        (r) =>
          (r.action === "implement" || r.action === "fix" || r.action === "design") &&
          r.status !== "cancelled" &&
          !r.rateLimited &&
          !r.errorSummary?.includes("模型不可用") &&
          tierCandidateKeys.has(`${r.harness}::${r.model}`),
      );
    const isRunnable =
      lastLeadRun &&
      (harnesses.some((h) => h.id === lastLeadRun.harness && h.installed) || Boolean(host.commandBuilder));
    if (lastLeadRun && isRunnable && !isModelCoolingDown(lastLeadRun.harness, lastLeadRun.model)) {
      sessionAffinityApplied = true;
      override = {
        harness: lastLeadRun.harness as HarnessId,
        model: lastLeadRun.model,
        ...(input.reasoningEffort
          ? { reasoningEffort: input.reasoningEffort }
          : lastLeadRun.reasoningEffort
            ? { reasoningEffort: lastLeadRun.reasoningEffort as ModelTarget["reasoningEffort"] }
            : {}),
      };
    }
  }

  const candidates = resolveRouteCandidates(activeRouting, harnesses, input.action, tier, override);
  let target = candidates[0]!;
  if (
    input.useFallback &&
    prevRun &&
    !(input.autoFallbackAttempt && input.autoFallbackAttempt > 0 && input.harness && input.model)
  ) {
    const next = candidates.find((c) => `${c.harness}::${c.model}` !== `${prevRun.harness}::${prevRun.model}`);
    if (next) target = next;
  }

  // Persist human discussion/annotation if supplied before execution (skip on automatic retries/auto-revise)
  if (
    input.message?.trim() &&
    !(input.autoFallbackAttempt && input.autoFallbackAttempt > 0) &&
    !input.isInternalRetry &&
    !input.forcePlainText &&
    !input.reviewFormatRescue &&
    input.dispatchReasonOverride !== "auto_design_revise" &&
    (input.action === "ask" || input.mode === "refine" || input.action === "design")
  ) {
    const isAskAction = input.action === "ask";
    const isBatchRefineSummary = input.mode === "refine" && Boolean(input.anchorIds && input.anchorIds.length > 0);
    await addDiscussion(base, id, {
      actor: "human",
      mode: isAskAction ? "ask" : "refine",
      kind: isAskAction ? "chat" : isBatchRefineSummary ? "refine_summary" : "chat",
      message: input.message.trim(),
      anchor: input.anchor,
      ...(!isAskAction ? { resolved: true } : {}),
    });
  }

  const {
    isDesignReview, handoffMd, postHandoffDetail, outputLanguage, composition,
    canResumeSameHarness, canResumeReviewSession, resumedSessionId, handoffMode, parentRunId, dispatchReason,
    projectContext, preSpecMarkdown, preDesignMarkdown, prompt, providerSessionKey,
  } = await prepareRequirementHandoff({
    host, input, base, id, codeRoot, currentDetail, runsList, prevRun, target, hubOutputLanguage, sessionAffinityApplied,
  });

  const structuredJsonEnabled =
    !input.forcePlainText && !host.plainTextFallbackHarnesses.has(target.harness);
  const allowResumeOnReview = Boolean(input.reviewFormatRescue || canResumeReviewSession);
  const built = host.commandBuilder
    ? host.commandBuilder(target, {
        root: codeRoot,
        requirementId: id,
        action: input.action,
        prompt,
        nativeSessionId: resumedSessionId,
        allowResumeOnReview,
        harnesses,
        structuredJson: structuredJsonEnabled,
      })
    : buildHarnessCommand(target, {
        root: codeRoot,
        action: input.action,
        prompt,
        nativeSessionId: resumedSessionId,
        allowResumeOnReview,
        harnesses,
        structuredJson: structuredJsonEnabled,
      });

  const targetHarnessInfo = harnesses.find((h) => h.id === target.harness);
  const targetModelInfo =
    targetHarnessInfo?.models.find((m) => m.id === target.model) ??
    targetHarnessInfo?.models.find((m) => m.effortVariants && Object.values(m.effortVariants).includes(target.model));
  const poolInfo = resolveQuotaPool(target.harness, target.model, {
    billingOverrides: observability?.billingOverrides,
    isFreeHint: targetModelInfo?.isFree,
  });
  const modelSpec = resolveModelSpec(target.harness, target.model, harnesses, observability);

  const startedAt = Date.now();
  const runId = `RUN-${startedAt}-${randomUUID().slice(0, 6)}`;
  const snapshotBefore = await observeGitSnapshot(codeRoot);
  const specHashBefore = postHandoffDetail.state.specHash;
  const traceRelPath = `runs/run-${runId}.events.jsonl`;
  const contextSnapshot: RunContextSnapshot = {
    schemaVersion: 1,
    runId,
    requirementId: id,
    action: input.action,
    capturedAt: startedAt,
    handoffMode,
    ...(parentRunId ? { parentRunId } : {}),
    ...(resumedSessionId ? { resumedSessionId } : {}),
    dispatchReason,
    selectedTarget: {
      harness: target.harness,
      model: target.model,
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    },
    routeCandidates: candidates.map((c) => ({
      harness: c.harness,
      model: c.model,
      ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}),
      ...(`${c.harness}::${c.model}` !== `${target.harness}::${target.model}` ? { skippedReason: "backup" } : {}),
    })),
    specHashBefore,
    codeSnapshotHashBefore: snapshotBefore?.fingerprint ?? null,
    handoffTotalBytes: composition.totalBytes,
    handoffBudgetBytes: composition.budgetBytes,
    handoffEstTokens: composition.estTokens,
    promptBytes: Buffer.byteLength(prompt, "utf8"),
    promptEstTokens: estimateTokens(prompt),
    sections: composition.sections,
    truncatedSections: composition.truncatedSections,
    handoffMarkdown: handoffMd,
    promptText: prompt,
  };
  const contextRelPath = saveAgentRunContext(base, id, runId, contextSnapshot);

  const record: AgentRunRecord = {
    id: runId,
    action: input.action,
    harness: target.harness,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    quotaPool: poolInfo.quotaPool,
    billingMode: poolInfo.billingMode,
    dispatchReason,
    handoffMode,
    ...(parentRunId ? { parentRunId } : {}),
    contextWindow: modelSpec.contextWindow,
    hubPid: process.pid,
    status: "running",
    startedAt,
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    logPath: `runs/run-${runId}.log`,
    tracePath: traceRelPath,
    contextPath: contextRelPath,
  };

  const started = await startAgentRunWithReservation(base, id, record, {
    currentCodeSnapshotHash: snapshotBefore?.fingerprint ?? null,
    ...(providerSessionKey ? { providerSession: { key: providerSessionKey, target } } : {}),
  });
  let detail = started.detail;
  const dispatchSeq = started.dispatchSeq;
  let clearedDetail: RequirementDetail | null = null;
  if (
    detail.state.needsHuman &&
    (input.action === "implement" || input.action === "fix" || input.action === "design") &&
    (dispatchReason === "user" ||
      dispatchReason === "sota_escalate" ||
      dispatchReason === "route_primary" ||
      dispatchReason === "session_affinity" ||
      dispatchReason === "manual_fallback" ||
      dispatchReason === "refine")
  ) {
    clearedDetail = await setRequirementNeedsHuman(base, id, null, snapshotBefore?.fingerprint ?? null).catch(
      () => null,
    );
  }
  const attentionBeforeSignature = resolveChainStartSignature(input, clearedDetail ?? detail);
  if (codeRoot !== base) {
    syncRequirementMirrorToSandbox(base, id, codeRoot);
  }

  const traceDiskPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/${traceRelPath}`);
  let emitWarningChunk: ((line: string) => void) | null = null;
  const collector = new RunTraceCollector({
    runId,
    action: input.action,
    traceFilePath: traceDiskPath,
    startedAt,
    billingMode: poolInfo.billingMode,
    quotaPool: poolInfo.quotaPool,
    modelSpec,
    onWarning: (line) => emitWarningChunk?.(line),
    onEvent: (ev) => {
      host.emit({
        type: "agent.run.event",
        root: base,
        requirementId: id,
        runId,
        event: ev,
        at: ev.ts,
      });
    },
    onMetrics: (metrics) => {
      host.emit({
        type: "agent.run.metrics",
        root: base,
        requirementId: id,
        runId,
        metrics,
        at: Date.now(),
      });
    },
  });
  host.traceCollectors.set(runId, collector);
  host.emit({
    type: "agent.run.started",
    root: base,
    requirementId: id,
    runId,
    action: input.action,
    harness: target.harness,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    quotaPool: poolInfo.quotaPool,
    billingMode: poolInfo.billingMode,
    dispatchReason,
    handoffMode,
    ...(parentRunId ? { parentRunId } : {}),
    contextWindow: modelSpec.contextWindow,
    tracePath: traceRelPath,
    contextPath: contextRelPath,
    metrics: collector.snapshotMetrics(),
    status: "running",
    at: startedAt,
  });
  collector.append({
    type: "run.init",
    action: input.action,
    harness: target.harness,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    quotaPool: poolInfo.quotaPool,
    billingMode: poolInfo.billingMode,
    dispatchReason,
    handoffMode,
    ...(parentRunId ? { parentRunId } : {}),
    ...(resumedSessionId ? { resumedSessionId } : {}),
    structuredJson: structuredJsonEnabled,
  });
  collector.append({
    type: "handoff.snapshot",
    handoffMode,
    contextPath: contextRelPath,
    handoffTotalBytes: composition.totalBytes,
    handoffBudgetBytes: composition.budgetBytes,
    handoffEstTokens: composition.estTokens,
    promptBytes: contextSnapshot.promptBytes,
    promptEstTokens: contextSnapshot.promptEstTokens,
    sections: composition.sections,
    truncatedSections: composition.truncatedSections,
  });

  const shimBin = ensureWbShim(host.cliEntryPath);
  const isReadOnly = input.action === "ask" || input.action === "review";
  const screenshotOutDir =
    input.action === "implement" || input.action === "fix" || (input.action === "review" && !isDesignReview)
      ? screenshotStagingDir(base, id)
      : null;
  if (screenshotOutDir) {
    fs.rmSync(screenshotOutDir, { recursive: true, force: true });
    fs.mkdirSync(screenshotOutDir, { recursive: true });
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...buildHarnessIsolationEnv(target.harness),
    PATH: `${shimBin}:${process.env.PATH ?? ""}`,
    WORKBENCH_ROOT: base,
    WORKBENCH_REQ_ID: id,
    WORKBENCH_RUN_ACTION: input.action,
    WORKBENCH_HUB_PID: String(process.pid),
    WORKBENCH_OUTPUT_LANGUAGE: outputLanguage,
    ...(screenshotOutDir ? { WORKBENCH_SCREENSHOT_OUT_DIR: screenshotOutDir } : {}),
    ...(target.harness === "opencode"
      ? { OPENCODE_CONFIG_CONTENT: buildOpencodeNonInteractiveConfig(process.env.OPENCODE_CONFIG_CONTENT, { readOnly: isReadOnly }) }
      : {}),
  };

  const liveLogPath = path.join(base, WORKBENCH_DIR, "items", id, "runs", `run-${runId}.log`);
  const appendDiskLog = (text: string) => {
    if (!text) return;
    try {
      if (fs.existsSync(path.dirname(liveLogPath))) {
        fs.appendFileSync(liveLogPath, text, "utf8");
      }
    } catch {
      // Real-time disk flush is best-effort.
    }
  };

  const {
    useOpencodeAcp,
    useCodexAppServer,
    useRpcStdio,
    spawnCommand,
    spawnArgs,
    displayCommand,
  } = host.resolveSpawnCommand({
    target,
    action: input.action,
    structuredJsonEnabled,
    disableRpcStdio: input.disableRpcStdio,
    resumedSessionId,
    targetHarnessInfo,
    built,
  });

  const initialCmdLine = `$ ${displayCommand}\n`;
  host.runLogs.set(runId, initialCmdLine);
  appendDiskLog(initialCmdLine);
  const child = spawn(spawnCommand, spawnArgs, {
    cwd: codeRoot,
    detached: process.platform !== "win32",
    stdio: [useRpcStdio ? "pipe" : "ignore", "pipe", "pipe"],
    env: childEnv,
  });

  const job: ActiveJob = {
    runId,
    root: base,
    requirementId: id,
    action: input.action,
    target,
    quotaPool: poolInfo.quotaPool,
    billingMode: poolInfo.billingMode,
    dispatchReason,
    handoffMode,
    ...(parentRunId ? { parentRunId } : {}),
    ...(resumedSessionId ? { resumedSessionId } : {}),
    contextWindow: modelSpec.contextWindow,
    tracePath: traceRelPath,
    contextPath: contextRelPath,
    child,
    startedAt,
    cancelled: false,
    timedOut: false,
    timeoutReason: null,
    lockLease: codeRootLockLease,
    attentionBeforeSignature,
  };
  host.activeJobs.set(runId, job);
  globalActiveRunIds.add(runId);

  const { idleTimeoutMs, maxDurationMs } = resolveRunTimeouts(input.action, {
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
  });
  let finalized = false;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  const { resetIdleTimer, clearTimers } = host.createRunTimeoutController(
    job,
    idleTimeoutMs,
    maxDurationMs,
    () => finalized,
  );

  if (idleTimeoutMs >= 10_000) {
    const stateFile = path.join(base, WORKBENCH_DIR, "items", id, "state.json");
    let lastStateMtimeMs = 0;
    try {
      lastStateMtimeMs = fs.statSync(stateFile).mtimeMs;
    } catch {
      lastStateMtimeMs = 0;
    }
    const probeIntervalMs = Math.min(60_000, Math.max(5_000, Math.floor(idleTimeoutMs / 3)));
    livenessTimer = setInterval(() => {
      if (finalized || job.cancelled || job.timedOut) return;
      try {
        const mtime = fs.statSync(stateFile).mtimeMs;
        if (mtime > lastStateMtimeMs) {
          lastStateMtimeMs = mtime;
          resetIdleTimer();
        }
      } catch {
        // Ignore transient stat failures.
      }
    }, probeIntervalMs);
    livenessTimer.unref?.();
  }

  const cleanReplyParts: string[] = [];
  let stdoutReplyTail = "";
  let stdoutLineBuf = "";
  let capturedSessionId: string | undefined;

  const appendStdoutReply = (text: string) => {
    if (!text) return;
    const next = stdoutReplyTail + text;
    stdoutReplyTail = next.length > 64 * 1024 ? next.slice(next.length - 64 * 1024) : next;
  };

  const emitCleanChunk = (rawChunk: string) => {
    const text = sanitizeOutput(rawChunk, 64 * 1024).text;
    if (!text) return;
    const cur = (host.runLogs.get(runId) ?? "") + text;
    const bounded =
      Buffer.byteLength(cur, "utf8") > MAX_RUN_LOG_BYTES
        ? clipHeadTailUtf8(cur, 1_500_000, 2_500_000).text
        : cur;
    host.runLogs.set(runId, bounded);
    appendDiskLog(text);
    host.emit({
      type: "agent.run.output",
      root: base,
      requirementId: id,
      runId,
      chunk: text,
      at: Date.now(),
    });
  };
  emitWarningChunk = emitCleanChunk;

  const streamAdapter = createHarnessStreamAdapter(target.harness, target.model, structuredJsonEnabled);

  const handleAdapterResult = (
    parsed: ReturnType<typeof streamAdapter.feedLine>,
    hadTrailingNewline = true,
  ) => {
    if (parsed.sessionId) capturedSessionId = parsed.sessionId;
    if (parsed.effectiveModel) job.effectiveModel = parsed.effectiveModel;
    if (parsed.modelFallback) job.modelFallback = true;
    if (
      parsed.authoritativeUsage ||
      parsed.authoritativeCostUsd !== undefined ||
      parsed.authoritativeTurnsCount !== undefined
    ) {
      collector.setAuthoritativeTotals({
        usage: parsed.authoritativeUsage,
        costUsd: parsed.authoritativeCostUsd,
        turnsCount: parsed.authoritativeTurnsCount,
      });
    }
    for (const ev of parsed.events) {
      collector.append(ev);
    }
    if (parsed.thinkingDelta) {
      host.emit({
        type: "agent.run.delta",
        root: base,
        requirementId: id,
        runId,
        action: input.action,
        channel: "thinking",
        delta: parsed.thinkingDelta,
        at: Date.now(),
      });
    }
    if (parsed.textDelta) {
      host.emit({
        type: "agent.run.delta",
        root: base,
        requirementId: id,
        runId,
        action: input.action,
        channel: "text",
        delta: parsed.textDelta,
        at: Date.now(),
      });
    }
    if (parsed.replyText) {
      cleanReplyParts.push(parsed.replyText);
    }
    if (parsed.displayText) {
      const allRawLine = parsed.events.length > 0 && parsed.events.every((e) => e.type === "raw.line");
      const displayOut = !hadTrailingNewline && allRawLine ? parsed.displayText.replace(/\n$/, "") : parsed.displayText;
      emitCleanChunk(displayOut);
      if (allRawLine) {
        appendStdoutReply(displayOut);
      }
    }
  };

  const rpcCallbacks = {
    cwd: codeRoot,
    prompt,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    resumedSessionId,
    readOnly: isReadOnly,
    onActivity: resetIdleTimer,
    onSessionId: (sid: string) => {
      capturedSessionId = sid;
    },
    onDelta: (channel: "text" | "thinking", delta: string) => {
      host.emit({
        type: "agent.run.delta",
        root: base,
        requirementId: id,
        runId,
        action: input.action,
        channel,
        delta,
        at: Date.now(),
      });
    },
    onTraceEvent: (ev: Parameters<typeof collector.append>[0]) => collector.append(ev),
    onUsage: (usage: RunTokenUsage, turnsCount?: number) => {
      collector.setAuthoritativeTotals({ usage, turnsCount });
    },
    onReplyText: (text: string) => {
      cleanReplyParts.push(text);
    },
    onDisplayText: (text: string) => emitCleanChunk(text),
    onWarning: (line: string) => emitCleanChunk(line),
  };

  const acpHandle = useOpencodeAcp
    ? driveOpencodeAcpProcess(child, rpcCallbacks)
    : useCodexAppServer
      ? driveCodexAppServerProcess(child, rpcCallbacks)
      : null;

  if (acpHandle) {
    job.onCancel = acpHandle.cancel;
  } else {
    child.stdout?.on("data", (buf: Buffer) => {
      if (buf.length > 0) resetIdleTimer();
      stdoutLineBuf += buf.toString("utf8");
      const lines = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleAdapterResult(streamAdapter.feedLine(line), true);
      }
    });
  }

  child.stderr?.on("data", (buf: Buffer) => {
    if (buf.length > 0) resetIdleTimer();
    const cleaned = stripCliNoise(buf.toString("utf8"));
    if (cleaned.trim()) {
      collector.append({
        type: "raw.line",
        stream: "stderr",
        text: sanitizeOutput(cleaned, 8192).text,
      });
      emitCleanChunk(cleaned);
    }
  });

  const finalize = async (
    exitCode: number | null,
    spawnErr?: string,
    rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean },
  ) => {
    if (finalized) return;
    finalized = true;
    clearTimers();
    if (livenessTimer) clearInterval(livenessTimer);
    if (job.killTimer) clearTimeout(job.killTimer);
    if (process.platform !== "win32" && job.child.pid) {
      const pgid = -job.child.pid;
      let groupAlive = true;
      try {
        process.kill(pgid, "SIGTERM");
      } catch {
        groupAlive = false;
      }
      if (groupAlive) {
        const reapKillTimer = setTimeout(() => {
          try {
            process.kill(pgid, "SIGKILL");
          } catch {
            // Process group already reaped.
          }
        }, 1500);
        reapKillTimer.unref?.();
      }
    }

    return finalizeRequirementRun({
      host, input, base, id, codeRoot, target, job, poolInfo, startedAt, runId,
      canResumeSameHarness, useRpcStdio, structuredJsonEnabled, snapshotBefore, isDesignReview,
      cleanReplyParts, readReplyTail: () => stdoutReplyTail, readSessionId: () => capturedSessionId,
      flushOutput: () => {
        if (stdoutLineBuf.trim()) {
          handleAdapterResult(streamAdapter.feedLine(stdoutLineBuf), false);
          stdoutLineBuf = "";
        }
        const flushed = streamAdapter.flush();
        if (flushed) handleAdapterResult(flushed);
      },
      maxDurationMs, idleTimeoutMs, emitCleanChunk, preSpecMarkdown, preDesignMarkdown,
      projectContext, specHashBefore, collector, handoffMode, traceRelPath, contextRelPath,
      currentDetail, dispatchReason, composition, tier, isAskTrack,
      providerSessionKey, dispatchSeq, resumedSessionId,
    }, exitCode, spawnErr, rpcOpts);
  };

  if (acpHandle) {
    void acpHandle.done.then((res) => {
      if (res.sessionId) capturedSessionId = res.sessionId;
      void finalize(res.exitCode, undefined, {
        errorMessage: res.errorMessage,
        handshakeFailed: res.handshakeFailed,
      }).finally(() => {
        host.killProcessGroup(job);
      });
    });
  }

  child.on("error", (err) => {
    void finalize(1, err.message);
  });
  child.on("close", (code) => {
    if (acpHandle && !finalized) {
      // Wait for acpHandle.done if stdout/protocol is finishing; fallback if it crashed early.
      setTimeout(() => {
        if (!finalized) void finalize(code);
      }, 50);
      return;
    }
    void finalize(code);
  });

  return { run: record, detail, target };
  } catch (err) {
    codeRootLockLease?.release();
    throw err;
  }
}
