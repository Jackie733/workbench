import { isRecord, assertSafeExtensionKeys, isSafeInt, SHA256_RE, TOKEN_ID_RE, SNAPSHOT_PATH_RE, REQUIREMENT_ID_RE, isSafeText, isSafeHttpsUrl } from "./primitives.ts";
import { type ApprovalRecord, TRACKS, type Track, type ReviewDisposition, type AcceptanceRecord, type AggregateAcceptance, type BaselineSnapshot, type Criterion, type NeedsHumanSource, type ManualCriterionCheck, type DecisionItem, type AdoptedDecision, type NeedsHumanState } from "../types/requirement.ts";
import { WorkbenchError } from "../errors.ts";
import type { AcceptanceSnapshotReference, VerificationRecord } from "../types/evidence.ts";
import { ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION, MAX_REASON_CHARS, MAX_CRITERIA } from "../types/shared.ts";
import { REVIEW_VERDICTS, type ReviewVerdict } from "../types/review.ts";
import { GIT_REF_RE, validateGitBranchName } from "./git.ts";
import type { DeliveryRecord, DeliverySettlement } from "../types/git.ts";
import { MAX_DECISION_ITEMS } from "./input.ts";

export function validateApproval(raw: unknown): ApprovalRecord | null {
  if (raw === null) return null;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "approval 字段无效");
  assertSafeExtensionKeys(raw, "approval");
  if (
    !isSafeInt(raw.approvedAt, 0) ||
    !TRACKS.includes(raw.track as Track) ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    !isSafeInt(raw.designVersion, 0) ||
    typeof raw.designHash !== "string" ||
    (raw.designHash !== "" && !SHA256_RE.test(raw.designHash)) ||
    (raw.decisionsHash !== undefined &&
      (typeof raw.decisionsHash !== "string" || (raw.decisionsHash !== "" && !SHA256_RE.test(raw.decisionsHash)))) ||
    (raw.baselineHead !== null && typeof raw.baselineHead !== "string") ||
    (raw.baselineFingerprint !== null && typeof raw.baselineFingerprint !== "string")
  ) {
    throw new WorkbenchError("corrupt_record", "approval 记录损坏");
  }
  return raw as unknown as ApprovalRecord;
}

function validateAcceptanceSnapshotReference(raw: unknown): AcceptanceSnapshotReference | null | undefined {
  if (raw === null || raw === undefined) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance.snapshot 引用字段无效");
  assertSafeExtensionKeys(raw, "acceptance.snapshot");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    typeof raw.path !== "string" ||
    !SNAPSHOT_PATH_RE.test(raw.path) ||
    raw.schemaVersion !== ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION ||
    !isSafeInt(raw.capturedAt, 0) ||
    typeof raw.contentDigest !== "string" ||
    !SHA256_RE.test(raw.contentDigest) ||
    !isSafeInt(raw.sizeBytes, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance.snapshot 引用记录损坏");
  }
  if (raw.path !== `snapshots/acceptance-${raw.id}.json`) {
    throw new WorkbenchError("corrupt_record", "acceptance.snapshot 引用路径越出需求存储范围");
  }
  return raw as unknown as AcceptanceSnapshotReference;
}

function validateReviewDisposition(raw: unknown): ReviewDisposition | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance.reviewDisposition 字段无效");
  assertSafeExtensionKeys(raw, "acceptance.reviewDisposition");
  if (
    (raw.reviewId !== undefined && (typeof raw.reviewId !== "string" || !TOKEN_ID_RE.test(raw.reviewId))) ||
    (raw.verdict !== undefined && !REVIEW_VERDICTS.includes(raw.verdict as ReviewVerdict)) ||
    !["current", "stale", "missing"].includes(String(raw.effectiveState)) ||
    (raw.acceptedRisks !== undefined &&
      (!Array.isArray(raw.acceptedRisks) ||
        raw.acceptedRisks.length > 50 ||
        raw.acceptedRisks.some((r) => !isSafeText(r, 1000))))
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance.reviewDisposition 记录损坏");
  }
  return raw as unknown as ReviewDisposition;
}

function validateAggregateAcceptance(raw: unknown, acceptedAt: number): AggregateAcceptance | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance.aggregate 字段无效");
  assertSafeExtensionKeys(raw, "acceptance.aggregate");
  const validIds = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length <= 2000 &&
    value.every((id) => typeof id === "string" && REQUIREMENT_ID_RE.test(id));
  if (
    !validIds(raw.childIds) ||
    !validIds(raw.cancelledChildIds) ||
    !isSafeInt(raw.completedAt, 0) ||
    raw.completedAt !== acceptedAt ||
    typeof raw.evidenceHash !== "string" ||
    !SHA256_RE.test(raw.evidenceHash)
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance.aggregate 记录损坏");
  }
  return raw as unknown as AggregateAcceptance;
}

export function validateAcceptance(raw: unknown): AcceptanceRecord | null {
  if (raw === null) return null;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance 字段无效");
  assertSafeExtensionKeys(raw, "acceptance");
  if (
    !isSafeInt(raw.acceptedAt, 0) ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    typeof raw.codeSnapshotHash !== "string" ||
    !SHA256_RE.test(raw.codeSnapshotHash) ||
    !Array.isArray(raw.verificationIds) ||
    raw.verificationIds.some((id) => typeof id !== "string" || !TOKEN_ID_RE.test(id)) ||
    (raw.note !== undefined && !isSafeText(raw.note, MAX_REASON_CHARS, true)) ||
    (raw.overrideReason !== undefined && !isSafeText(raw.overrideReason, MAX_REASON_CHARS, true))
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance 记录损坏");
  }
  validateReviewDisposition(raw.reviewDisposition);
  validateAcceptanceSnapshotReference(raw.snapshot);
  validateAggregateAcceptance(raw.aggregate, raw.acceptedAt);
  return raw as unknown as AcceptanceRecord;
}

export function validateDelivery(raw: unknown): DeliveryRecord | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "delivery 字段无效");
  assertSafeExtensionKeys(raw, "delivery");
  const hasPr = typeof raw.prNumber === "number";
  if (
    !isSafeInt(raw.deliveredAt, 0) ||
    typeof raw.commitHash !== "string" ||
    !GIT_REF_RE.test(raw.commitHash) ||
    typeof raw.shortHash !== "string" ||
    !isSafeText(raw.shortHash, 64) ||
    !isSafeText(raw.commitMessage, 4000) ||
    !Array.isArray(raw.files) ||
    (!hasPr && raw.files.length === 0) ||
    raw.files.length > 5000 ||
    raw.files.some((f) => typeof f !== "string" || !isSafeText(f, 4096) || f.startsWith("/") || f.split("/").includes("..")) ||
    (raw.branch !== null && !isSafeText(raw.branch, 256)) ||
    (raw.prNumber !== undefined && !isSafeInt(raw.prNumber, 1)) ||
    (raw.prUrl !== undefined && !isSafeHttpsUrl(raw.prUrl)) ||
    (raw.note !== undefined && !isSafeText(raw.note, MAX_REASON_CHARS, true))
  ) {
    throw new WorkbenchError("corrupt_record", "delivery 记录损坏");
  }
  return raw as unknown as DeliveryRecord;
}

export function validateDeliverySettlement(raw: unknown): DeliverySettlement | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "deliverySettlement 字段无效");
  assertSafeExtensionKeys(raw, "deliverySettlement");
  const steps = ["pending", "complete", "not_required"];
  let validTarget = raw.targetBranch === null;
  if (typeof raw.targetBranch === "string") {
    try {
      validateGitBranchName(raw.targetBranch);
      validTarget = true;
    } catch {
      validTarget = false;
    }
  }
  if (
    !isSafeInt(raw.acceptedAt, 0) ||
    (raw.mode !== null && !["local", "local_merge", "pr"].includes(raw.mode as string)) ||
    !validTarget ||
    (raw.landedCommit !== null && (typeof raw.landedCommit !== "string" || !/^[0-9a-f]{40,64}$/i.test(raw.landedCommit))) ||
    (raw.landedAt !== null && !isSafeInt(raw.landedAt, 0)) ||
    ((raw.landedAt === null) !== (raw.landedCommit === null)) ||
    (raw.landedCommit !== null && (raw.mode === null || raw.targetBranch === null)) ||
    !steps.includes(raw.mainSync as string) ||
    !steps.includes(raw.sandboxCleanup as string) ||
    (raw.reason !== null && !isSafeText(raw.reason, MAX_REASON_CHARS, true))
  ) {
    throw new WorkbenchError("corrupt_record", "deliverySettlement 记录损坏");
  }
  return raw as unknown as DeliverySettlement;
}

export function validateBaseline(raw: unknown): BaselineSnapshot | null {
  if (raw === null) return null;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "baseline 字段无效");
  assertSafeExtensionKeys(raw, "baseline");
  if (
    typeof raw.head !== "string" ||
    typeof raw.fingerprint !== "string" ||
    !SHA256_RE.test(raw.fingerprint) ||
    typeof raw.dirty !== "boolean" ||
    !isSafeInt(raw.capturedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "baseline 记录损坏");
  }
  return raw as unknown as BaselineSnapshot;
}

export function validateVerificationRecord(raw: unknown): VerificationRecord {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "verification 记录必须是对象");
  assertSafeExtensionKeys(raw, "verification");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.command, 2048) ||
    typeof raw.cwd !== "string" ||
    !Array.isArray(raw.criterionIds) ||
    raw.criterionIds.some((id) => typeof id !== "string" || !TOKEN_ID_RE.test(id)) ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    typeof raw.codeSnapshotHash !== "string" ||
    !SHA256_RE.test(raw.codeSnapshotHash) ||
    (raw.exitCode !== null && !Number.isSafeInteger(raw.exitCode)) ||
    typeof raw.timedOut !== "boolean" ||
    !isSafeInt(raw.durationMs, 0) ||
    !isSafeInt(raw.startedAt, 0) ||
    !isSafeInt(raw.endedAt, 0) ||
    typeof raw.passed !== "boolean" ||
    typeof raw.outputPath !== "string" ||
    typeof raw.outputPreview !== "string" ||
    typeof raw.truncated !== "boolean"
  ) {
    throw new WorkbenchError("corrupt_record", "verification 记录字段不合法");
  }
  return raw as unknown as VerificationRecord;
}

export function validateCriterionEntry(raw: unknown, label: string): Criterion {
  if (!isRecord(raw) || typeof raw.id !== "string" || !TOKEN_ID_RE.test(raw.id) || !isSafeText(raw.description, 1000) || typeof raw.required !== "boolean") {
    throw new WorkbenchError("corrupt_record", `${label} 中的验收条件损坏`);
  }
  if (raw.kind !== undefined && raw.kind !== "command" && raw.kind !== "manual") {
    throw new WorkbenchError("corrupt_record", `${label} 中的验收条件类型损坏`);
  }
  const command = raw.command;
  if (command !== undefined && (typeof command !== "string" || !isSafeText(command, 512))) {
    throw new WorkbenchError("corrupt_record", `${label} 中的验收条件命令损坏`);
  }
  const steps = raw.steps;
  if (steps !== undefined && (typeof steps !== "string" || !isSafeText(steps, 1000, true))) {
    throw new WorkbenchError("corrupt_record", `${label} 中的验收条件人工检查步骤损坏`);
  }
  if (raw.systemInjected !== undefined && typeof raw.systemInjected !== "boolean") {
    throw new WorkbenchError("corrupt_record", `${label} 中的验收条件标记损坏`);
  }
  return raw as unknown as Criterion;
}

const NEEDS_HUMAN_SOURCES: readonly NeedsHumanSource[] = [
  "auto_heal_exhausted",
  "review_loop_exhausted",
  "agent_paused",
  "bug_pause",
  "env_failure",
];

export function validateManualChecks(raw: unknown): ManualCriterionCheck[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_CRITERIA) {
    throw new WorkbenchError("corrupt_record", "manualChecks 记录损坏");
  }
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.criterionId !== "string" ||
      !TOKEN_ID_RE.test(item.criterionId) ||
      typeof item.checked !== "boolean" ||
      !isSafeInt(item.checkedAt, 0) ||
      typeof item.specHash !== "string" ||
      !SHA256_RE.test(item.specHash) ||
      typeof item.codeSnapshotHash !== "string" ||
      !SHA256_RE.test(item.codeSnapshotHash) ||
      (item.note !== undefined && !isSafeText(item.note, 1000, true))
    ) {
      throw new WorkbenchError("corrupt_record", "manualChecks 条目损坏");
    }
    assertSafeExtensionKeys(item, "manualChecks");
  }
  return raw as unknown as ManualCriterionCheck[];
}

export function validatePendingDecisions(raw: unknown): DecisionItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_DECISION_ITEMS) {
    throw new WorkbenchError("corrupt_record", "pendingDecisions 记录损坏");
  }
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !TOKEN_ID_RE.test(item.id) || !isSafeText(item.question, 600)) {
      throw new WorkbenchError("corrupt_record", "pendingDecisions 条目损坏");
    }
    assertSafeExtensionKeys(item, "pendingDecisions");
    if (
      (item.context !== undefined && !isSafeText(item.context, 800, true)) ||
      !Array.isArray(item.options) ||
      item.options.length < 2 ||
      item.options.length > 4 ||
      (item.selectedOptionId !== undefined && item.selectedOptionId !== null && (typeof item.selectedOptionId !== "string" || !TOKEN_ID_RE.test(item.selectedOptionId))) ||
      (item.customAnswer !== undefined && item.customAnswer !== null && !isSafeText(item.customAnswer, 1200, true)) ||
      (item.decidedAt !== undefined && item.decidedAt !== null && !isSafeInt(item.decidedAt, 0))
    ) {
      throw new WorkbenchError("corrupt_record", "pendingDecisions 字段损坏");
    }
    for (const opt of item.options) {
      if (
        !isRecord(opt) ||
        typeof opt.id !== "string" ||
        !TOKEN_ID_RE.test(opt.id) ||
        !isSafeText(opt.label, 300) ||
        (opt.description !== undefined && !isSafeText(opt.description, 600, true)) ||
        (opt.recommended !== undefined && typeof opt.recommended !== "boolean")
      ) {
        throw new WorkbenchError("corrupt_record", "pendingDecisions.options 条目损坏");
      }
      assertSafeExtensionKeys(opt, "pendingDecisions.options");
    }
  }
  return raw as unknown as DecisionItem[];
}

export function validateAdoptedDecisions(raw: unknown): AdoptedDecision[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new WorkbenchError("corrupt_record", "humanDecisions 记录损坏");
  }
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      !TOKEN_ID_RE.test(item.id) ||
      !isSafeText(item.question, 600) ||
      !isSafeText(item.answer, 1200) ||
      (item.optionId !== undefined && (typeof item.optionId !== "string" || !TOKEN_ID_RE.test(item.optionId))) ||
      (item.optionLabel !== undefined && !isSafeText(item.optionLabel, 300, true)) ||
      !isSafeInt(item.adoptedAt, 0)
    ) {
      throw new WorkbenchError("corrupt_record", "humanDecisions 条目损坏");
    }
    assertSafeExtensionKeys(item, "humanDecisions");
  }
  return raw as unknown as AdoptedDecision[];
}

export function validateNeedsHuman(raw: unknown): NeedsHumanState | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "needsHuman 字段无效");
  assertSafeExtensionKeys(raw, "needsHuman");
  if (
    !isSafeText(raw.reason, 1200) ||
    (raw.reasonKey !== undefined && !isSafeText(raw.reasonKey, 128)) ||
    !NEEDS_HUMAN_SOURCES.includes(raw.source as NeedsHumanSource) ||
    !isSafeInt(raw.at, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "needsHuman 记录损坏");
  }
  return raw as unknown as NeedsHumanState;
}
