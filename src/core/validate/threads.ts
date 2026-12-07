import { type ThreadActionStatus, type ThreadActionKind, type ThreadActionPayload, type CreateRequirementActionPayload, type AddAnnotationActionPayload, type UpdateSpecActionPayload, type ThreadActionProposal, THREAD_ACTION_KINDS, type ThreadMessage, type ProjectThread, type ThreadsIndex } from "../types/threads.ts";
import { isRecord, assertSafeExtensionKeys, isSafeText, REQUIREMENT_ID_RE, TOKEN_ID_RE, isSafeInt, THREAD_ID_RE } from "./primitives.ts";
import { normalizeTitle } from "./input.ts";
import { WorkbenchError } from "../errors.ts";
import { normalizeAttachments } from "../attachments.ts";
import { MAX_SPEC_BYTES, SCHEMA_VERSION, MAX_THREAD_MESSAGES, MAX_THREAD_RUNS } from "../types/shared.ts";
import { REQUIREMENT_KINDS, type RequirementKind, REQUIREMENT_TIERS, type RequirementTier } from "../types/requirement.ts";
import { isFiniteNonNeg, RUN_HANDOFF_MODES, validateAgentRunRecord, validateProviderSessions } from "./runs.ts";
import type { RunHandoffMode } from "../types/runs.ts";

const THREAD_ACTION_STATUSES: readonly ThreadActionStatus[] = ["pending", "applied", "dismissed"];

export function validateThreadActionPayload(
  kind: ThreadActionKind,
  raw: unknown,
  label = "threadAction.payload",
  errorCode: "invalid_input" | "corrupt_record" = "invalid_input",
): ThreadActionPayload {
  if (!isRecord(raw)) throw new WorkbenchError(errorCode, `${label} 必须是对象`);
  assertSafeExtensionKeys(raw, label, errorCode);

  if (kind === "create_requirement") {
    if (
      typeof raw.title !== "string" ||
      !isSafeText(raw.spec, MAX_SPEC_BYTES) ||
      (raw.kind !== undefined && !REQUIREMENT_KINDS.includes(raw.kind as RequirementKind)) ||
      (raw.tier !== undefined && !REQUIREMENT_TIERS.includes(raw.tier as RequirementTier))
    ) {
      throw new WorkbenchError(errorCode, "新建需求卡片字段不合法或不能为空");
    }
    let normalizedTitle: string;
    try {
      normalizedTitle = normalizeTitle(raw.title);
    } catch (err) {
      if (errorCode === "corrupt_record" && err instanceof WorkbenchError) {
        throw new WorkbenchError("corrupt_record", err.message, err.details);
      }
      throw err;
    }
    return {
      title: normalizedTitle,
      ...(raw.kind ? { kind: raw.kind as RequirementKind } : {}),
      ...(raw.tier ? { tier: raw.tier as RequirementTier } : {}),
      spec: raw.spec,
    } satisfies CreateRequirementActionPayload;
  }

  if (kind === "add_annotation") {
    if (
      typeof raw.requirementId !== "string" ||
      !REQUIREMENT_ID_RE.test(raw.requirementId) ||
      !isSafeText(raw.message, 8000) ||
      (raw.anchor !== undefined && !isSafeText(raw.anchor, 160, true))
    ) {
      throw new WorkbenchError(errorCode, "补充批注卡片字段不合法");
    }
    const anchor = typeof raw.anchor === "string" ? raw.anchor.trim() : "";
    return {
      requirementId: raw.requirementId,
      ...(anchor ? { anchor } : {}),
      message: raw.message.trim(),
    } satisfies AddAnnotationActionPayload;
  }

  if (kind === "update_spec") {
    if (
      typeof raw.requirementId !== "string" ||
      !REQUIREMENT_ID_RE.test(raw.requirementId) ||
      !isSafeText(raw.spec, MAX_SPEC_BYTES) ||
      (raw.summary !== undefined && !isSafeText(raw.summary, 400, true))
    ) {
      throw new WorkbenchError(errorCode, "更新规范卡片字段不合法");
    }
    const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
    return {
      requirementId: raw.requirementId,
      spec: raw.spec,
      ...(summary ? { summary } : {}),
    } satisfies UpdateSpecActionPayload;
  }

  throw new WorkbenchError(errorCode, `不支持的操作卡片类型: ${String(kind)}`);
}

export function validateThreadActionProposal(raw: unknown): ThreadActionProposal {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "thread action 必须是对象");
  assertSafeExtensionKeys(raw, "threadAction");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    typeof raw.kind !== "string" ||
    !(THREAD_ACTION_KINDS as readonly string[]).includes(raw.kind) ||
    typeof raw.status !== "string" ||
    !THREAD_ACTION_STATUSES.includes(raw.status as ThreadActionStatus) ||
    (raw.rationale !== undefined && !isSafeText(raw.rationale, 1200, true)) ||
    (raw.appliedAt !== undefined && !isSafeInt(raw.appliedAt, 0)) ||
    (raw.dismissedAt !== undefined && !isSafeInt(raw.dismissedAt, 0))
  ) {
    throw new WorkbenchError("corrupt_record", "thread action 记录损坏");
  }
  validateThreadActionPayload(raw.kind as ThreadActionKind, raw.payload, "threadAction.payload", "corrupt_record");
  if (raw.result !== undefined) {
    if (!isRecord(raw.result)) throw new WorkbenchError("corrupt_record", "threadAction.result 字段无效");
    assertSafeExtensionKeys(raw.result, "threadAction.result");
    if (
      (raw.result.requirementId !== undefined &&
        (typeof raw.result.requirementId !== "string" || !REQUIREMENT_ID_RE.test(raw.result.requirementId))) ||
      (raw.result.discussionId !== undefined &&
        (typeof raw.result.discussionId !== "string" || !TOKEN_ID_RE.test(raw.result.discussionId))) ||
      (raw.result.warning !== undefined && !isSafeText(raw.result.warning, 1000, true))
    ) {
      throw new WorkbenchError("corrupt_record", "threadAction.result 记录损坏");
    }
  }
  return raw as unknown as ThreadActionProposal;
}

export function validateThreadMessage(raw: unknown): ThreadMessage {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "thread message 必须是对象");
  assertSafeExtensionKeys(raw, "threadMessage");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeInt(raw.at, 0) ||
    (raw.actor !== "human" && raw.actor !== "agent") ||
    !isSafeText(raw.message, 64 * 1024, true) ||
    (raw.source !== undefined && raw.source !== "chat" && raw.source !== "steer") ||
    (raw.steerId !== undefined && (typeof raw.steerId !== "string" || !TOKEN_ID_RE.test(raw.steerId))) ||
    (raw.focusedReqId !== undefined && (typeof raw.focusedReqId !== "string" || !REQUIREMENT_ID_RE.test(raw.focusedReqId))) ||
    (raw.referencedReqIds !== undefined &&
      (!Array.isArray(raw.referencedReqIds) ||
        raw.referencedReqIds.length > 20 ||
        raw.referencedReqIds.some((r) => typeof r !== "string" || !REQUIREMENT_ID_RE.test(r)))) ||
    (raw.anchor !== undefined && !isSafeText(raw.anchor, 200, true)) ||
    (raw.harness !== undefined && !isSafeText(raw.harness, 64, true)) ||
    (raw.model !== undefined && !isSafeText(raw.model, 200, true)) ||
    (raw.runId !== undefined && (typeof raw.runId !== "string" || raw.runId.length > 80)) ||
    (raw.durationMs !== undefined && !isFiniteNonNeg(raw.durationMs)) ||
    (raw.toolCallsCount !== undefined && !isSafeInt(raw.toolCallsCount, 0)) ||
    (raw.handoffMode !== undefined &&
      (typeof raw.handoffMode !== "string" || !RUN_HANDOFF_MODES.includes(raw.handoffMode as RunHandoffMode))) ||
    (raw.actions !== undefined && (!Array.isArray(raw.actions) || raw.actions.length > 24))
  ) {
    throw new WorkbenchError("corrupt_record", "thread message 记录损坏");
  }
  if (Array.isArray(raw.actions)) {
    for (const action of raw.actions) validateThreadActionProposal(action);
  }
  normalizeAttachments(raw.attachments);
  return raw as unknown as ThreadMessage;
}

export function validateProjectThread(raw: unknown, expectedId?: string): ProjectThread {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "thread.json 必须是对象");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new WorkbenchError("unsupported_schema", `不支持的 thread.json 版本: ${String(raw.schemaVersion)}`);
  }
  assertSafeExtensionKeys(raw, "thread.json");
  if (
    typeof raw.id !== "string" ||
    !THREAD_ID_RE.test(raw.id) ||
    (expectedId && raw.id !== expectedId) ||
    !isSafeText(raw.title, 400, true) ||
    !isSafeInt(raw.revision, 1) ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeInt(raw.updatedAt, 0) ||
    (raw.requirementId !== undefined && (typeof raw.requirementId !== "string" || !REQUIREMENT_ID_RE.test(raw.requirementId))) ||
    !Array.isArray(raw.relatedReqIds) ||
    raw.relatedReqIds.some((r) => typeof r !== "string" || !REQUIREMENT_ID_RE.test(r)) ||
    (raw.archived !== undefined && typeof raw.archived !== "boolean") ||
    !Array.isArray(raw.messages) ||
    raw.messages.length > MAX_THREAD_MESSAGES ||
    !Array.isArray(raw.agentRuns) ||
    raw.agentRuns.length > MAX_THREAD_RUNS
  ) {
    throw new WorkbenchError("corrupt_record", "thread.json 字段校验失败");
  }
  for (const msg of raw.messages) validateThreadMessage(msg);
  for (const run of raw.agentRuns) validateAgentRunRecord(run);
  validateProviderSessions(raw.providerSessions, "thread.json");
  return raw as unknown as ProjectThread;
}

export function validateThreadsIndex(raw: unknown): ThreadsIndex {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "threads/index.json 必须是对象");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new WorkbenchError("unsupported_schema", `不支持的 threads/index.json 版本: ${String(raw.schemaVersion)}`);
  }
  assertSafeExtensionKeys(raw, "threads.index");
  if (!isSafeInt(raw.updatedAt, 0) || !Array.isArray(raw.threads) || raw.threads.length > 500) {
    throw new WorkbenchError("corrupt_record", "threads/index.json 字段损坏");
  }
  for (const entry of raw.threads) {
    if (!isRecord(entry)) throw new WorkbenchError("corrupt_record", "thread summary 必须是对象");
    assertSafeExtensionKeys(entry, "threadSummary");
    if (
      typeof entry.id !== "string" ||
      !THREAD_ID_RE.test(entry.id) ||
      !isSafeText(entry.title, 400, true) ||
      !isSafeInt(entry.createdAt, 0) ||
      !isSafeInt(entry.updatedAt, 0) ||
      !isSafeInt(entry.messageCount, 0) ||
      (entry.requirementId !== undefined && (typeof entry.requirementId !== "string" || !REQUIREMENT_ID_RE.test(entry.requirementId))) ||
      !Array.isArray(entry.relatedReqIds) ||
      entry.relatedReqIds.some((r) => typeof r !== "string" || !REQUIREMENT_ID_RE.test(r)) ||
      !isSafeInt(entry.pendingActionCount, 0) ||
      (entry.archived !== undefined && typeof entry.archived !== "boolean")
    ) {
      throw new WorkbenchError("corrupt_record", "threads/index.json 条目损坏");
    }
  }
  return raw as unknown as ThreadsIndex;
}
