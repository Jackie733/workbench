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
  WORKBENCH_DIR,
  type AgentRunRecord,
  type ProjectThread,
  type RequirementDetail,
  type RunDispatchReason,
  type RunHandoffMode,
  type ThreadMessage,
} from "../../core/types.ts";
import { assertRequirementId, assertThreadId } from "../../core/validate.ts";
import {
  buildHarnessCommand,
  buildHarnessIsolationEnv,
  buildHarnessSessionEnv,
  ensureWbShim,
  resolveRunTimeouts,
} from "../harness_cmd.ts";
import { resolveModelSpec, resolveQuotaPool } from "../pricing.ts";
import { buildProjectThreadPrompt, doesThreadDeltaFit } from "../prompt.ts";
import { readHubConfig } from "../registry.ts";
import { resolveEffectiveAutonomyMode, resolveRouteCandidates } from "../routing.ts";
import { buildAgentGitGuardEnv, wrapSpawnWithOsSandbox } from "../sandbox_guard.ts";
import type { RunDriverPlan } from "../drivers/registry.ts";
import type { DriverCapabilities, RunPermissionPolicy } from "../drivers/types.ts";
import type { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessId, ModelTarget } from "../types.ts";
import { createBufferedDiskAppender, isHealthyForNativeResume, pruneFinishedRunLogs } from "./helpers.ts";
import { attachAndWatchRunSession, createRunLogStreams, initRunCollectorAndStarted } from "./shared_run.ts";
import { ActiveJob, ExecutorHost, globalActiveRunIds, StartThreadRunInput } from "./types.ts";
import { finalizeThreadRun } from "./thread_finalize.ts";

function extractMentionedReqIds(message: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s([{"'`（【，。；：、])@(REQ-\d+)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(message)) !== null) {
    const id = match[1]!.toUpperCase();
    if (!seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

export async function executeThreadRun(
  host: ExecutorHost,
  input: StartThreadRunInput,
): Promise<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget; capabilities: DriverCapabilities }> {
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
  const effectiveReqId = currentThread.requirementId ?? (input.focusedReqId?.trim() ? assertRequirementId(input.focusedReqId.trim()) : undefined);
  let focusedReq: RequirementDetail | null = null;
  if (effectiveReqId) {
    try {
      focusedReq = getRequirement(base, effectiveReqId);
    } catch {
      focusedReq = null;
    }
  }

  const rawReferencedIds = [
    ...(input.referencedReqIds ?? []),
    ...extractMentionedReqIds(message),
  ];
  const referencedReqIds: string[] = [];
  const referencedReqs: RequirementDetail[] = [];
  const seenRefIds = new Set<string>();
  for (const rawId of rawReferencedIds) {
    const trimmed = rawId.trim().toUpperCase();
    if (!trimmed || seenRefIds.has(trimmed)) continue;
    let validId: string;
    try {
      validId = assertRequirementId(trimmed);
    } catch {
      continue;
    }
    if (focusedReq && validId === focusedReq.state.id) continue;
    try {
      const detail = getRequirement(base, validId);
      seenRefIds.add(validId);
      referencedReqIds.push(validId);
      if (referencedReqs.length < 6) referencedReqs.push(detail);
    } catch {
      // Ignore non-existent @REQ-xxx mentions rather than failing the user's message.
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
      ...(referencedReqIds.length > 0 ? { referencedReqIds } : {}),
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

  const isRequirementScoped = Boolean(currentThread.requirementId);
  let requirements: ReturnType<typeof listRequirements> = [];
  let relatedFamilyReqs: ReturnType<typeof listRequirements> = [];
  if (handoffMode !== "native_resume") {
    const allActive = listRequirements(base, { scope: "all" }).filter((item) => item.archivedAt === undefined);
    if (isRequirementScoped && focusedReq) {
      const parentId = focusedReq.state.parentId;
      const selfId = focusedReq.state.id;
      relatedFamilyReqs = allActive.filter(
        (item) => (parentId && item.id === parentId) || item.parentId === selfId,
      );
    } else {
      requirements = allActive;
    }
  }

  const prompt = buildProjectThreadPrompt({
    root: base,
    projectName,
    thread: currentThread,
    priorMessages: historyForHandoff,
    deltaMessages,
    message,
    focusedReq,
    referencedReqs,
    relatedFamilyReqs,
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

  let diskLog: ReturnType<typeof createBufferedDiskAppender> | undefined;
  let runLogBytes = 0;
  let persistedRunningRecord: AgentRunRecord | null = null;
  let emittedStarted = false;
  let collector!: RunTraceCollector;
  let emitWarningChunk: ((line: string) => void) | null = null;
  let child!: ChildProcess;
  let job!: ActiveJob;
  let plan!: RunDriverPlan;
  let dispatchSeq = 1;

  try {
    const recorded = await recordThreadAgentRunWithReservation(base, threadId, record, {
      key: targetKey,
      target,
    });
    currentThread = recorded.thread;
    dispatchSeq = recorded.dispatchSeq;
    persistedRunningRecord = record;

    // 在记录预留这一最后异步准备完成后解析驱动，使等待期间新增的握手失败降级标记
    // 能在启动前生效；后续开始通知、活动记录与进程启动共用同一计划。
    plan = host.resolveRunDriver({
      target,
      action: "ask",
      structuredJsonEnabled,
      disableRpcStdio: input.disableRpcStdio,
      rpcFallbackHarnesses: host.rpcFallbackHarnesses,
      commandBuilderAvailable: Boolean(host.commandBuilder),
      targetHarnessInfo,
      built,
      resumedSessionId,
    });

    const traceDiskPath = resolveSafePath(base, `${WORKBENCH_DIR}/${traceRelPath}`);
    fs.mkdirSync(path.dirname(traceDiskPath), { recursive: true });
    collector = initRunCollectorAndStarted({
      host,
      root: base,
      requirementId: "",
      threadId,
      runId,
      action: "ask",
      target,
      poolInfo,
      modelSpec,
      dispatchReason,
      handoffMode,
      parentRunId,
      resumedSessionId,
      structuredJsonEnabled,
      traceDiskPath,
      traceRelPath,
      capabilities: plan.capabilities,
      startedAt,
      onWarning: (line) => emitWarningChunk?.(line),
    });
    emittedStarted = true;

    const shimBin = ensureWbShim(host.cliEntryPath);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...buildAgentGitGuardEnv(process.env),
      ...buildHarnessIsolationEnv(target.harness),
      PATH: `${shimBin}:${process.env.PATH ?? ""}`,
      WORKBENCH_ROOT: base,
      WORKBENCH_THREAD_ID: threadId,
      ...(focusedReq ? { WORKBENCH_REQ_ID: focusedReq.state.id } : {}),
      WORKBENCH_RUN_ACTION: "ask",
      WORKBENCH_HUB_PID: String(process.pid),
      WORKBENCH_OUTPUT_LANGUAGE: outputLanguage,
      ...buildHarnessSessionEnv(target.harness, { readOnly: true }),
    };

    const wrappedSpawn =
      plan.driver.id === "headless_cli" && !host.commandBuilder
        ? wrapSpawnWithOsSandbox(plan.spawn, { readOnly: true, allowedWriteRoots: [] })
        : { spawn: plan.spawn, wrapped: false };
    const effectiveSpawn = wrappedSpawn.spawn;
    const effectiveCapabilities: DriverCapabilities = wrappedSpawn.wrapped
      ? { ...plan.capabilities, osSandbox: "hub_wrapped" }
      : plan.capabilities;

    const liveLogPath = resolveSafePath(base, `${WORKBENCH_DIR}/${logRelPath}`);
    diskLog = createBufferedDiskAppender(liveLogPath);

    const initialCmdLine = `$ ${effectiveSpawn.displayCommand}\n`;
    runLogBytes = Buffer.byteLength(initialCmdLine, "utf8");
    host.runLogs.set(runId, initialCmdLine);
    diskLog.append(initialCmdLine);
    child = spawn(effectiveSpawn.command, effectiveSpawn.args, {
      cwd: base,
      detached: process.platform !== "win32",
      stdio: [effectiveSpawn.stdioPipe ? "pipe" : "ignore", "pipe", "pipe"],
      env: childEnv,
    });

    job = {
      runId,
      root: base,
      requirementId: "",
      threadId,
      action: "ask",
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
      contextPath: "",
      child,
      startedAt,
      cancelled: false,
      timedOut: false,
      timeoutReason: null,
      steers: [],
    };
    host.activeJobs.set(runId, job);
    globalActiveRunIds.add(runId);
  } catch (startupErr) {
    host.approvalBroker.clearRun(runId, "任务启动失败");
    host.elicitationBroker.clearRun(runId);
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

  const liveLog = diskLog ?? createBufferedDiskAppender(resolveSafePath(base, `${WORKBENCH_DIR}/${logRelPath}`));

  const { idleTimeoutMs, maxDurationMs } = resolveRunTimeouts("ask", {
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
  });
  let finalized = false;
  const { resetIdleTimer, pauseIdleTimer, resumeIdleTimer, clearTimers } = host.createRunTimeoutController(
    job,
    idleTimeoutMs,
    maxDurationMs,
    () => finalized,
  );
  job.onPauseIdleTimer = pauseIdleTimer;
  job.onResumeIdleTimer = resumeIdleTimer;

  const { emitCleanChunk, emitDriverChunk, readDiagnosticLog } = createRunLogStreams({
    host,
    root: base,
    requirementId: "",
    threadId,
    runId,
    initialBytes: runLogBytes,
    diskLog: liveLog,
  });
  emitWarningChunk = emitCleanChunk;

  const permissionPolicy: RunPermissionPolicy = "read_only";
  const threadRouting = host.resolveProjectRouting(base);
  host.approvalBroker.registerRun({
    runId,
    root: base,
    codeRoot: base,
    requirementId: "",
    threadId,
    action: "ask",
    isDesignReview: false,
    permissionPolicy,
    harness: target.harness,
    autonomyMode: resolveEffectiveAutonomyMode(threadRouting),
  });
  host.elicitationBroker.registerRun({
    runId,
    root: base,
    requirementId: focusedReq?.state.id ?? "",
    threadId,
    action: "ask",
    harness: target.harness,
  });

  const finalize = async (
    exitCode: number | null,
    spawnErr?: string,
    rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean },
  ) => {
    if (finalized) return;
    finalized = true;
    host.approvalBroker.clearRun(runId, "任务已结束");
    host.elicitationBroker.clearRun(runId);
    clearTimers();
    if (job.killTimer) clearTimeout(job.killTimer);

    liveLog.flushSync();
    return finalizeThreadRun({
      host, input, base, threadId, runId, target, job, poolInfo, startedAt,
      canResumeSameHarness, useRpcStdio: plan.spawn.stdioPipe, structuredJsonEnabled, cleanReplyParts,
      readReplyTail: () => session.readReplyTail(), readSessionId,
      flushOutput: () => {
        session.flush();
        liveLog.flushSync();
      },
      readDiagnosticLog,
      maxDurationMs, idleTimeoutMs, collector, handoffMode, record, focusedReq, dispatchReason, tier,
      targetKey, dispatchSeq, resumedSessionId, currentMessageId: currentMessage?.id,
      updateThread: (thread) => {
        currentThread = thread;
      },
    }, exitCode, spawnErr, rpcOpts).finally(() => {
      pruneFinishedRunLogs(host.runLogs, host.activeJobs);
    });
  };

  const { session, cleanReplyParts, readSessionId } = attachAndWatchRunSession({
    host,
    root: base,
    requirementId: "",
    threadId,
    runId,
    action: "ask",
    cwd: base,
    prompt,
    target,
    targetModelInfo,
    resumedSessionId,
    readOnly: true,
    permissionPolicy,
    structuredJsonEnabled,
    plan,
    child,
    job,
    collector,
    resetIdleTimer,
    emitCleanChunk,
    emitDriverChunk,
    isFinalized: () => finalized,
    onFinalize: finalize,
  });

  return { run: record, thread: currentThread, target, capabilities: plan.capabilities };
  } finally {
    host.startingThreads.delete(threadKey);
  }
}
