import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../core/code_lock.ts";
import { addDiscussion, getProjectStatus, getRequirement, saveAgentRunContext, setRequirementNeedsHuman, startAgentRunWithReservation } from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { canonicalRoot, resolveSafePath } from "../../core/fs.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { resolveCodeRoot } from "../../core/sandbox.ts";
import { resolveBrowserEnvOverrides, screenshotStagingDir } from "../../core/screenshots.ts";
import { MAX_RUN_LOG_BYTES, WORKBENCH_DIR, type AgentRunRecord, type RequirementDetail, type RunContextSnapshot } from "../../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";
import { evaluateApproval } from "../../core/validity.ts";
import { prepareSandboxConflictResolution, syncCleanSandboxBeforeFirstImplement, syncRequirementMirrorToSandbox } from "../../core/worktree.ts";
import { buildHarnessCommand, buildHarnessIsolationEnv, buildHarnessSessionEnv, ensureWbShim, resolveRunTimeouts } from "../harness_cmd.ts";
import { estimateTokens, resolveModelSpec, resolveQuotaPool } from "../pricing.ts";
import { readHubConfig } from "../registry.ts";
import {
  estimateRequirementComplexity,
  resolveAdaptiveReasoningEffort,
  resolveCascadeTarget,
  resolveEffectiveAutonomyMode,
  resolveEffectiveSpeedConfig,
  resolveRouteCandidates,
} from "../routing.ts";
import { buildAgentGitGuardEnv, wrapSpawnWithOsSandbox } from "../sandbox_guard.ts";
import { attachRunDriverSession } from "../drivers/session.ts";
import type { DriverAttachOptions, DriverCapabilities, RunPermissionPolicy } from "../drivers/types.ts";
import { isModelCoolingDown } from "../telemetry.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessId, ModelTarget } from "../types.ts";
import { createBufferedDiskAppender, pruneFinishedRunLogs } from "./helpers.ts";
import { finalizeRequirementRun } from "./requirement_finalize.ts";
import { prepareRequirementHandoff } from "./requirement_handoff.ts";
import { resolveChainStartSignature } from "./attention.ts";
import { type ActiveJob, type ExecutorHost, globalActiveRunIds, type StartRunInput } from "./types.ts";

export async function executeRequirementRun(
  host: ExecutorHost,
  input: StartRunInput,
): Promise<{ run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget; capabilities: DriverCapabilities }> {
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

  const speedCfg = resolveEffectiveSpeedConfig(activeRouting);
  const complexity = estimateRequirementComplexity(currentDetail);
  const tierCandidates = resolveRouteCandidates(activeRouting, harnesses, input.action, tier);
  const tierCandidateKeys = new Set(tierCandidates.map((c) => `${c.harness}::${c.model}`));
  const hasExplicitModelOverride = Boolean(input.harness && input.model) || Boolean(input.reviewFormatRescue);

  // Session affinity: keep design/implement/fix single-threaded on the active tier's most recent lead runner
  // (never locking back onto a standard/fast model after escalation or during turbo autoCascade heal retries).
  const skipAffinityForCascadeEscalation =
    speedCfg.autoCascade && input.action === "fix" && (input.autoHealAttempt ?? 0) >= 1;
  if (
    !override &&
    !input.useFallback &&
    !input.forceFreshSession &&
    !skipAffinityForCascadeEscalation &&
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
  } else if (!hasExplicitModelOverride && !sessionAffinityApplied) {
    const cascade = resolveCascadeTarget({
      routing: activeRouting,
      harnesses,
      action: input.action,
      tier,
      complexity,
      candidates,
      autoHealAttempt: input.autoHealAttempt,
      reviewFixCycle: input.reviewFixCycle,
      reviewMode: input.reviewMode,
      hasExplicitOverride: hasExplicitModelOverride,
      useFallback: input.useFallback,
    });
    target = cascade.target;
  }

  // L2 Adaptive Reasoning Effort: calibrate effort by action, complexity, and retry attempt when enabled.
  const matchedHarnessForEffort = harnesses.find((h) => h.id === target.harness);
  const matchedModelForEffort =
    matchedHarnessForEffort?.models.find((m) => m.id === target.model) ??
    matchedHarnessForEffort?.models.find((m) => m.effortVariants && Object.values(m.effortVariants).includes(target.model));
  const adaptedEffort = resolveAdaptiveReasoningEffort({
    action: input.action,
    tier,
    complexity,
    adaptiveEffort: speedCfg.adaptiveEffort,
    configuredEffort: target.reasoningEffort,
    explicitEffort: input.reasoningEffort ?? input.reviewFormatRescue?.reasoningEffort,
    autoHealAttempt: input.autoHealAttempt,
    reviewFixCycle: input.reviewFixCycle,
    reviewMode: input.reviewMode,
    modelInfo: matchedModelForEffort,
  });
  if (adaptedEffort !== target.reasoningEffort) {
    target = {
      harness: target.harness,
      model: target.model,
      ...(adaptedEffort ? { reasoningEffort: adaptedEffort } : {}),
    };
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
    isDesignReview, handoffMd, postHandoffDetail, outputLanguage, composition, gitChanges,
    canResumeSameHarness, canResumeReviewSession, resumedSessionId, handoffMode, parentRunId, dispatchReason,
    projectContext, preSpecMarkdown, preDesignMarkdown, prompt, providerSessionKey,
  } = await prepareRequirementHandoff({
    host, input, base, id, codeRoot, currentDetail, runsList, prevRun, target, routing: activeRouting, hubOutputLanguage, sessionAffinityApplied,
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
  const snapshotBefore =
    gitChanges.isGitRepo && gitChanges.fingerprint
      ? {
          head: gitChanges.head,
          fingerprint: gitChanges.fingerprint,
          dirty: gitChanges.dirty,
          capturedAt: startedAt,
        }
      : await observeGitSnapshot(codeRoot);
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

  // 驱动必须在全部异步准备（含运行记录预留）结束后解析，确保并发轮次在等待期间新增的
  // 握手失败降级标记能在启动前生效；随后同一计划直接用于开始通知、活动记录与进程启动。
  const plan = host.resolveRunDriver({
    target,
    action: input.action,
    structuredJsonEnabled,
    disableRpcStdio: input.disableRpcStdio,
    rpcFallbackHarnesses: host.rpcFallbackHarnesses,
    commandBuilderAvailable: Boolean(host.commandBuilder),
    targetHarnessInfo,
    built,
    resumedSessionId,
  });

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
    capabilities: plan.capabilities,
    waitingApprovalCount: 0,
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
  const permissionPolicy: RunPermissionPolicy =
    input.action === "ask" || (input.action === "review" && isDesignReview)
      ? "read_only"
      : input.action === "review"
        ? "active_review"
        : "write";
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
    ...buildAgentGitGuardEnv(process.env),
    ...resolveBrowserEnvOverrides(process.env),
    ...buildHarnessIsolationEnv(target.harness),
    PATH: `${shimBin}:${process.env.PATH ?? ""}`,
    WORKBENCH_ROOT: base,
    WORKBENCH_REQ_ID: id,
    WORKBENCH_RUN_ACTION: input.action,
    WORKBENCH_HUB_PID: String(process.pid),
    WORKBENCH_OUTPUT_LANGUAGE: outputLanguage,
    ...(screenshotOutDir ? { WORKBENCH_SCREENSHOT_OUT_DIR: screenshotOutDir } : {}),
    ...buildHarnessSessionEnv(target.harness, { readOnly: isReadOnly }),
  };

  const sandboxWriteRoots =
    permissionPolicy === "read_only"
      ? []
      : permissionPolicy === "active_review"
        ? screenshotOutDir
          ? [screenshotOutDir]
          : []
        : input.action === "design"
          ? [path.join(base, WORKBENCH_DIR, "items", id)]
          : [codeRoot, path.join(base, WORKBENCH_DIR), ...(screenshotOutDir ? [screenshotOutDir] : [])];

  const wrappedSpawn =
    plan.driver.id === "headless_cli" && !host.commandBuilder
      ? wrapSpawnWithOsSandbox(plan.spawn, {
          readOnly: permissionPolicy !== "write",
          allowedWriteRoots: sandboxWriteRoots,
        })
      : { spawn: plan.spawn, wrapped: false };

  const effectiveSpawn = wrappedSpawn.spawn;
  const effectiveCapabilities: DriverCapabilities = wrappedSpawn.wrapped
    ? { ...plan.capabilities, osSandbox: "hub_wrapped" }
    : plan.capabilities;

  const liveLogPath = path.join(base, WORKBENCH_DIR, "items", id, "runs", `run-${runId}.log`);
  const diskLog = createBufferedDiskAppender(liveLogPath);
  const appendDiskLog = (text: string) => diskLog.append(text);

  const initialCmdLine = `$ ${effectiveSpawn.displayCommand}\n`;
  let runLogBytes = Buffer.byteLength(initialCmdLine, "utf8");
  host.runLogs.set(runId, initialCmdLine);
  appendDiskLog(initialCmdLine);
  const child = spawn(effectiveSpawn.command, effectiveSpawn.args, {
    cwd: codeRoot,
    detached: process.platform !== "win32",
    stdio: [effectiveSpawn.stdioPipe ? "pipe" : "ignore", "pipe", "pipe"],
    env: childEnv,
  });

  const job: ActiveJob = {
    runId,
    root: base,
    requirementId: id,
    action: input.action,
    target,
    driverId: plan.driver.id,
    capabilities: effectiveCapabilities,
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
    steers: [],
  };
  host.activeJobs.set(runId, job);
  globalActiveRunIds.add(runId);

  const { idleTimeoutMs, maxDurationMs } = resolveRunTimeouts(input.action, {
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
  });
  let finalized = false;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  const { resetIdleTimer, pauseIdleTimer, resumeIdleTimer, clearTimers } = host.createRunTimeoutController(
    job,
    idleTimeoutMs,
    maxDurationMs,
    () => finalized,
  );
  job.onPauseIdleTimer = pauseIdleTimer;
  job.onResumeIdleTimer = resumeIdleTimer;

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
  let capturedSessionId: string | undefined;
  let diagnosticLog = "";
  let diagnosticLogBytes = 0;

  const appendSanitizedChunk = (text: string) => {
    if (!text) return;
    const textBytes = Buffer.byteLength(text, "utf8");
    let cur = (host.runLogs.get(runId) ?? "") + text;
    runLogBytes += textBytes;
    if (runLogBytes > MAX_RUN_LOG_BYTES) {
      cur = clipHeadTailUtf8(cur, 1_500_000, 2_500_000, { alreadySanitized: true }).text;
      runLogBytes = Buffer.byteLength(cur, "utf8");
    }
    host.runLogs.set(runId, cur);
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

  const emitCleanChunk = (rawChunk: string) => {
    appendSanitizedChunk(sanitizeOutput(rawChunk, 64 * 1024).text);
  };
  emitWarningChunk = emitCleanChunk;

  // 故障归因仅消费驱动输出；人类引导、命令展示与宿主提示只进入展示日志。
  const emitDriverChunk = (rawChunk: string) => {
    const text = sanitizeOutput(rawChunk, 64 * 1024).text;
    if (!text) return;
    const textBytes = Buffer.byteLength(text, "utf8");
    diagnosticLog += text;
    diagnosticLogBytes += textBytes;
    if (diagnosticLogBytes > MAX_RUN_LOG_BYTES) {
      diagnosticLog = clipHeadTailUtf8(diagnosticLog, 1_500_000, 2_500_000, { alreadySanitized: true }).text;
      diagnosticLogBytes = Buffer.byteLength(diagnosticLog, "utf8");
    }
    appendSanitizedChunk(text);
  };

  const projectMeta = getProjectStatus(base).project;
  const allowedVerificationCommands = [
    projectMeta?.verification?.fastCommand,
    projectMeta?.verification?.fullCommand,
    projectMeta?.worktree?.previewCommand,
  ].filter((cmd): cmd is string => typeof cmd === "string" && cmd.trim().length > 0);

  const autonomyMode = resolveEffectiveAutonomyMode(activeRouting);
  host.approvalBroker.registerRun({
    runId,
    root: base,
    codeRoot,
    requirementId: id,
    action: input.action,
    isDesignReview,
    permissionPolicy,
    harness: target.harness,
    screenshotOutDir,
    allowedVerificationCommands,
    autonomyMode,
  });

  const attachOptions: DriverAttachOptions = {
    harness: target.harness,
    cwd: codeRoot,
    prompt,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    resumedSessionId,
    readOnly: isReadOnly,
    permissionPolicy,
    ...(targetModelInfo ? { targetModelInfo } : {}),
    structuredJsonEnabled,
    onActivity: resetIdleTimer,
    onApprovalRequest: (req) => host.approvalBroker.evaluate(runId, req),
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
    onContextUsage: (update) => collector.observeContextUsage(update),
    onAuthoritativeTotals: ({ usage, costUsd, turnsCount }) => {
      collector.setAuthoritativeTotals({ usage, costUsd, turnsCount });
    },
    onReplyText: (text: string) => {
      cleanReplyParts.push(text);
    },
    onDisplayText: emitDriverChunk,
    onWarning: emitDriverChunk,
    onEffectiveModel: (update) => {
      if (update.model) job.effectiveModel = update.model;
      if (update.fallback) job.modelFallback = true;
    },
  };

  const session = attachRunDriverSession(plan, child, attachOptions, {
    onStderrText: (cleaned) => {
      collector.append({
        type: "raw.line",
        stream: "stderr",
        text: sanitizeOutput(cleaned, 8192).text,
      });
      emitDriverChunk(cleaned);
    },
  });

  if (plan.spawn.stdioPipe) {
    job.onCancel = session.cancel;
  }
  job.onSteer = session.steer;
  job.onActivity = resetIdleTimer;
  job.onDisplayNote = emitCleanChunk;

  const finalize = async (
    exitCode: number | null,
    spawnErr?: string,
    rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean },
  ) => {
    if (finalized) return;
    finalized = true;
    host.approvalBroker.clearRun(runId, "任务已结束");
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

    diskLog.flushSync();
    return finalizeRequirementRun({
      host, input, base, id, codeRoot, target, job, poolInfo, startedAt, runId,
      canResumeSameHarness, useRpcStdio: plan.spawn.stdioPipe, structuredJsonEnabled, snapshotBefore, isDesignReview,
      cleanReplyParts, readReplyTail: () => session.readReplyTail(), readSessionId: () => capturedSessionId,
      flushOutput: () => {
        session.flush();
        diskLog.flushSync();
      },
      readDiagnosticLog: () => diagnosticLog,
      maxDurationMs, idleTimeoutMs, emitCleanChunk, preSpecMarkdown, preDesignMarkdown,
      projectContext, specHashBefore, collector, handoffMode, traceRelPath, contextRelPath,
      currentDetail, dispatchReason, composition, tier, isAskTrack,
      providerSessionKey, dispatchSeq, resumedSessionId,
    }, exitCode, spawnErr, rpcOpts).finally(() => {
      pruneFinishedRunLogs(host.runLogs, host.activeJobs);
    });
  };

  void session.done
    .then((res) => {
      if (res.sessionId) capturedSessionId = res.sessionId;
      return finalize(res.exitCode, undefined, {
        errorMessage: res.errorMessage,
        handshakeFailed: res.handshakeFailed,
      });
    })
    .finally(() => {
      if (plan.spawn.stdioPipe) host.killProcessGroup(job);
    });

  child.on("error", (err) => {
    void finalize(1, err.message);
  });
  child.on("close", (code) => {
    if (plan.spawn.stdioPipe && !finalized) {
      // Wait for session.done if stdout/protocol is finishing; fallback if it crashed early.
      setTimeout(() => {
        if (!finalized) {
          // 启动期（尚未拿到会话）关闭视为握手失败，交由续跑链路降级一次命令行。
          void finalize(code, undefined, !capturedSessionId ? { handshakeFailed: true } : undefined);
        }
      }, 50);
      return;
    }
    void finalize(code);
  });

  return { run: record, detail, target, capabilities: plan.capabilities };
  } catch (err) {
    codeRootLockLease?.release();
    throw err;
  }
}
