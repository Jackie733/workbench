import type { ChildProcess } from "node:child_process";
import {
  MAX_RUN_LOG_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type RunDispatchReason,
  type RunHandoffMode,
} from "../../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";
import { shouldFallbackToHeadless } from "../drivers/headless_driver.ts";
import type { RunDriverPlan } from "../drivers/registry.ts";
import { attachRunDriverSession } from "../drivers/session.ts";
import type { DriverAttachOptions, RunPermissionPolicy } from "../drivers/types.ts";
import { isSessionExpiredError } from "../harness_cmd.ts";
import { resolveQuotaPool, type resolveModelSpec } from "../pricing.ts";
import { detectModelUnavailableError, detectRateLimitOrQuotaError, resolveRouteCandidates } from "../routing.ts";
import { isUnsupportedJsonFlagError } from "../stream_adapters.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { ModelTarget } from "../types.ts";
import { createBufferedDiskAppender, extractNativeSessionIdFromLog } from "./helpers.ts";
import type { ActiveJob, ExecutorHost, TelemetryOutcomeInput } from "./types.ts";

export function initRunCollectorAndStarted(opts: {
  host: ExecutorHost;
  root: string;
  requirementId: string;
  threadId?: string;
  runId: string;
  action: AgentAction;
  target: ModelTarget;
  poolInfo: ReturnType<typeof resolveQuotaPool>;
  modelSpec: ReturnType<typeof resolveModelSpec>;
  dispatchReason: RunDispatchReason;
  handoffMode: RunHandoffMode;
  parentRunId?: string;
  resumedSessionId?: string;
  structuredJsonEnabled: boolean;
  traceDiskPath: string;
  traceRelPath: string;
  contextRelPath?: string;
  capabilities: RunDriverPlan["capabilities"];
  startedAt: number;
  onWarning: (line: string) => void;
}): RunTraceCollector {
  const {
    host, root, requirementId, threadId, runId, action, target, poolInfo, modelSpec,
    dispatchReason, handoffMode, parentRunId, resumedSessionId, structuredJsonEnabled,
    traceDiskPath, traceRelPath, contextRelPath, capabilities, startedAt, onWarning,
  } = opts;
  const threadField = threadId ? { threadId } : {};

  const collector = new RunTraceCollector({
    runId,
    action,
    traceFilePath: traceDiskPath,
    startedAt,
    billingMode: poolInfo.billingMode,
    quotaPool: poolInfo.quotaPool,
    modelSpec,
    onWarning,
    onEvent: (ev) => {
      host.emit({ type: "agent.run.event", root, requirementId, ...threadField, runId, event: ev, at: ev.ts });
    },
    onMetrics: (metrics) => {
      host.emit({ type: "agent.run.metrics", root, requirementId, ...threadField, runId, metrics, at: Date.now() });
    },
  });
  host.traceCollectors.set(runId, collector);
  host.emit({
    type: "agent.run.started",
    root,
    requirementId,
    ...threadField,
    runId,
    action,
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
    ...(contextRelPath ? { contextPath: contextRelPath } : {}),
    capabilities,
    waitingApprovalCount: 0,
    metrics: collector.snapshotMetrics(),
    status: "running",
    at: startedAt,
  });
  collector.append({
    type: "run.init",
    action,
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
  return collector;
}

export function createRunLogStreams(opts: {
  host: ExecutorHost;
  root: string;
  requirementId: string;
  threadId?: string;
  runId: string;
  initialBytes: number;
  diskLog: ReturnType<typeof createBufferedDiskAppender>;
}) {
  const { host, root, requirementId, threadId, runId, diskLog } = opts;
  const threadField = threadId ? { threadId } : {};
  let runLogBytes = opts.initialBytes;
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
    diskLog.append(text);
    host.emit({ type: "agent.run.output", root, requirementId, ...threadField, runId, chunk: text, at: Date.now() });
  };

  const emitCleanChunk = (rawChunk: string) => {
    appendSanitizedChunk(sanitizeOutput(rawChunk, 64 * 1024).text);
  };

  // 故障归因仅消费驱动输出；人类引导、命令展示与宿主提示只进入展示日志。
  const emitDriverChunk = (rawChunk: string) => {
    const text = sanitizeOutput(rawChunk, 64 * 1024).text;
    if (!text) return;
    diagnosticLog += text;
    diagnosticLogBytes += Buffer.byteLength(text, "utf8");
    if (diagnosticLogBytes > MAX_RUN_LOG_BYTES) {
      diagnosticLog = clipHeadTailUtf8(diagnosticLog, 1_500_000, 2_500_000, { alreadySanitized: true }).text;
      diagnosticLogBytes = Buffer.byteLength(diagnosticLog, "utf8");
    }
    appendSanitizedChunk(text);
  };

  return {
    emitCleanChunk,
    emitDriverChunk,
    readDiagnosticLog: () => diagnosticLog,
  };
}

export function attachAndWatchRunSession(opts: {
  host: ExecutorHost;
  root: string;
  requirementId: string;
  threadId?: string;
  runId: string;
  action: AgentAction;
  cwd: string;
  prompt: string;
  target: ModelTarget;
  targetModelInfo?: DriverAttachOptions["targetModelInfo"];
  resumedSessionId?: string;
  readOnly: boolean;
  permissionPolicy: RunPermissionPolicy;
  structuredJsonEnabled: boolean;
  plan: RunDriverPlan;
  child: ChildProcess;
  job: ActiveJob;
  collector: RunTraceCollector;
  resetIdleTimer: () => void;
  emitCleanChunk: (chunk: string) => void;
  emitDriverChunk: (chunk: string) => void;
  isFinalized: () => boolean;
  onFinalize: (
    exitCode: number | null,
    spawnErr?: string,
    rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean },
  ) => Promise<unknown>;
}): {
  session: ReturnType<typeof attachRunDriverSession>;
  cleanReplyParts: string[];
  readSessionId: () => string | undefined;
} {
  const {
    host, root, requirementId, threadId, runId, action, cwd, prompt, target, targetModelInfo,
    resumedSessionId, readOnly, permissionPolicy, structuredJsonEnabled, plan, child, job,
    collector, resetIdleTimer, emitCleanChunk, emitDriverChunk, isFinalized, onFinalize,
  } = opts;
  const threadField = threadId ? { threadId } : {};
  const cleanReplyParts: string[] = [];
  let capturedSessionId: string | undefined;

  const attachOptions: DriverAttachOptions = {
    harness: target.harness,
    cwd,
    prompt,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    resumedSessionId,
    readOnly,
    permissionPolicy,
    ...(targetModelInfo ? { targetModelInfo } : {}),
    structuredJsonEnabled,
    onActivity: resetIdleTimer,
    onApprovalRequest: (req) => host.approvalBroker.evaluate(runId, req),
    onElicitationRequest: (req) => host.elicitationBroker.request(runId, req),
    onSessionId: (sid) => {
      capturedSessionId = sid;
    },
    onDelta: (channel, delta) => {
      host.emit({
        type: "agent.run.delta",
        root,
        requirementId,
        ...threadField,
        runId,
        action,
        channel,
        delta,
        at: Date.now(),
      });
    },
    onTraceEvent: (ev) => collector.append(ev),
    onContextUsage: (update) => collector.observeContextUsage(update),
    onAuthoritativeTotals: ({ usage, costUsd, turnsCount }) => {
      collector.setAuthoritativeTotals({ usage, costUsd, turnsCount });
    },
    onReplyText: (text) => {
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
      collector.append({ type: "raw.line", stream: "stderr", text: sanitizeOutput(cleaned, 8192).text });
      emitDriverChunk(cleaned);
    },
  });

  if (plan.spawn.stdioPipe) job.onCancel = session.cancel;
  job.onSteer = session.steer;
  job.onActivity = resetIdleTimer;
  job.onDisplayNote = emitCleanChunk;

  void session.done
    .then((res) => {
      if (res.sessionId) capturedSessionId = res.sessionId;
      return onFinalize(res.exitCode, undefined, {
        errorMessage: res.errorMessage,
        handshakeFailed: res.handshakeFailed,
      });
    })
    .finally(() => {
      if (plan.spawn.stdioPipe) host.killProcessGroup(job);
    });

  child.on("error", (err) => {
    void onFinalize(1, err.message);
  });
  child.on("close", (code) => {
    if (plan.spawn.stdioPipe && !isFinalized()) {
      setTimeout(() => {
        if (!isFinalized()) {
          void onFinalize(code, undefined, !capturedSessionId ? { handshakeFailed: true } : undefined);
        }
      }, 50);
      return;
    }
    void onFinalize(code);
  });

  return { session, cleanReplyParts, readSessionId: () => capturedSessionId };
}

export function evaluateRunDiagnostics(opts: {
  host: ExecutorHost;
  runId: string;
  target: ModelTarget;
  job: ActiveJob;
  startedAt: number;
  canResumeSameHarness: boolean;
  useRpcStdio: boolean;
  structuredJsonEnabled: boolean;
  forceFreshSession?: boolean;
  disableRpcStdio?: boolean;
  forcePlainText?: boolean;
  readDiagnosticLog: () => string;
  readSessionId: () => string | undefined;
  exitCode: number | null;
  spawnErr?: string;
  rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean };
}) {
  const {
    host, runId, target, job, startedAt, canResumeSameHarness, useRpcStdio, structuredJsonEnabled,
    forceFreshSession, disableRpcStdio, forcePlainText, readDiagnosticLog, readSessionId,
    exitCode, spawnErr, rpcOpts,
  } = opts;
  const endedAt = Date.now();
  const durationMs = Math.max(0, endedAt - startedAt);
  const assembledLog = (host.runLogs.get(runId) ?? "") + (spawnErr ? `\n[spawn error] ${spawnErr}\n` : "");
  const rawLog =
    Buffer.byteLength(assembledLog, "utf8") > MAX_RUN_LOG_BYTES
      ? clipHeadTailUtf8(assembledLog, 1_500_000, 2_500_000).text
      : assembledLog;
  host.runLogs.set(runId, rawLog);

  const diagnosticLog = [readDiagnosticLog(), spawnErr, rpcOpts?.errorMessage].filter(Boolean).join("\n");
  const rateLimited = !job.cancelled && !job.timedOut && detectRateLimitOrQuotaError(diagnosticLog, exitCode);
  const modelUnavailable = !job.cancelled && !job.timedOut && detectModelUnavailableError(diagnosticLog, exitCode);
  const sessionExpired =
    canResumeSameHarness &&
    !forceFreshSession &&
    !job.cancelled &&
    !job.timedOut &&
    !spawnErr &&
    isSessionExpiredError(diagnosticLog, exitCode);
  const shouldFallbackFromRpc = shouldFallbackToHeadless({
    rpcStdio: useRpcStdio,
    disableRpcStdio,
    cancelled: job.cancelled,
    timedOut: job.timedOut,
    spawnErr,
    exitCode,
    handshakeFailed: rpcOpts?.handshakeFailed,
  });
  if (shouldFallbackFromRpc) host.rpcFallbackHarnesses.add(target.harness);

  const shouldRetryPlainText =
    !shouldFallbackFromRpc &&
    structuredJsonEnabled &&
    !forcePlainText &&
    !job.cancelled &&
    !job.timedOut &&
    !spawnErr &&
    exitCode !== 0 &&
    durationMs < 5000 &&
    isUnsupportedJsonFlagError(diagnosticLog);
  if (shouldRetryPlainText) host.plainTextFallbackHarnesses.add(target.harness);

  const status: AgentRunRecord["status"] = job.cancelled
    ? "cancelled"
    : exitCode === 0 && !spawnErr && !job.timedOut
      ? "succeeded"
      : "failed";
  const nativeSessionId = readSessionId() ?? extractNativeSessionIdFromLog(diagnosticLog);

  return {
    endedAt,
    durationMs,
    rawLog,
    diagnosticLog,
    rateLimited,
    modelUnavailable,
    sessionExpired,
    shouldFallbackFromRpc,
    shouldRetryPlainText,
    status,
    nativeSessionId,
  };
}

export function dispatchRunSidecarsAndEmitFinished(opts: {
  host: ExecutorHost;
  root: string;
  requirementId: string;
  ledgerRequirementId?: string;
  requirementTitle?: string;
  threadId?: string;
  updatedReason?: "thread.updated";
  runId: string;
  action: AgentAction;
  target: ModelTarget;
  job: ActiveJob;
  poolInfo: ReturnType<typeof resolveQuotaPool>;
  dispatchReason: RunDispatchReason;
  handoffMode: RunHandoffMode;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  exitCode: number | null;
  status: AgentRunRecord["status"];
  rateLimited: boolean;
  modelUnavailable: boolean;
  shouldSkipSidecars: boolean;
  errorSummary?: string;
  traceSummary: ReturnType<RunTraceCollector["finalizeRun"]>;
  specChanged: boolean;
  codeChanged: boolean;
  handoffTruncated?: boolean;
}): void {
  const {
    host, root, requirementId, ledgerRequirementId, requirementTitle, threadId, updatedReason,
    runId, action, target, job, poolInfo, dispatchReason, handoffMode, startedAt, endedAt,
    durationMs, exitCode, status, rateLimited, modelUnavailable, shouldSkipSidecars,
    errorSummary, traceSummary, specChanged, codeChanged, handoffTruncated,
  } = opts;
  const threadField = threadId ? { threadId } : {};

  if (!shouldSkipSidecars) {
    const outcome: TelemetryOutcomeInput = {
      harness: target.harness,
      model: target.model,
      action,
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
    host.dispatchRunSidecars(outcome);
  }

  host.traceCollectors.delete(runId);

  host.emit({
    type: "agent.run.finished",
    root,
    requirementId,
    ...threadField,
    runId,
    action,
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
      specChanged,
      codeChanged,
    },
    at: endedAt,
  });
  host.emit({
    type: "workbench.updated",
    ...(updatedReason ? { reason: updatedReason } : {}),
    root,
    requirementId,
    ...threadField,
    runId,
    at: endedAt,
  });
}

export async function selectAutoFallbackCandidate(opts: {
  host: ExecutorHost;
  root: string;
  action: AgentAction;
  tier: "sota" | "standard";
  target: ModelTarget;
  quotaPool: string;
  rateLimited: boolean;
  failedTargets?: string[];
  failedQuotaPools?: string[];
}): Promise<{
  candidate: ModelTarget | null;
  nextFailedTargets: string[];
  nextFailedPools: string[];
}> {
  const { host, root, action, tier, target, quotaPool, rateLimited, failedTargets, failedQuotaPools } = opts;
  const availHarnesses = await host.getHarnesses(false);
  const latestRouting = host.resolveProjectRouting(root);
  const fallbackPool = resolveRouteCandidates(latestRouting, availHarnesses, action, tier);
  const nextFailedTargets = Array.from(new Set([...(failedTargets ?? []), `${target.harness}::${target.model}`]));
  const nextFailedPools = rateLimited
    ? Array.from(new Set([...(failedQuotaPools ?? []), quotaPool]))
    : [...(failedQuotaPools ?? [])];
  const candidate =
    fallbackPool.find((c) => {
      const key = `${c.harness}::${c.model}`;
      if (nextFailedTargets.includes(key)) return false;
      const cPool = resolveQuotaPool(c.harness, c.model).quotaPool;
      if (nextFailedPools.includes(cPool)) return false;
      return availHarnesses.some((h) => h.id === c.harness && h.installed) || Boolean(host.commandBuilder);
    }) ?? null;
  return { candidate, nextFailedTargets, nextFailedPools };
}
