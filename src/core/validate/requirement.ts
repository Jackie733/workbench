import { isRecord, assertSafeExtensionKeys, TOKEN_ID_RE, isSafeInt, isSafeText, SHA256_RE, isSafeHttpsUrl, REQUIREMENT_ID_RE } from "./primitives.ts";
import { isFiniteNonNeg, RUN_HANDOFF_MODES, validateAgentRunRecord, validateProviderSessions } from "./runs.ts";
import { type DiscussionEntry, STAGES, type Stage, type RequirementState, TRACKS, type Track, REQUIREMENT_KINDS, type RequirementKind, REQUIREMENT_TIERS, type RequirementTier, type TimelineEvent } from "../types/requirement.ts";
import { WorkbenchError } from "../errors.ts";
import type { RunHandoffMode } from "../types/runs.ts";
import { REVIEW_CHECK_STATUSES, type ReviewCheckStatus, type ReviewFinding, REVIEW_FINDING_SEVERITIES, type ReviewFindingSeverity, type ReviewReport, REVIEW_VERDICTS, type ReviewVerdict, type ReviewVerifiedCheck, type DesignReviewReport } from "../types/review.ts";
import { GIT_REF_RE, GITEE_ISSUE_IDENT_RE, GITEE_ENTERPRISE_RE, GITHUB_REPO_RE } from "./git.ts";
import type { RequirementGitHubIssueLink, RequirementGitHubPrLink, RequirementGitHubLink } from "../types/git.ts";
import { GIT_REMOTE_PROVIDERS, type GitRemoteProvider } from "../types/project.ts";
import { validateCriterionEntry, validateManualChecks, validatePendingDecisions, validateAdoptedDecisions, validateNeedsHuman, validateApproval, validateAcceptance, validateDelivery, validateDeliverySettlement, validateBaseline, validateVerificationRecord } from "./records.ts";
import { validateScreenshotBatches } from "./screenshots.ts";
import { SCHEMA_VERSION, MAX_SPEC_BYTES, MAX_TIMELINE, MAX_DISCUSSIONS, MAX_AGENT_RUNS } from "../types/shared.ts";
import { normalizeAttachments } from "../attachments.ts";

const DISCUSSION_KINDS = ["chat", "annotation", "refine_summary", "steer"] as const;

function validateDiscussionEntry(raw: unknown): DiscussionEntry {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "discussion 字段无效");
  assertSafeExtensionKeys(raw, "discussion");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeInt(raw.at, 0) ||
    (raw.actor !== "human" && raw.actor !== "agent") ||
    (raw.mode !== "ask" && raw.mode !== "refine") ||
    !isSafeText(raw.message, 32 * 1024) ||
    (raw.kind !== undefined &&
      (typeof raw.kind !== "string" || !(DISCUSSION_KINDS as readonly string[]).includes(raw.kind))) ||
    (raw.resolved !== undefined && typeof raw.resolved !== "boolean") ||
    (raw.adopted !== undefined && typeof raw.adopted !== "boolean") ||
    (raw.runId !== undefined && (typeof raw.runId !== "string" || raw.runId.length > 80)) ||
    (raw.durationMs !== undefined && !isFiniteNonNeg(raw.durationMs)) ||
    (raw.toolCallsCount !== undefined && !isSafeInt(raw.toolCallsCount, 0)) ||
    (raw.handoffMode !== undefined &&
      (typeof raw.handoffMode !== "string" || !RUN_HANDOFF_MODES.includes(raw.handoffMode as RunHandoffMode)))
  ) {
    throw new WorkbenchError("corrupt_record", "discussion 记录损坏");
  }
  return raw as unknown as DiscussionEntry;
}

function validateReviewFinding(raw: unknown): ReviewFinding {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "reviewReport.findings 项无效");
  assertSafeExtensionKeys(raw, "reviewReport.finding");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !REVIEW_FINDING_SEVERITIES.includes(raw.severity as ReviewFindingSeverity) ||
    !isSafeText(raw.title, 400) ||
    (raw.detail !== undefined && !isSafeText(raw.detail, 2000, true)) ||
    (raw.suggestion !== undefined && !isSafeText(raw.suggestion, 1500, true)) ||
    (raw.criterionIds !== undefined &&
      (!Array.isArray(raw.criterionIds) ||
        raw.criterionIds.length > 32 ||
        raw.criterionIds.some((cid) => typeof cid !== "string" || !TOKEN_ID_RE.test(cid)))) ||
    (raw.files !== undefined &&
      (!Array.isArray(raw.files) ||
        raw.files.length > 32 ||
        raw.files.some((f) => !isSafeText(f, 512))))
  ) {
    throw new WorkbenchError("corrupt_record", "reviewReport.findings 记录损坏");
  }
  return raw as unknown as ReviewFinding;
}

function validateReviewVerifiedCheck(raw: unknown): ReviewVerifiedCheck {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "reviewReport.verifiedChecks 字段无效");
  assertSafeExtensionKeys(raw, "reviewReport.verifiedCheck");
  if (
    typeof raw.criterionId !== "string" ||
    !TOKEN_ID_RE.test(raw.criterionId) ||
    !REVIEW_CHECK_STATUSES.includes(raw.status as ReviewCheckStatus) ||
    (raw.method !== undefined && !isSafeText(raw.method, 500)) ||
    (raw.evidence !== undefined && !isSafeText(raw.evidence, 1500, true))
  ) {
    throw new WorkbenchError("corrupt_record", "reviewReport.verifiedChecks 记录损坏");
  }
  return raw as unknown as ReviewVerifiedCheck;
}

function validateReviewReport(raw: unknown): ReviewReport | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "reviewReport 字段无效");
  assertSafeExtensionKeys(raw, "reviewReport");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.reviewerHarness, 64) ||
    !isSafeText(raw.reviewerModel, 200) ||
    !REVIEW_VERDICTS.includes(raw.verdict as ReviewVerdict) ||
    !isSafeText(raw.summary, 2000) ||
    !isSafeText(raw.markdown, 64 * 1024) ||
    (raw.findings !== undefined && (!Array.isArray(raw.findings) || raw.findings.length > 50)) ||
    (raw.verifiedChecks !== undefined && (!Array.isArray(raw.verifiedChecks) || raw.verifiedChecks.length > 64)) ||
    typeof raw.reviewedSpecHash !== "string" ||
    !SHA256_RE.test(raw.reviewedSpecHash) ||
    typeof raw.reviewedCodeSnapshotHash !== "string" ||
    !SHA256_RE.test(raw.reviewedCodeSnapshotHash) ||
    (raw.reviewedCommit !== undefined && (typeof raw.reviewedCommit !== "string" || !GIT_REF_RE.test(raw.reviewedCommit))) ||
    (raw.reviewerSessionId !== undefined && !isSafeText(raw.reviewerSessionId, 256)) ||
    !isSafeInt(raw.reviewedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "reviewReport 记录损坏");
  }
  if (Array.isArray(raw.findings)) {
    for (const f of raw.findings) validateReviewFinding(f);
  }
  if (Array.isArray(raw.verifiedChecks)) {
    for (const c of raw.verifiedChecks) validateReviewVerifiedCheck(c);
  }
  return raw as unknown as ReviewReport;
}

function validateDesignReviewReport(raw: unknown): DesignReviewReport | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "designReviewReport 字段无效");
  assertSafeExtensionKeys(raw, "designReviewReport");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.reviewerHarness, 64) ||
    !isSafeText(raw.reviewerModel, 200) ||
    !REVIEW_VERDICTS.includes(raw.verdict as ReviewVerdict) ||
    !isSafeText(raw.summary, 2000) ||
    !isSafeText(raw.markdown, 64 * 1024) ||
    (raw.findings !== undefined && (!Array.isArray(raw.findings) || raw.findings.length > 50)) ||
    typeof raw.reviewedSpecHash !== "string" ||
    !SHA256_RE.test(raw.reviewedSpecHash) ||
    typeof raw.reviewedDesignHash !== "string" ||
    !SHA256_RE.test(raw.reviewedDesignHash) ||
    !isSafeInt(raw.reviewedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "designReviewReport 记录损坏");
  }
  if (Array.isArray(raw.findings)) {
    for (const f of raw.findings) validateReviewFinding(f);
  }
  return raw as unknown as DesignReviewReport;
}

function validateRequirementGitHubIssue(raw: unknown): RequirementGitHubIssueLink | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "github.issue 字段无效");
  assertSafeExtensionKeys(raw, "github.issue");
  const validNumber =
    isSafeInt(raw.number, 1) || (typeof raw.number === "string" && GITEE_ISSUE_IDENT_RE.test(raw.number));
  if (
    !validNumber ||
    !isSafeHttpsUrl(raw.url) ||
    !isSafeText(raw.title, 400) ||
    (raw.state !== "open" && raw.state !== "progressing" && raw.state !== "closed" && raw.state !== "rejected") ||
    (raw.issueType !== undefined && !isSafeText(raw.issueType, 100, true)) ||
    (raw.programName !== undefined && !isSafeText(raw.programName, 200, true)) ||
    (raw.lastSyncedStage !== undefined && !STAGES.includes(raw.lastSyncedStage as Stage)) ||
    !isSafeInt(raw.lastSyncedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "github.issue 记录损坏");
  }
  return raw as unknown as RequirementGitHubIssueLink;
}

function validateRequirementGitHubPr(raw: unknown): RequirementGitHubPrLink | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "github.pr 字段无效");
  assertSafeExtensionKeys(raw, "github.pr");
  if (
    !isSafeInt(raw.number, 1) ||
    (raw.providerId !== undefined && raw.providerId !== null && !isSafeInt(raw.providerId, 1)) ||
    !isSafeHttpsUrl(raw.url) ||
    !isSafeText(raw.title, 400) ||
    !isSafeText(raw.headBranch, 256) ||
    !isSafeText(raw.baseBranch, 256) ||
    (raw.state !== "open" && raw.state !== "merged" && raw.state !== "closed") ||
    (raw.mergedAt !== undefined && raw.mergedAt !== null && !isSafeInt(raw.mergedAt, 0)) ||
    (raw.mergeCommit !== undefined && raw.mergeCommit !== null &&
      (typeof raw.mergeCommit !== "string" || !/^[0-9a-f]{40,64}$/i.test(raw.mergeCommit))) ||
    !isSafeInt(raw.lastSyncedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "github.pr 记录损坏");
  }
  return raw as unknown as RequirementGitHubPrLink;
}

function validateRequirementGitHubLink(raw: unknown): RequirementGitHubLink | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "state.github 字段无效");
  assertSafeExtensionKeys(raw, "state.github");
  if (raw.provider !== undefined && !GIT_REMOTE_PROVIDERS.includes(raw.provider as GitRemoteProvider)) {
    throw new WorkbenchError("corrupt_record", "state.github.provider 格式损坏");
  }
  if (raw.enterprise !== undefined && (typeof raw.enterprise !== "string" || !GITEE_ENTERPRISE_RE.test(raw.enterprise))) {
    throw new WorkbenchError("corrupt_record", "state.github.enterprise 格式损坏");
  }
  const allowEmptyRepo = raw.provider === "gitee" && typeof raw.enterprise === "string" && raw.enterprise.length > 0;
  if (typeof raw.repo !== "string" || (raw.repo === "" ? !allowEmptyRepo : !GITHUB_REPO_RE.test(raw.repo))) {
    throw new WorkbenchError("corrupt_record", "state.github.repo 格式损坏");
  }
  validateRequirementGitHubIssue(raw.issue);
  validateRequirementGitHubPr(raw.pr);
  return raw as unknown as RequirementGitHubLink;
}

export function validateRequirementState(raw: unknown, expectedId?: string): RequirementState {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "state.json 必须是对象");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new WorkbenchError("unsupported_schema", `不支持的 state.json 版本: ${String(raw.schemaVersion)}`);
  }
  assertSafeExtensionKeys(raw, "state.json");
  if (
    typeof raw.id !== "string" ||
    !REQUIREMENT_ID_RE.test(raw.id) ||
    (expectedId && raw.id !== expectedId) ||
    (raw.parentId !== undefined && (typeof raw.parentId !== "string" || !REQUIREMENT_ID_RE.test(raw.parentId) || raw.parentId === raw.id)) ||
    !isSafeText(raw.title, 400) ||
    (raw.originalGoal !== undefined && !isSafeText(raw.originalGoal, MAX_SPEC_BYTES, true)) ||
    !STAGES.includes(raw.stage as Stage) ||
    !TRACKS.includes(raw.track as Track) ||
    (raw.kind !== undefined && !REQUIREMENT_KINDS.includes(raw.kind as RequirementKind)) ||
    !REQUIREMENT_TIERS.includes(raw.tier as RequirementTier) ||
    !isSafeInt(raw.revision, 1) ||
    (raw.archivedAt !== undefined && (!isSafeInt(raw.archivedAt, 1) ||
      !(raw.stage === "cancelled" || (raw.stage === "done" && raw.acceptance !== null && raw.acceptance !== undefined)))) ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    !isSafeInt(raw.designVersion, 0) ||
    typeof raw.designHash !== "string" ||
    (raw.designHash !== "" && !SHA256_RE.test(raw.designHash)) ||
    !Array.isArray(raw.criteria) ||
    !Array.isArray(raw.verifications) ||
    !Array.isArray(raw.timeline) ||
    raw.timeline.length > MAX_TIMELINE ||
    (raw.discussions !== undefined && (!Array.isArray(raw.discussions) || raw.discussions.length > MAX_DISCUSSIONS)) ||
    (raw.agentRuns !== undefined && (!Array.isArray(raw.agentRuns) || raw.agentRuns.length > MAX_AGENT_RUNS)) ||
    (raw.lastFeedback !== null && !isSafeText(raw.lastFeedback, 8000, true)) ||
    (raw.cancelReason !== undefined && raw.cancelReason !== null && !isSafeText(raw.cancelReason, 8000, true)) ||
    (raw.uiRelated !== undefined && typeof raw.uiRelated !== "boolean") ||
    (raw.revisedFromCoding !== undefined && typeof raw.revisedFromCoding !== "boolean") ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeInt(raw.updatedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "state.json 字段校验失败");
  }
  for (const c of raw.criteria) {
    validateCriterionEntry(c, "state.json");
  }
  validateManualChecks(raw.manualChecks);
  validatePendingDecisions(raw.pendingDecisions);
  validateAdoptedDecisions(raw.humanDecisions);
  validateNeedsHuman(raw.needsHuman);
  validateApproval(raw.approval);
  validateAcceptance(raw.acceptance);
  validateDelivery(raw.delivery);
  validateDeliverySettlement(raw.deliverySettlement);
  validateBaseline(raw.baseline);
  validateReviewReport(raw.reviewReport);
  validateDesignReviewReport(raw.designReviewReport);
  validateRequirementGitHubLink(raw.github);
  if (raw.screenshotBatches !== undefined) validateScreenshotBatches(raw.screenshotBatches);
  normalizeAttachments(raw.attachments);
  if (Array.isArray(raw.discussions)) {
    for (const d of raw.discussions) validateDiscussionEntry(d);
  }
  if (Array.isArray(raw.agentRuns)) {
    for (const r of raw.agentRuns) validateAgentRunRecord(r);
  }
  validateProviderSessions(raw.providerSessions, "state.json");
  for (const v of raw.verifications) validateVerificationRecord(v);
  for (const ev of raw.timeline as TimelineEvent[]) {
    if (
      !isRecord(ev) ||
      typeof ev.id !== "string" ||
      !isSafeInt(ev.at, 0) ||
      typeof ev.summary !== "string" ||
      (ev.runId !== undefined && (typeof ev.runId !== "string" || !TOKEN_ID_RE.test(ev.runId)))
    ) {
      throw new WorkbenchError("corrupt_record", "timeline 记录损坏");
    }
    if (ev.managementReceipt !== undefined) {
      const receipt = ev.managementReceipt;
      if (!isRecord(receipt) ||
        Object.keys(receipt).some((key) => !["operationId", "action", "expectedRevision", "appliedRevision", "appliedAt"].includes(key)) ||
        typeof receipt.operationId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.operationId) ||
        !isSafeInt(receipt.expectedRevision, 0) ||
        !isSafeInt(receipt.appliedRevision, 1) ||
        receipt.appliedRevision !== receipt.expectedRevision + 1 ||
        !isSafeInt(receipt.appliedAt, 1) || receipt.appliedAt !== ev.at ||
        !((receipt.action === "archive" && ev.kind === "requirement_archived") ||
          (receipt.action === "restore" && ev.kind === "requirement_restored"))) {
        throw new WorkbenchError("corrupt_record", "timeline 管理凭据损坏");
      }
    }
  }
  return raw as unknown as RequirementState;
}
