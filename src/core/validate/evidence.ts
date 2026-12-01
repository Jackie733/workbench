import type { DiffEvidenceStatus, DiffFilesScope, ChangedFile, CommitInfo } from "../types/git.ts";
import type { EffectiveVerificationState, CriterionCoverageState } from "../types/validity.ts";
import { isRecord, assertSafeExtensionKeys, isSafeText, isSafeInt, SHA256_RE, TOKEN_ID_RE, REQUIREMENT_ID_RE } from "./primitives.ts";
import { WorkbenchError } from "../errors.ts";
import { GIT_REF_RE } from "./git.ts";
import type { AcceptanceGitEvidence, AcceptanceVerificationEvidence, AcceptanceSnapshot } from "../types/evidence.ts";
import { MAX_ACCEPTANCE_DIFF_BYTES, ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION, MAX_CRITERIA, MAX_SNAPSHOT_VERIFICATIONS } from "../types/shared.ts";
import { validateVerificationRecord, validateCriterionEntry } from "./records.ts";
import { validateScreenshotBatches } from "./screenshots.ts";

const DIFF_STATUSES: DiffEvidenceStatus[] = ["captured", "empty", "unavailable"];

const FILES_SCOPES: DiffFilesScope[] = ["baseline-relative", "worktree", "none"];

const EFFECTIVE_STATES: EffectiveVerificationState[] = ["passed", "failed", "stale", "unknown"];

const COVERAGE_STATES: CriterionCoverageState[] = ["passed", "failed", "stale", "unverified", "unavailable"];

function validateChangedFileEntry(raw: unknown, label: string): ChangedFile {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", `${label} 的文件记录无效`);
  assertSafeExtensionKeys(raw, `${label}.files`);
  if (
    !isSafeText(raw.path, 4096) ||
    raw.path.startsWith("/") ||
    raw.path.split("/").includes("..") ||
    !isSafeText(raw.status, 8) ||
    typeof raw.staged !== "boolean" ||
    typeof raw.unstaged !== "boolean"
  ) {
    throw new WorkbenchError("corrupt_record", `${label} 的文件记录损坏`);
  }
  return raw as unknown as ChangedFile;
}

function validateCommitInfoEntry(raw: unknown, label: string): CommitInfo {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", `${label} 的提交记录无效`);
  assertSafeExtensionKeys(raw, `${label}.commits`);
  if (
    typeof raw.hash !== "string" ||
    !GIT_REF_RE.test(raw.hash) ||
    typeof raw.shortHash !== "string" ||
    !isSafeText(raw.author, 400, true) ||
    !isSafeInt(raw.at, 0) ||
    !isSafeText(raw.subject, 2000, true)
  ) {
    throw new WorkbenchError("corrupt_record", `${label} 的提交记录损坏`);
  }
  return raw as unknown as CommitInfo;
}

export function validateAcceptanceGitEvidence(raw: unknown): AcceptanceGitEvidence {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance git 证据必须是对象");
  assertSafeExtensionKeys(raw, "acceptance.git");
  if (
    !DIFF_STATUSES.includes(raw.diffStatus as DiffEvidenceStatus) ||
    (raw.reason !== null && !isSafeText(raw.reason, 2000)) ||
    typeof raw.isGitRepo !== "boolean" ||
    (raw.baselineRequested !== null && (typeof raw.baselineRequested !== "string" || !GIT_REF_RE.test(raw.baselineRequested))) ||
    (raw.baselineHead !== null && (typeof raw.baselineHead !== "string" || !GIT_REF_RE.test(raw.baselineHead))) ||
    typeof raw.baselineAvailable !== "boolean" ||
    typeof raw.observedHead !== "string" ||
    (raw.fingerprint !== null && (typeof raw.fingerprint !== "string" || !SHA256_RE.test(raw.fingerprint))) ||
    typeof raw.dirty !== "boolean" ||
    !FILES_SCOPES.includes(raw.filesScope as DiffFilesScope) ||
    !Array.isArray(raw.files) ||
    raw.files.length > 5000 ||
    !Array.isArray(raw.commits) ||
    raw.commits.length > 100 ||
    !isSafeText(raw.diff, MAX_ACCEPTANCE_DIFF_BYTES, true) ||
    !isSafeInt(raw.diffBytes, 0) ||
    typeof raw.diffTruncated !== "boolean" ||
    !isSafeInt(raw.maxDiffBytes, 1) ||
    !Array.isArray(raw.binaryFiles) ||
    !Array.isArray(raw.omittedFiles) ||
    raw.binaryFiles.some((p) => typeof p !== "string" || !isSafeText(p, 4096)) ||
    raw.omittedFiles.some((p) => typeof p !== "string" || !isSafeText(p, 4096)) ||
    !isSafeInt(raw.capturedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance git 证据损坏");
  }
  for (const file of raw.files) validateChangedFileEntry(file, "acceptance.git");
  for (const commit of raw.commits) validateCommitInfoEntry(commit, "acceptance.git");
  if (raw.diffStatus === "captured" && raw.diffBytes !== Buffer.byteLength(String(raw.diff), "utf8")) {
    throw new WorkbenchError("corrupt_record", "acceptance git 证据的 diff 字节数与内容不一致");
  }
  return raw as unknown as AcceptanceGitEvidence;
}

export function validateAcceptanceVerificationEvidence(raw: unknown): AcceptanceVerificationEvidence {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "acceptance 验证证据必须是对象");
  assertSafeExtensionKeys(raw, "acceptance.verification");
  if (
    !EFFECTIVE_STATES.includes(raw.effectiveState as EffectiveVerificationState) ||
    (raw.staleReason !== null && !isSafeText(raw.staleReason, 2000)) ||
    typeof raw.selectedForAcceptance !== "boolean"
  ) {
    throw new WorkbenchError("corrupt_record", "acceptance 验证证据损坏");
  }
  return {
    record: validateVerificationRecord(raw.record),
    effectiveState: raw.effectiveState as EffectiveVerificationState,
    staleReason: (raw.staleReason ?? null) as string | null,
    selectedForAcceptance: raw.selectedForAcceptance,
  };
}

/** Validates one frozen acceptance artifact; guarantees the stored bytes can be trusted as history. */
export function validateAcceptanceSnapshot(raw: unknown, expectedRequirementId?: string): AcceptanceSnapshot {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "验收快照必须是对象");
  assertSafeExtensionKeys(raw, "验收快照");
  if (
    raw.schemaVersion !== ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION ||
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    typeof raw.requirementId !== "string" ||
    !REQUIREMENT_ID_RE.test(raw.requirementId) ||
    (expectedRequirementId && raw.requirementId !== expectedRequirementId) ||
    !isSafeInt(raw.capturedAt, 0) ||
    !isSafeInt(raw.acceptedAt, 0) ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    (raw.designHash !== "" && (typeof raw.designHash !== "string" || !SHA256_RE.test(raw.designHash))) ||
    typeof raw.codeSnapshotHash !== "string" ||
    !SHA256_RE.test(raw.codeSnapshotHash) ||
    (raw.codeRootKind !== "project" && raw.codeRootKind !== "sandbox") ||
    !Array.isArray(raw.criteria) ||
    raw.criteria.length > MAX_CRITERIA ||
    !Array.isArray(raw.coverage) ||
    !isSafeInt(raw.requiredTotal, 0) ||
    !isSafeInt(raw.requiredPassed, 0) ||
    !Array.isArray(raw.verifications) ||
    raw.verifications.length > MAX_SNAPSHOT_VERIFICATIONS ||
    !isSafeInt(raw.omittedVerificationCount, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "验收快照字段损坏");
  }
  for (const criterion of raw.criteria) validateCriterionEntry(criterion, "验收快照");
  for (const item of raw.coverage) {
    if (!isRecord(item)) throw new WorkbenchError("corrupt_record", "验收快照覆盖记录损坏");
    assertSafeExtensionKeys(item, "验收快照.coverage");
    if (
      !COVERAGE_STATES.includes(item.state as CriterionCoverageState) ||
      (item.reason !== null && !isSafeText(item.reason, 2000)) ||
      !Array.isArray(item.verificationIds) ||
      item.verificationIds.some((id) => typeof id !== "string" || !TOKEN_ID_RE.test(id))
    ) {
      throw new WorkbenchError("corrupt_record", "验收快照覆盖记录损坏");
    }
    validateCriterionEntry(item.criterion, "验收快照.coverage");
  }
  for (const verification of raw.verifications) validateAcceptanceVerificationEvidence(verification);
  validateAcceptanceGitEvidence(raw.git);
  if (raw.screenshots !== undefined) validateScreenshotBatches(raw.screenshots);
  if (typeof raw.contentDigest !== "string" || !SHA256_RE.test(raw.contentDigest)) {
    throw new WorkbenchError("corrupt_record", "验收快照缺少有效内容摘要");
  }
  return raw as unknown as AcceptanceSnapshot;
}
