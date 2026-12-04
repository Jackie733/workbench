import { appendThreadMessage, extractThreadActions, recordThreadAgentRun, updateThreadProviderSession } from "../../core/threads.ts";
import { MAX_RUN_LOG_BYTES, type AgentRunRecord, type ProjectThread, type RequirementDetail, type RunDispatchReason, type RunHandoffMode } from "../../core/types.ts";
import { clipHeadTailUtf8 } from "../../core/validate.ts";
import { isSessionExpiredError } from "../harness_cmd.ts";
import { shouldFallbackToHeadless } from "../drivers/headless_driver.ts";
import type { RunLedgerEntry } from "../ledger.ts";
import { resolveQuotaPool } from "../pricing.ts";
import { detectModelUnavailableError, detectRateLimitOrQuotaError, resolveRouteCandidates } from "../routing.ts";
import { isUnsupportedJsonFlagError } from "../stream_adapters.ts";
import type { RunTraceCollector } from "../trace_collector.ts";
import type { ModelTarget } from "../types.ts";
import { extractNativeSessionIdFromLog } from "./helpers.ts";
import { globalActiveRunIds, MAX_AUTO_FALLBACK_ATTEMPTS, MAX_RESUME_CONTEXT_TOKENS, type ActiveJob, type ExecutorHost, type StartThreadRunInput, type TelemetryOutcomeInput } from "./types.ts";

export async function finalizeThreadRun({
  host, input, base, threadId, runId, target, job, poolInfo, startedAt,
  canResumeSameHarness, useRpcStdio, structuredJsonEnabled, cleanReplyParts,
  readReplyTail, readSessionId, flushOutput, readDiagnosticLog, maxDurationMs, idleTimeoutMs,
  collector, handoffMode, record, focusedReq, dispatchReason, tier,
  targetKey, dispatchSeq, resumedSessionId, currentMessageId, updateThread,
}: Readonly<{
  host: ExecutorHost;
  input: StartThreadRunInput;
  base: string;
  threadId: string;
  runId: string;
  target: ModelTarget;
  job: ActiveJob;
  poolInfo: ReturnType<typeof resolveQuotaPool>;
  startedAt: number;
  canResumeSameHarness: boolean;
  useRpcStdio: boolean;
  structuredJsonEnabled: boolean;
  cleanReplyParts: string[];
  readReplyTail: () => string;
  readSessionId: () => string | undefined;
  flushOutput: () => void;
  readDiagnosticLog: () => string;
  maxDurationMs: number;
  idleTimeoutMs: number;
  collector: RunTraceCollector;
  handoffMode: RunHandoffMode;
  record: AgentRunRecord;
  focusedReq: RequirementDetail | null;
  dispatchReason: RunDispatchReason;
  tier: RequirementDetail["state"]["tier"];
  targetKey: string;
  dispatchSeq: number;
  resumedSessionId?: string;
  currentMessageId?: string;
  updateThread: (thread: ProjectThread) => void;
}>, exitCode: number | null, spawnErr?: string, rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean }) {
  let status: AgentRunRecord["status"] = "failed";
  let rateLimited = false;
  let modelUnavailable = false;
  let sessionExpired = false;
  let shouldRetryPlainText = false;
  let shouldFallbackFromRpc = false;
  let nativeSessionId: string | undefined;
  let errorSummary: string | undefined;
  let rawLog = host.runLogs.get(runId) ?? "";
  let endedAt = Date.now();
  let durationMs = Math.max(0, endedAt - startedAt);

  host.approvalBroker.clearRun(runId, "任务已结束");

  try {
    flushOutput();

    endedAt = Date.now();
    durationMs = Math.max(0, endedAt - startedAt);
    const assembledLog = (host.runLogs.get(runId) ?? "") + (spawnErr ? `\n[spawn error] ${spawnErr}\n` : "");
    rawLog =
      Buffer.byteLength(assembledLog, "utf8") > MAX_RUN_LOG_BYTES
        ? clipHeadTailUtf8(assembledLog, 1_500_000, 2_500_000).text
        : assembledLog;
    host.runLogs.set(runId, rawLog);

    const diagnosticLog = [readDiagnosticLog(), spawnErr, rpcOpts?.errorMessage].filter(Boolean).join("\n");
    rateLimited = !job.cancelled && !job.timedOut && detectRateLimitOrQuotaError(diagnosticLog, exitCode);
    modelUnavailable = !job.cancelled && !job.timedOut && detectModelUnavailableError(diagnosticLog, exitCode);
    sessionExpired =
      canResumeSameHarness &&
      !input.forceFreshSession &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      isSessionExpiredError(diagnosticLog, exitCode);
    shouldFallbackFromRpc = shouldFallbackToHeadless({
      rpcStdio: useRpcStdio,
      disableRpcStdio: input.disableRpcStdio,
      cancelled: job.cancelled,
      timedOut: job.timedOut,
      spawnErr,
      exitCode,
      handshakeFailed: rpcOpts?.handshakeFailed,
    });
    if (shouldFallbackFromRpc) {
      host.rpcFallbackHarnesses.add(target.harness);
    }
    shouldRetryPlainText =
      !shouldFallbackFromRpc &&
      structuredJsonEnabled &&
      !input.forcePlainText &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      exitCode !== 0 &&
      durationMs < 5000 &&
      isUnsupportedJsonFlagError(diagnosticLog);
    if (shouldRetryPlainText) {
      host.plainTextFallbackHarnesses.add(target.harness);
    }

    status = job.cancelled
      ? "cancelled"
      : exitCode === 0 && !spawnErr && !job.timedOut
        ? "succeeded"
        : "failed";

    nativeSessionId = readSessionId() ?? extractNativeSessionIdFromLog(diagnosticLog);
    errorSummary =
      status === "failed"
        ? shouldFallbackFromRpc
          ? "CLI 不支持流式 RPC 协议，已自动降级为标准命令行模式重试"
          : shouldRetryPlainText
            ? "CLI 不支持结构化 JSON 输出参数，已自动降级为纯文本模式重试"
            : sessionExpired
              ? "原生会话已过期或不存在，已自动降级为全新交接重试"
              : job.timedOut
                ? job.timeoutReason === "max_duration"
                  ? `执行超时（单次运行已达安全上限 ${Math.round(maxDurationMs / 1000)}s），请重试`
                  : `执行超时（连续 ${Math.round(idleTimeoutMs / 1000)}s 无输出或进展），建议检查代理或重试`
                : modelUnavailable
                  ? `${target.harness}/${target.model} 模型不可用或未在当前 CLI 授权，建议切换模型重试`
                  : rateLimited
                    ? `${target.harness}/${target.model} 疑似额度不足或触发限流，建议切换备援模型重试`
                    : (spawnErr ||
                        rpcOpts?.errorMessage ||
                        diagnosticLog.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300) ||
                        `退出码 ${exitCode}`)
        : undefined;
  } catch (err) {
    errorSummary = err instanceof Error ? err.message : String(err);
  }

  const traceSummary = collector.finalizeRun({
    status,
    exitCode,
    durationMs,
    specChanged: false,
    codeChanged: false,
    errorSummary,
  });

  let syncedMessageId: string | undefined;
  try {
    if (job.steers.length > 0) {
      for (const steer of job.steers) {
        const appendedSteer = await appendThreadMessage(base, threadId, {
          actor: "human",
          message: steer.text,
          source: "steer",
          steerId: steer.steerId,
          at: Math.min(steer.at, endedAt),
          focusedReqId: focusedReq?.state.id,
          runId,
        });
        syncedMessageId = appendedSteer.message.id;
        updateThread(appendedSteer.thread);
      }
    }

    if (status === "succeeded") {
      // 展示日志包含人类引导与宿主提示；回复只消费驱动识别的 Agent 输出。
      const cleanAnswer =
        cleanReplyParts.join("\n\n").trim() ||
        readReplyTail().trim();
      if (cleanAnswer) {
        const extracted = extractThreadActions(cleanAnswer);
        const boundedMarkdown = extracted.cleanMarkdown.slice(0, 32 * 1024);
        if (boundedMarkdown.trim() || extracted.actions.length > 0) {
          const appended = await appendThreadMessage(base, threadId, {
            actor: "agent",
            message: boundedMarkdown,
            ...(extracted.actions.length > 0 ? { actions: extracted.actions } : {}),
            focusedReqId: focusedReq?.state.id,
            anchor: input.anchor,
            harness: target.harness,
            model: target.model,
            runId,
            durationMs,
            toolCallsCount: traceSummary.toolCallsCount,
            handoffMode,
          });
          syncedMessageId = appended.message.id;
          updateThread(appended.thread);
        }
      }
    }

    const effectiveSessionId =
      nativeSessionId ?? (canResumeSameHarness && !sessionExpired ? resumedSessionId : undefined);
    const finishedRecord: AgentRunRecord = {
      ...record,
      status,
      endedAt,
      exitCode,
      durationMs,
      ...(effectiveSessionId ? { nativeSessionId: effectiveSessionId } : {}),
      ...(rateLimited ? { rateLimited: true } : {}),
      ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
      ...(job.modelFallback ? { modelFallback: true } : {}),
      ...(errorSummary ? { errorSummary } : {}),
      ...(traceSummary.usage ? { usage: traceSummary.usage, usageSource: "reported" as const } : {}),
      cost: traceSummary.cost,
      turnsCount: traceSummary.turnsCount,
      toolCallsCount: traceSummary.toolCallsCount,
      toolErrorCount: traceSummary.toolErrorCount,
      compactionCount: traceSummary.compactionCount,
      ...(traceSummary.peakContextTokens !== undefined ? { peakContextTokens: traceSummary.peakContextTokens } : {}),
      contextWindow: traceSummary.contextWindow,
      llmDurationMs: traceSummary.llmDurationMs,
      toolDurationMs: traceSummary.toolDurationMs,
      ...(traceSummary.ttftMs !== undefined ? { ttftMs: traceSummary.ttftMs } : {}),
      ...(traceSummary.traceTruncated ? { traceTruncated: true } : {}),
      ...(traceSummary.healthWarnings?.length ? { healthWarnings: traceSummary.healthWarnings } : {}),
    };
    const afterRunThread = await recordThreadAgentRun(base, threadId, finishedRecord, rawLog);
    updateThread(afterRunThread);

    if (!syncedMessageId && status === "succeeded") {
      syncedMessageId = afterRunThread.messages[afterRunThread.messages.length - 1]?.id;
    }
    if (sessionExpired && resumedSessionId) {
      const expiredRes = await updateThreadProviderSession(base, threadId, targetKey, {
        harness: target.harness,
        model: target.model,
        sessionId: resumedSessionId,
        lastSyncedAt: endedAt,
        lastDispatchId: runId,
        dispatchSeq,
        healthy: false,
      });
      if (expiredRes.applied) updateThread(expiredRes.thread);
    } else if (effectiveSessionId) {
      const isHealthy =
        status === "succeeded" &&
        !rateLimited &&
        !(
          typeof traceSummary.peakContextTokens === "number" &&
          traceSummary.peakContextTokens >= MAX_RESUME_CONTEXT_TOKENS
        );
      const cursorRes = await updateThreadProviderSession(base, threadId, targetKey, {
        harness: target.harness,
        model: target.model,
        sessionId: effectiveSessionId,
        ...(syncedMessageId ? { lastSyncedMessageId: syncedMessageId } : {}),
        lastSyncedRunId: runId,
        lastSyncedAt: endedAt,
        lastDispatchId: runId,
        dispatchSeq,
        healthy: isHealthy,
      });
      if (cursorRes.applied) updateThread(cursorRes.thread);
    }
  } catch (err) {
    console.error(
      `[workbench] thread finalize failed for ${threadId}/${runId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    host.activeJobs.delete(runId);
    globalActiveRunIds.delete(runId);
  }

  if (!shouldFallbackFromRpc && !shouldRetryPlainText && !sessionExpired) {
    const outcome: TelemetryOutcomeInput = {
      harness: target.harness,
      model: target.model,
      action: "ask",
      status,
      durationMs,
      quotaPool: poolInfo.quotaPool,
      rateLimited,
      timedOut: job.timedOut,
      modelFallback: job.modelFallback === true,
      modelUnavailable,
      now: endedAt,
      ...(traceSummary.usage?.totalTokens ? { tokens: traceSummary.usage.totalTokens } : {}),
      ...(traceSummary.usage?.cacheReadTokens ? { cacheReadTokens: traceSummary.usage.cacheReadTokens } : {}),
      apiCostUsd: traceSummary.cost.apiCostUsd,
      equivalentCostUsd: traceSummary.cost.equivalentCostUsd,
      toolCalls: traceSummary.toolCallsCount,
    };
    const ledgerEntry: RunLedgerEntry = {
      schemaVersion: 1,
      runId,
      projectRoot: base,
      requirementId: focusedReq?.state.id ?? "",
      threadId,
      requirementTitle: focusedReq?.state.title,
      action: "ask",
      harness: target.harness,
      model: target.model,
      ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
      ...(job.modelFallback ? { modelFallback: true } : {}),
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      status,
      dispatchReason,
      handoffMode,
      startedAt,
      endedAt,
      durationMs,
      llmDurationMs: traceSummary.llmDurationMs,
      toolDurationMs: traceSummary.toolDurationMs,
      ...(traceSummary.ttftMs !== undefined ? { ttftMs: traceSummary.ttftMs } : {}),
      ...(traceSummary.usage ? { usage: traceSummary.usage, usageSource: "reported" as const } : {}),
      apiCostUsd: traceSummary.cost.apiCostUsd,
      equivalentCostUsd: traceSummary.cost.equivalentCostUsd,
      costSource: traceSummary.cost.costSource,
      turnsCount: traceSummary.turnsCount,
      toolCallsCount: traceSummary.toolCallsCount,
      toolErrorCount: traceSummary.toolErrorCount,
      compactionCount: traceSummary.compactionCount,
      ...(traceSummary.peakContextTokens !== undefined ? { peakContextTokens: traceSummary.peakContextTokens } : {}),
      contextWindow: traceSummary.contextWindow,
      ...(rateLimited ? { rateLimited: true } : {}),
      ...(job.timedOut ? { timedOut: true } : {}),
      specChanged: false,
      codeChanged: false,
    };
    host.dispatchRunSidecars(outcome, ledgerEntry);
  }

  host.traceCollectors.delete(runId);

  host.emit({
    type: "agent.run.finished",
    root: base,
    requirementId: "",
    threadId,
    runId,
    action: "ask",
    harness: target.harness,
    model: target.model,
    ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
    ...(job.modelFallback ? { modelFallback: true } : {}),
    status,
    rateLimited,
    errorSummary,
    exitCode,
    durationMs,
    metrics: {
      ...traceSummary,
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      specChanged: false,
      codeChanged: false,
    },
    at: endedAt,
  });
  host.emit({
    type: "workbench.updated",
    reason: "thread.updated",
    root: base,
    requirementId: "",
    threadId,
    runId,
    at: endedAt,
  });

  const alreadyRunning = () => host.getActiveRuns(base).some((r) => r.threadId === threadId);

  if (shouldFallbackFromRpc && !alreadyRunning()) {
    void host.startThreadRun({
      ...input,
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      disableRpcStdio: true,
      isInternalRetry: true,
      attachmentIds: undefined,
      retryMessageId: currentMessageId,
    }).catch(() => {});
    return;
  }

  if (shouldRetryPlainText && !alreadyRunning()) {
    void host.startThreadRun({
      ...input,
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      forcePlainText: true,
      isInternalRetry: true,
      attachmentIds: undefined,
      retryMessageId: currentMessageId,
    }).catch(() => {});
    return;
  }

  if (sessionExpired && !alreadyRunning()) {
    void host.startThreadRun({
      ...input,
      forceFreshSession: true,
      isInternalRetry: true,
      attachmentIds: undefined,
      retryMessageId: currentMessageId,
    }).catch(() => {});
    return;
  }

  const attempt = input.autoFallbackAttempt ?? 0;
  const isExplicitOverride = Boolean(input.harness && input.model) && attempt === 0;
  if (
    status === "failed" &&
    !job.cancelled &&
    !job.timedOut &&
    attempt < MAX_AUTO_FALLBACK_ATTEMPTS &&
    !isExplicitOverride &&
    (modelUnavailable || rateLimited) &&
    !alreadyRunning()
  ) {
    try {
      const availHarnesses = await host.getHarnesses(false);
      const latestRouting = host.resolveProjectRouting(base);
      const fallbackPool = resolveRouteCandidates(latestRouting, availHarnesses, "ask", tier);
      const nextFailedTargets = Array.from(
        new Set([...(input.failedTargets ?? []), `${target.harness}::${target.model}`]),
      );
      const nextFailedPools = rateLimited
        ? Array.from(new Set([...(input.failedQuotaPools ?? []), poolInfo.quotaPool]))
        : [...(input.failedQuotaPools ?? [])];
      const fallbackCandidate = fallbackPool.find((c) => {
        const key = `${c.harness}::${c.model}`;
        if (nextFailedTargets.includes(key)) return false;
        const cPool = resolveQuotaPool(c.harness, c.model).quotaPool;
        if (nextFailedPools.includes(cPool)) return false;
        return availHarnesses.some((h) => h.id === c.harness && h.installed) || Boolean(host.commandBuilder);
      });
      if (fallbackCandidate) {
        void host.startThreadRun({
          ...input,
          harness: fallbackCandidate.harness,
          model: fallbackCandidate.model,
          reasoningEffort: fallbackCandidate.reasoningEffort,
          useFallback: true,
          ...(rateLimited ? { forceFreshSession: true } : {}),
          autoFallbackAttempt: attempt + 1,
          failedTargets: nextFailedTargets,
          failedQuotaPools: nextFailedPools,
          isInternalRetry: true,
          attachmentIds: undefined,
          retryMessageId: currentMessageId,
        }).catch(() => {});
      }
    } catch {
      // Ignore routing errors on auto-fallback.
    }
  }
}
