import { type RunHandoffMode, type RunBillingMode, type RunCostSource, type RunDispatchReason, type RunTokenUsage, type RunCostSummary, type AgentRunRecord, type ProviderSessionCursor, AGENT_ACTIONS, type AgentAction } from "../types/runs.ts";
import { isRecord, assertSafeExtensionKeys, isSafeInt, isSafeText, TOKEN_ID_RE, THREAD_ID_RE } from "./primitives.ts";
import { WorkbenchError } from "../errors.ts";
import { GIT_REF_RE } from "./git.ts";

export const RUN_HANDOFF_MODES: readonly RunHandoffMode[] = ["first_run", "native_resume", "fresh_handoff"];

const RUN_BILLING_MODES: readonly RunBillingMode[] = ["subscription", "api", "free"];

const RUN_COST_SOURCES: readonly RunCostSource[] = ["reported", "estimated", "free", "unknown"];

const RUN_DISPATCH_REASONS: readonly RunDispatchReason[] = [
  "user",
  "route_primary",
  "session_affinity",
  "manual_fallback",
  "auto_fallback",
  "auto_heal",
  "auto_review",
  "auto_review_fix",
  "auto_re_review",
  "auto_design_review",
  "auto_design_revise",
  "design_review",
  "sota_escalate",
  "conflict_resolve",
  "refine",
  "ask",
];

export function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function validateRunTokenUsage(raw: unknown): RunTokenUsage {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "agentRun.usage 必须是对象");
  assertSafeExtensionKeys(raw, "agentRun.usage");
  if (
    !isSafeInt(raw.inputTokens, 0) ||
    !isSafeInt(raw.uncachedInputTokens, 0) ||
    !isSafeInt(raw.cacheReadTokens, 0) ||
    !isSafeInt(raw.cacheWriteTokens, 0) ||
    !isSafeInt(raw.outputTokens, 0) ||
    !isSafeInt(raw.reasoningTokens, 0) ||
    !isSafeInt(raw.totalTokens, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "agentRun.usage 数值损坏");
  }
  return raw as unknown as RunTokenUsage;
}

function validateRunCostSummary(raw: unknown): RunCostSummary {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "agentRun.cost 必须是对象");
  assertSafeExtensionKeys(raw, "agentRun.cost");
  if (
    !isFiniteNonNeg(raw.apiCostUsd) ||
    !isFiniteNonNeg(raw.equivalentCostUsd) ||
    !RUN_BILLING_MODES.includes(raw.billingMode as RunBillingMode) ||
    !RUN_COST_SOURCES.includes(raw.costSource as RunCostSource) ||
    !isSafeText(raw.quotaPool, 128) ||
    raw.currency !== "USD"
  ) {
    throw new WorkbenchError("corrupt_record", "agentRun.cost 数值或枚举损坏");
  }
  return raw as unknown as RunCostSummary;
}

export function validateAgentRunRecord(raw: unknown): AgentRunRecord {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "agentRun 记录必须是对象");
  assertSafeExtensionKeys(raw, "agentRun");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    (raw.threadId !== undefined && (typeof raw.threadId !== "string" || !THREAD_ID_RE.test(raw.threadId))) ||
    !AGENT_ACTIONS.includes(raw.action as AgentAction) ||
    !isSafeText(raw.harness, 64) ||
    !isSafeText(raw.model, 200) ||
    (raw.effectiveModel !== undefined && !isSafeText(raw.effectiveModel, 200)) ||
    (raw.modelFallback !== undefined && typeof raw.modelFallback !== "boolean") ||
    (raw.hubPid !== undefined && !isSafeInt(raw.hubPid, 1)) ||
    !["running", "succeeded", "failed", "cancelled"].includes(String(raw.status)) ||
    !isSafeInt(raw.startedAt, 0) ||
    (raw.endedAt !== null && !isSafeInt(raw.endedAt, 0)) ||
    (raw.exitCode !== null && !Number.isSafeInteger(raw.exitCode)) ||
    !isSafeInt(raw.durationMs, 0) ||
    typeof raw.logPath !== "string" ||
    (raw.quotaPool !== undefined && !isSafeText(raw.quotaPool, 128)) ||
    (raw.billingMode !== undefined && !RUN_BILLING_MODES.includes(raw.billingMode as RunBillingMode)) ||
    (raw.dispatchReason !== undefined && !RUN_DISPATCH_REASONS.includes(raw.dispatchReason as RunDispatchReason)) ||
    (raw.handoffMode !== undefined && !RUN_HANDOFF_MODES.includes(raw.handoffMode as RunHandoffMode)) ||
    (raw.parentRunId !== undefined && (typeof raw.parentRunId !== "string" || !TOKEN_ID_RE.test(raw.parentRunId))) ||
    (raw.usageSource !== undefined && raw.usageSource !== "reported" && raw.usageSource !== "estimated") ||
    (raw.turnsCount !== undefined && !isSafeInt(raw.turnsCount, 0)) ||
    (raw.toolCallsCount !== undefined && !isSafeInt(raw.toolCallsCount, 0)) ||
    (raw.toolErrorCount !== undefined && !isSafeInt(raw.toolErrorCount, 0)) ||
    (raw.compactionCount !== undefined && !isSafeInt(raw.compactionCount, 0)) ||
    (raw.peakContextTokens !== undefined && !isSafeInt(raw.peakContextTokens, 0)) ||
    (raw.contextWindow !== undefined && !isSafeInt(raw.contextWindow, 0)) ||
    (raw.llmDurationMs !== undefined && !isSafeInt(raw.llmDurationMs, 0)) ||
    (raw.toolDurationMs !== undefined && !isSafeInt(raw.toolDurationMs, 0)) ||
    (raw.ttftMs !== undefined && !isSafeInt(raw.ttftMs, 0)) ||
    (raw.specChanged !== undefined && typeof raw.specChanged !== "boolean") ||
    (raw.specHashAfter !== undefined && !isSafeText(raw.specHashAfter, 128)) ||
    (raw.codeChanged !== undefined && typeof raw.codeChanged !== "boolean") ||
    (raw.noCodeChange !== undefined && typeof raw.noCodeChange !== "boolean") ||
    (raw.wipCommitHash !== undefined && (typeof raw.wipCommitHash !== "string" || !GIT_REF_RE.test(raw.wipCommitHash))) ||
    (raw.tracePath !== undefined && !isSafeText(raw.tracePath, 260, true)) ||
    (raw.contextPath !== undefined && !isSafeText(raw.contextPath, 260, true)) ||
    (raw.traceTruncated !== undefined && typeof raw.traceTruncated !== "boolean") ||
    (raw.healthWarnings !== undefined &&
      (!Array.isArray(raw.healthWarnings) ||
        raw.healthWarnings.length > 20 ||
        raw.healthWarnings.some((w) => !isSafeText(w, 300))))
  ) {
    throw new WorkbenchError("corrupt_record", "agentRun 记录损坏");
  }
  if (raw.usage !== undefined) validateRunTokenUsage(raw.usage);
  if (raw.cost !== undefined) validateRunCostSummary(raw.cost);
  return raw as unknown as AgentRunRecord;
}

const MAX_PROVIDER_SESSION_CURSORS = 32;

export function validateProviderSessions(
  raw: unknown,
  ownerLabel: string,
): Record<string, ProviderSessionCursor> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new WorkbenchError("corrupt_record", `${ownerLabel}.providerSessions 必须是对象`);
  }
  assertSafeExtensionKeys(raw, `${ownerLabel}.providerSessions`, "corrupt_record", 280);
  const keys = Object.keys(raw);
  if (keys.length > MAX_PROVIDER_SESSION_CURSORS) {
    throw new WorkbenchError("corrupt_record", `${ownerLabel}.providerSessions 条目数量超限`);
  }
  for (const key of keys) {
    if (!isSafeText(key, 280)) {
      throw new WorkbenchError("corrupt_record", `${ownerLabel}.providerSessions 键名无效`);
    }
    const entry = raw[key];
    if (!isRecord(entry)) {
      throw new WorkbenchError("corrupt_record", `${ownerLabel}.providerSessions[${key}] 必须是对象`);
    }
    assertSafeExtensionKeys(entry, `${ownerLabel}.providerSessions.${key}`);
    const healthy = entry.healthy;
    const sessionIdValid =
      typeof entry.sessionId === "string" &&
      entry.sessionId.length <= 256 &&
      isSafeText(entry.sessionId, 256, healthy === false);
    if (
      !isSafeText(entry.harness, 64) ||
      !isSafeText(entry.model, 200) ||
      !sessionIdValid ||
      (entry.lastSyncedMessageId !== undefined && !isSafeText(entry.lastSyncedMessageId, 128)) ||
      (entry.lastSyncedRunId !== undefined &&
        (typeof entry.lastSyncedRunId !== "string" || !TOKEN_ID_RE.test(entry.lastSyncedRunId))) ||
      (entry.lastSpecHash !== undefined && !isSafeText(entry.lastSpecHash, 128)) ||
      !isSafeInt(entry.lastSyncedAt, 0) ||
      !isSafeText(entry.lastDispatchId, 128) ||
      (entry.dispatchSeq !== undefined && !isSafeInt(entry.dispatchSeq, 0)) ||
      typeof healthy !== "boolean"
    ) {
      throw new WorkbenchError("corrupt_record", `${ownerLabel}.providerSessions[${key}] 字段损坏`);
    }
  }
  return raw as Record<string, ProviderSessionCursor>;
}

function isLiveReservation(c: ProviderSessionCursor): boolean {
  return !c.healthy && c.lastSyncedAt === 0 && Boolean(c.lastDispatchId);
}

function pruneProviderSessionMap(
  map: Record<string, ProviderSessionCursor>,
  preserveKey?: string,
): Record<string, ProviderSessionCursor> {
  const entries = Object.entries(map);
  if (entries.length <= MAX_PROVIDER_SESSION_CURSORS) return map;
  entries.sort((a, b) => {
    const aProtected = (preserveKey !== undefined && a[0] === preserveKey ? 2 : 0) + (isLiveReservation(a[1]) ? 1 : 0);
    const bProtected = (preserveKey !== undefined && b[0] === preserveKey ? 2 : 0) + (isLiveReservation(b[1]) ? 1 : 0);
    if (aProtected !== bProtected) return bProtected - aProtected;
    return b[1].lastSyncedAt - a[1].lastSyncedAt || (b[1].dispatchSeq ?? 0) - (a[1].dispatchSeq ?? 0);
  });
  return Object.fromEntries(entries.slice(0, MAX_PROVIDER_SESSION_CURSORS));
}

export function reserveProviderSessionCursor(
  existingMap: Record<string, ProviderSessionCursor> | undefined,
  key: string,
  target: { harness: string; model: string },
  runId: string,
): { nextMap: Record<string, ProviderSessionCursor>; dispatchSeq: number } {
  const current = existingMap?.[key];
  const dispatchSeq = (current?.dispatchSeq ?? 0) + 1;
  const reserved: ProviderSessionCursor = current
    ? {
        ...current,
        lastDispatchId: runId,
        dispatchSeq,
      }
    : {
        harness: target.harness,
        model: target.model,
        sessionId: "",
        lastSyncedAt: 0,
        lastDispatchId: runId,
        dispatchSeq,
        healthy: false,
      };
  return {
    nextMap: pruneProviderSessionMap({ ...(existingMap ?? {}), [key]: reserved }, key),
    dispatchSeq,
  };
}

export function applyProviderSessionCursor(
  existingMap: Record<string, ProviderSessionCursor> | undefined,
  key: string,
  cursor: ProviderSessionCursor,
): { nextMap: Record<string, ProviderSessionCursor>; applied: boolean } {
  const existing = existingMap?.[key];
  const existingSeq = existing?.dispatchSeq ?? 0;
  const incomingSeq = cursor.dispatchSeq ?? 0;
  if (existingSeq > incomingSeq) {
    return { nextMap: existingMap ?? {}, applied: false };
  }
  if (
    existing &&
    existingSeq === incomingSeq &&
    existing.lastDispatchId &&
    cursor.lastDispatchId &&
    existing.lastDispatchId !== cursor.lastDispatchId
  ) {
    return { nextMap: existingMap ?? {}, applied: false };
  }
  const nextCursor: ProviderSessionCursor = {
    ...cursor,
    dispatchSeq: Math.max(existingSeq, incomingSeq),
  };
  return {
    nextMap: pruneProviderSessionMap({ ...(existingMap ?? {}), [key]: nextCursor }, key),
    applied: true,
  };
}
