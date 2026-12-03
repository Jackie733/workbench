import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectStatus, getRequirement, listRequirements } from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { canonicalRoot, resolveSafePath } from "../../core/fs.ts";
import { resolveEffectiveOutputLanguage } from "../../core/language.ts";
import { appendThreadMessage, getProjectThread, recordThreadAgentRun, recordThreadAgentRunWithReservation } from "../../core/threads.ts";
import {
  MAX_RUN_LOG_BYTES,
  WORKBENCH_DIR,
  type AgentRunRecord,
  type ProjectThread,
  type RequirementDetail,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTokenUsage,
  type ThreadMessage,
} from "../../core/types.ts";
import { assertRequirementId, assertThreadId, clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";
import {
  buildHarnessCommand,
  buildHarnessIsolationEnv,
  buildOpencodeNonInteractiveConfig,
  ensureWbShim,
  resolveRunTimeouts,
} from "../harness_cmd.ts";
import { resolveModelSpec, resolveQuotaPool } from "../pricing.ts";
import { buildProjectThreadPrompt, doesThreadDeltaFit } from "../prompt.ts";
import { readHubConfig } from "../registry.ts";
import { resolveRouteCandidates } from "../routing.ts";
import { driveCodexAppServerProcess } from "../codex_app_server.ts";
import { driveOpencodeAcpProcess } from "../opencode_acp.ts";
import { createHarnessStreamAdapter, stripCliNoise } from "../stream_adapters.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessId, ModelTarget } from "../types.ts";
import { isHealthyForNativeResume } from "./helpers.ts";
import { ActiveJob, ExecutorHost, globalActiveRunIds, StartThreadRunInput } from "./types.ts";
import { finalizeThreadRun } from "./thread_finalize.ts";

export async function executeThreadRun(
  host: ExecutorHost,
  input: StartThreadRunInput,
): Promise<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget }> {
  const base = canonicalRoot(input.root);
  const threadId = assertThreadId(input.threadId);
  const message = (input.message ?? "").trim();
  const attachmentIds = input.attachmentIds ?? [];
  if (!message && attachmentIds.length === 0 && !input.retryMessageId) {
    throw new WorkbenchError("invalid_input", "对话消息内容和附件不能同时为空");
  }

  const threadKey = `${base}::${threadId}`;
  if (host.startingThreads.has(threadKey)) {
    throw new WorkbenchError(
      "revision_conflict",
      `该话题（${threadId}）正在启动回复生成，请勿重复提交`,
    );
  }
  for (const job of host.activeJobs.values()) {
    if (job.root === base && job.threadId === threadId) {
      throw new WorkbenchError(
        "revision_conflict",
        `该话题（${threadId}）当前已有正在生成的回复（${job.target.harness}/${job.target.model}），请等待完成或先停止`,
      );
    }
  }
  host.startingThreads.add(threadKey);

  try {
    const prefs = host.getHubPreferences?.();
  const harnesses = await host.getHarnesses(false);
  const activeRouting = host.resolveProjectRouting(base);
  const cfg = prefs?.outputLanguage !== undefined && prefs?.observability !== undefined ? null : readHubConfig();
  const hubOutputLanguage = prefs?.outputLanguage ?? cfg?.outputLanguage;
  const observability = prefs?.observability ?? cfg?.observability;

  let currentThread = getProjectThread(base, threadId);
  let focusedReq: RequirementDetail | null = null;
  if (input.focusedReqId?.trim()) {
    const reqId = assertRequirementId(input.focusedReqId.trim());
    try {
      focusedReq = getRequirement(base, reqId);
    } catch {
      focusedReq = null;
    }
  }

  const tier = focusedReq?.state.tier ?? "standard";
  const runsList = currentThread.agentRuns ?? [];
  const prevRun = [...runsList].reverse().find((r) => r.status !== "running") ?? null;

  const override: Partial<ModelTarget> | null =
    input.harness && input.model
      ? {
          harness: input.harness as HarnessId,
          model: input.model,
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        }
      : input.reasoningEffort
        ? { reasoningEffort: input.reasoningEffort }
        : null;

  const candidates = resolveRouteCandidates(activeRouting, harnesses, "ask", tier, override);
  let target = candidates[0]!;
  if (
    input.useFallback &&
    prevRun &&
    !(input.autoFallbackAttempt && input.autoFallbackAttempt > 0 && input.harness && input.model)
  ) {
    const next = candidates.find((c) => `${c.harness}::${c.model}` !== `${prevRun.harness}::${prevRun.model}`);
    if (next) target = next;
  }

  const targetKey = `${target.harness}::${target.model}`;
  const storedCursor = currentThread.providerSessions?.[targetKey];
  const fallbackLegacyCursor =
    !storedCursor &&
    prevRun &&
    prevRun.harness === target.harness &&
    prevRun.model === target.model &&
    isHealthyForNativeResume(prevRun)
      ? {
          harness: target.harness,
          model: target.model,
          sessionId: prevRun.nativeSessionId!,
          lastSyncedMessageId: currentThread.messages[currentThread.messages.length - 1]?.id,
          lastSyncedRunId: prevRun.id,
          lastSyncedAt: prevRun.endedAt ?? prevRun.startedAt,
          lastDispatchId: prevRun.id,
          healthy: true,
        }
      : undefined;
  const activeCursor = storedCursor ?? fallbackLegacyCursor;
  const matchedCursorRun = activeCursor?.lastSyncedRunId
    ? runsList.find((r) => r.id === activeCursor.lastSyncedRunId)
    : activeCursor?.sessionId
      ? [...runsList].reverse().find((r) => r.nativeSessionId === activeCursor.sessionId)
      : undefined;
  const latestSameTargetRun = [...runsList]
    .reverse()
    .find(
      (r) =>
        r.status !== "running" &&
        r.harness === target.harness &&
        r.model === target.model,
    );

  let canResumeSameHarness = Boolean(
    !input.useFallback &&
      !input.forceFreshSession &&
      !input.forcePlainText &&
      !input.disableRpcStdio &&
      activeCursor &&
      activeCursor.healthy &&
      activeCursor.sessionId &&
      (!matchedCursorRun || isHealthyForNativeResume(matchedCursorRun)) &&
      (!latestSameTargetRun || isHealthyForNativeResume(latestSameTargetRun)),
  );

  const priorMessages = currentThread.messages;
  const shouldAppendHuman =
    !input.isInternalRetry && !(input.autoFallbackAttempt && input.autoFallbackAttempt > 0);
  let currentMessage: ThreadMessage | undefined;
  if (shouldAppendHuman) {
    const appended = await appendThreadMessage(base, threadId, {
      actor: "human",
      message,
      focusedReqId: focusedReq?.state.id,
      anchor: input.anchor,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    });
    currentThread = appended.thread;
    currentMessage = appended.message;
    host.emit({
      type: "workbench.updated",
      reason: "thread.updated",
      root: base,
      requirementId: "",
      threadId,
      runId: "",
      at: Date.now(),
    });
  } else {
    currentMessage = input.retryMessageId
      ? currentThread.messages.find((m) => m.id === input.retryMessageId)
      : undefined;
    currentMessage ??= [...currentThread.messages]
      .reverse()
      .find((m) => m.actor === "human" && m.message.trim() === message);
  }

  const historyForHandoff = !shouldAppendHuman && currentMessage
    ? priorMessages.filter(
        (m) =>
          m.id !== currentMessage!.id &&
          !(
            m.actor === "human" &&
            m.message.trim() === message &&
            priorMessages[priorMessages.length - 1]?.id === m.id
          ),
      )
    : priorMessages;

  const projectStatus = getProjectStatus(base);
  const projectName = projectStatus.project?.name || path.basename(base);
  const outputLanguage = resolveEffectiveOutputLanguage({
    projectLanguage: projectStatus.project?.outputLanguage,
    hubLanguage: hubOutputLanguage,
    contextText:
      message ||
      (currentMessage?.attachments?.map((a) => a.name).join(" ") ?? ""),
  });

  let deltaMessages: ProjectThread["messages"] | undefined;
  if (canResumeSameHarness && activeCursor && historyForHandoff.length > 0) {
    let candidateDelta: ProjectThread["messages"] | null = null;
    if (activeCursor.lastSyncedMessageId) {
      const syncIdx = historyForHandoff.findIndex((m) => m.id === activeCursor.lastSyncedMessageId);
      candidateDelta = syncIdx >= 0 ? historyForHandoff.slice(syncIdx + 1) : null;
    } else if (activeCursor.lastSyncedAt > 0) {
      candidateDelta = historyForHandoff.filter((m) => m.at > activeCursor.lastSyncedAt);
    } else {
      candidateDelta = [];
    }
    if (candidateDelta === null || !doesThreadDeltaFit(candidateDelta, outputLanguage === "en")) {
      // Missing/overflown delta history: fall back to fresh_handoff so the cursor never skips omitted turns.
      canResumeSameHarness = false;
      deltaMessages = undefined;
    } else if (candidateDelta.length > 0) {
      deltaMessages = candidateDelta;
    }
  }

  const resumedSessionId = canResumeSameHarness ? activeCursor!.sessionId : undefined;
  const handoffMode: RunHandoffMode = canResumeSameHarness
    ? "native_resume"
    : historyForHandoff.length > 0
      ? "fresh_handoff"
      : "first_run";
  const parentRunId = canResumeSameHarness && matchedCursorRun ? matchedCursorRun.id : prevRun?.id;

  const requirements = handoffMode === "native_resume"
    ? []
    : listRequirements(base, { scope: "all" }).filter((item) => item.archivedAt === undefined);

  const prompt = buildProjectThreadPrompt({
    root: base,
    projectName,
    thread: currentThread,
    priorMessages: historyForHandoff,
    deltaMessages,
    message,
    focusedReq,
    anchor: input.anchor,
    requirements,
    handoffMode,
    outputLanguage,
    currentMessageId: currentMessage?.id,
    currentAttachments: currentMessage?.attachments,
  });

  const structuredJsonEnabled =
    !input.forcePlainText && !host.plainTextFallbackHarnesses.has(target.harness);
  const built = host.commandBuilder
    ? host.commandBuilder(target, {
        root: base,
        requirementId: focusedReq?.state.id ?? "",
        action: "ask",
        prompt,
        nativeSessionId: resumedSessionId,
        harnesses,
        structuredJson: structuredJsonEnabled,
      })
    : buildHarnessCommand(target, {
        root: base,
        action: "ask",
        prompt,
        nativeSessionId: resumedSessionId,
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
  const dispatchReason: RunDispatchReason = input.useFallback ? "auto_fallback" : "ask";
  const logRelPath = `threads/${threadId}/runs/run-${runId}.log`;
  const traceRelPath = `threads/${threadId}/runs/run-${runId}.events.jsonl`;

  const record: AgentRunRecord = {
    id: runId,
    threadId,
    action: "ask",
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
    logPath: logRelPath,
    tracePath: traceRelPath,
  };

  let persistedRunningRecord: AgentRunRecord | null = null;
  let emittedStarted = false;
  let collector!: RunTraceCollector;
  let emitWarningChunk: ((line: string) => void) | null = null;
  let useRpcStdio = false;
  let useOpencodeAcp = false;
  let useCodexAppServer = false;
  let child!: ChildProcess;
  let job!: ActiveJob;
  let dispatchSeq = 1;

  try {
    const recorded = await recordThreadAgentRunWithReservation(base, threadId, record, {
      key: targetKey,
      target,
    });
    currentThread = recorded.thread;
    dispatchSeq = recorded.dispatchSeq;
    persistedRunningRecord = record;

    const traceDiskPath = resolveSafePath(base, `${WORKBENCH_DIR}/${traceRelPath}`);
    fs.mkdirSync(path.dirname(traceDiskPath), { recursive: true });
    collector = new RunTraceCollector({
      runId,
      action: "ask",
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
          requirementId: "",
          threadId,
          runId,
          event: ev,
          at: ev.ts,
        });
      },
      onMetrics: (metrics) => {
        host.emit({
          type: "agent.run.metrics",
          root: base,
          requirementId: "",
          threadId,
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
      requirementId: "",
      threadId,
      runId,
      action: "ask",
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
      metrics: collector.snapshotMetrics(),
      status: "running",
      at: startedAt,
    });
    emittedStarted = true;
    collector.append({
      type: "run.init",
      action: "ask",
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

    const shimBin = ensureWbShim(host.cliEntryPath);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...buildHarnessIsolationEnv(target.harness),
      PATH: `${shimBin}:${process.env.PATH ?? ""}`,
      WORKBENCH_ROOT: base,
      WORKBENCH_THREAD_ID: threadId,
      ...(focusedReq ? { WORKBENCH_REQ_ID: focusedReq.state.id } : {}),
      WORKBENCH_RUN_ACTION: "ask",
      WORKBENCH_HUB_PID: String(process.pid),
      WORKBENCH_OUTPUT_LANGUAGE: outputLanguage,
      ...(target.harness === "opencode"
        ? { OPENCODE_CONFIG_CONTENT: buildOpencodeNonInteractiveConfig(process.env.OPENCODE_CONFIG_CONTENT, { readOnly: true }) }
        : {}),
    };

    const liveLogPath = resolveSafePath(base, `${WORKBENCH_DIR}/${logRelPath}`);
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

    const resolvedCmd = host.resolveSpawnCommand({
      target,
      action: "ask",
      structuredJsonEnabled,
      disableRpcStdio: input.disableRpcStdio,
      resumedSessionId,
      targetHarnessInfo,
      built,
    });
    useOpencodeAcp = resolvedCmd.useOpencodeAcp;
    useCodexAppServer = resolvedCmd.useCodexAppServer;
    useRpcStdio = resolvedCmd.useRpcStdio;

    const initialCmdLine = `$ ${resolvedCmd.displayCommand}\n`;
    host.runLogs.set(runId, initialCmdLine);
    appendDiskLog(initialCmdLine);
    child = spawn(resolvedCmd.spawnCommand, resolvedCmd.spawnArgs, {
      cwd: base,
      detached: process.platform !== "win32",
      stdio: [useRpcStdio ? "pipe" : "ignore", "pipe", "pipe"],
      env: childEnv,
    });

    job = {
      runId,
      root: base,
      requirementId: "",
      threadId,
      action: "ask",
      target,
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      dispatchReason,
      handoffMode,
      ...(parentRunId ? { parentRunId } : {}),
      ...(resumedSessionId ? { resumedSessionId } : {}),
      contextWindow: modelSpec.contextWindow,
      tracePath: traceRelPath,
      contextPath: "",
      child,
      startedAt,
      cancelled: false,
      timedOut: false,
      timeoutReason: null,
    };
    host.activeJobs.set(runId, job);
    globalActiveRunIds.add(runId);
  } catch (startupErr) {
    host.traceCollectors.delete(runId);
    host.runLogs.delete(runId);
    host.activeJobs.delete(runId);
    globalActiveRunIds.delete(runId);
    if (persistedRunningRecord) {
      const failedAt = Date.now();
      const errMsg = startupErr instanceof Error ? startupErr.message : String(startupErr);
      await recordThreadAgentRun(base, threadId, {
        ...persistedRunningRecord,
        status: "failed",
        endedAt: failedAt,
        exitCode: null,
        durationMs: Math.max(0, failedAt - startedAt),
        errorSummary: errMsg,
      }).catch(() => {});
      if (emittedStarted) {
        host.emit({
          type: "agent.run.finished",
          root: base,
          requirementId: "",
          threadId,
          runId,
          action: "ask",
          harness: target.harness,
          model: target.model,
          status: "failed",
          errorSummary: errMsg,
          exitCode: null,
          durationMs: Math.max(0, failedAt - startedAt),
          at: failedAt,
        });
        host.emit({
          type: "workbench.updated",
          reason: "thread.updated",
          root: base,
          requirementId: "",
          threadId,
          runId,
          at: failedAt,
        });
      }
    }
    throw startupErr;
  }

  const liveLogPath = resolveSafePath(base, `${WORKBENCH_DIR}/${logRelPath}`);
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

  const { idleTimeoutMs, maxDurationMs } = resolveRunTimeouts("ask", {
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
  });
  let finalized = false;
  const { resetIdleTimer, clearTimers } = host.createRunTimeoutController(
    job,
    idleTimeoutMs,
    maxDurationMs,
    () => finalized,
  );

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
      requirementId: "",
      threadId,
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
        requirementId: "",
        threadId,
        runId,
        action: "ask",
        channel: "thinking",
        delta: parsed.thinkingDelta,
        at: Date.now(),
      });
    }
    if (parsed.textDelta) {
      host.emit({
        type: "agent.run.delta",
        root: base,
        requirementId: "",
        threadId,
        runId,
        action: "ask",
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
    cwd: base,
    prompt,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    resumedSessionId,
    readOnly: true,
    onActivity: resetIdleTimer,
    onSessionId: (sid: string) => {
      capturedSessionId = sid;
    },
    onDelta: (channel: "text" | "thinking", delta: string) => {
      host.emit({
        type: "agent.run.delta",
        root: base,
        requirementId: "",
        threadId,
        runId,
        action: "ask",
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
    if (job.killTimer) clearTimeout(job.killTimer);

    return finalizeThreadRun({
      host, input, base, threadId, runId, target, job, poolInfo, startedAt,
      canResumeSameHarness, useRpcStdio, structuredJsonEnabled, cleanReplyParts,
      readReplyTail: () => stdoutReplyTail, readSessionId: () => capturedSessionId,
      flushOutput: () => {
        if (stdoutLineBuf.trim()) {
          handleAdapterResult(streamAdapter.feedLine(stdoutLineBuf), false);
          stdoutLineBuf = "";
        }
        const flushed = streamAdapter.flush();
        if (flushed) handleAdapterResult(flushed);
      },
      maxDurationMs, idleTimeoutMs, collector, handoffMode, record, focusedReq, dispatchReason, tier,
      targetKey, dispatchSeq, resumedSessionId, currentMessageId: currentMessage?.id,
      updateThread: (thread) => {
        currentThread = thread;
      },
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
      setTimeout(() => {
        if (!finalized) void finalize(code);
      }, 50);
      return;
    }
    void finalize(code);
  });

  return { run: record, thread: currentThread, target };
  } finally {
    host.startingThreads.delete(threadKey);
  }
}
