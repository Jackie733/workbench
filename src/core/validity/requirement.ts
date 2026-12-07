import type { AcceptanceSnapshot } from "../types/evidence.ts";
import type { AcceptanceArtifactStatus, UiMessageParams, EvidenceProvenance, EvaluatedVerification, CriteriaCoverage, CriterionCoverageItem, ValidityReport, EvidenceContext } from "../types/validity.ts";
import type { RequirementState } from "../types/requirement.ts";
import { evaluateApproval } from "./approval.ts";
import { evaluateReviewReport, evaluateDesignReviewReport, isFastTrackBaselineOnly } from "./review.ts";
import { evaluateAcceptanceGate, deriveManualCheckPendingState } from "./acceptance.ts";
import { deriveActionBanner } from "./banners.ts";
import { evaluateVerifications, evaluateCriteriaCoverage } from "./verification.ts";

export const BASELINE_SCOPE_NOTE = "基于验收基线采集的全部改动（不证明本需求独占所有文件）";

export const WORKTREE_SCOPE_NOTE = "基于工作区采集的改动（不证明本需求独占所有文件）";

export interface EvaluateRequirementOptions {
  acceptanceSnapshot?: AcceptanceSnapshot | null;
  acceptanceSnapshotStatus?: AcceptanceArtifactStatus;
  acceptanceSnapshotReason?: string | null;
  acceptanceSnapshotReasonKey?: string;
  acceptanceSnapshotReasonParams?: UiMessageParams;
}

function buildLiveProvenance(
  state: RequirementState,
  currentCodeSnapshotHash: string | null,
): EvidenceProvenance {
  return {
    context: "live",
    coverageSource: "live",
    artifactStatus: "none",
    reason: null,
    acceptedAt: null,
    snapshotId: null,
    snapshotPath: null,
    snapshotCapturedAt: null,
    specHash: state.specHash,
    codeSnapshotHash: currentCodeSnapshotHash,
    verificationIds: [],
    diffStatus: null,
    diffBytes: 0,
    diffTruncated: false,
    fileCount: 0,
    commitCount: 0,
    baselineHead: state.baseline?.head ?? null,
    observedHead: null,
    scopeNote: null,
  };
}

function evaluateLegacyDoneVerifications(state: RequirementState): EvaluatedVerification[] {
  const acc = state.acceptance!;
  const acceptedSet = new Set(acc.verificationIds);
  return state.verifications.map((record) => {
    if (record.specHash !== acc.specHash) {
      return {
        record,
        effectiveState: "stale",
        staleReason: "规范与验收记录不一致",
        staleReasonKey: "core.legacy.verify.specMismatch",
      };
    }
    if (record.codeSnapshotHash !== acc.codeSnapshotHash) {
      return {
        record,
        effectiveState: "stale",
        staleReason: "非验收代码快照下的验证记录",
        staleReasonKey: "core.legacy.verify.snapshotMismatch",
      };
    }
    if (record.timedOut) {
      return {
        record,
        effectiveState: "failed",
        staleReason: "命令执行超时",
        staleReasonKey: "core.verify.timeoutCommand",
      };
    }
    if (!record.passed) {
      return {
        record,
        effectiveState: "failed",
        staleReason: `退出码 ${record.exitCode ?? "未知"}`,
        staleReasonKey: "core.verify.exitCode",
        staleReasonParams: { code: record.exitCode ?? "-" },
      };
    }
    if (!acceptedSet.has(record.id)) {
      return {
        record,
        effectiveState: "stale",
        staleReason: "未被纳入该次验收的历史通过记录",
        staleReasonKey: "core.legacy.verify.notIncluded",
      };
    }
    return { record, effectiveState: "passed", staleReason: null };
  });
}

function evaluateLegacyDoneCoverage(
  state: RequirementState,
  evaluated: EvaluatedVerification[],
): {
  coverage: CriteriaCoverage;
  coverageSource: "acceptance-hashes" | "unavailable";
  coverageReason: string | null;
  coverageReasonKey?: string;
} {
  const acc = state.acceptance!;
  if (state.specHash !== acc.specHash) {
    const items: CriterionCoverageItem[] = state.criteria.map((criterion) => ({
      criterion,
      state: "unavailable",
      verificationIds: [],
      reason: "验收后规范或验收条件定义已变化，历史覆盖不可用",
      reasonKey: "core.legacy.coverage.specChanged",
    }));
    return {
      coverageSource: "unavailable",
      coverageReason: "验收后规范或验收条件定义已变化，历史覆盖不可用",
      coverageReasonKey: "core.legacy.coverage.specChanged",
      coverage: {
        items,
        requiredTotal: items.filter((i) => i.criterion.required).length,
        requiredPassed: 0,
        optionalTotal: items.filter((i) => !i.criterion.required).length,
        optionalPassed: 0,
      },
    };
  }

  const byId = new Map(evaluated.map((ev) => [ev.record.id, ev]));
  const missingAcceptedIds = acc.verificationIds.filter((vid) => {
    const ev = byId.get(vid);
    return !ev || ev.effectiveState !== "passed";
  });

  const items: CriterionCoverageItem[] = [];
  let requiredTotal = 0;
  let requiredPassed = 0;
  let optionalTotal = 0;
  let optionalPassed = 0;

  const verificationsByCriterion = new Map<string, EvaluatedVerification[]>();
  for (const ev of evaluated) {
    for (const cid of ev.record.criterionIds) {
      let bucket = verificationsByCriterion.get(cid);
      if (!bucket) {
        bucket = [];
        verificationsByCriterion.set(cid, bucket);
      }
      bucket.push(ev);
    }
  }

  for (const criterion of state.criteria) {
    const matching = verificationsByCriterion.get(criterion.id) ?? [];
    const verificationIds = matching.map((ev) => ev.record.id);
    const acceptedPass = matching.find((ev) => ev.effectiveState === "passed");
    const latest = matching.length > 0 ? matching[matching.length - 1]! : null;

    let coverageState: CriterionCoverageItem["state"] = "unverified";
    let reason: string | null = "历史验收未包含该条件的验证记录";
    let reasonKey: string | undefined = "core.legacy.coverage.missing";
    let reasonParams: UiMessageParams | undefined;

    if (acceptedPass) {
      coverageState = "passed";
      reason = null;
      reasonKey = undefined;
    } else if (missingAcceptedIds.length > 0) {
      coverageState = "unavailable";
      reason = "部分验收证据记录缺失或与验收哈希不一致，无法确认历史覆盖";
      reasonKey = "core.legacy.coverage.unavailable";
    } else if (latest) {
      if (latest.effectiveState === "failed") {
        coverageState = "failed";
        reason = latest.staleReason;
      } else {
        coverageState = "stale";
        reason = latest.staleReason;
      }
      reasonKey = latest.staleReasonKey;
      reasonParams = latest.staleReasonParams;
    }

    if (criterion.required) {
      requiredTotal += 1;
      if (coverageState === "passed") requiredPassed += 1;
    } else {
      optionalTotal += 1;
      if (coverageState === "passed") optionalPassed += 1;
    }
    items.push({
      criterion,
      state: coverageState,
      verificationIds,
      reason,
      ...(reasonKey ? { reasonKey } : {}),
      ...(reasonParams ? { reasonParams } : {}),
    });
  }

  return {
    coverageSource: missingAcceptedIds.length > 0 && requiredPassed === 0 ? "unavailable" : "acceptance-hashes",
    coverageReason:
      missingAcceptedIds.length > 0 ? "部分历史验收证据记录缺失或不一致，仅对已证实的记录恢复覆盖" : null,
    ...(missingAcceptedIds.length > 0
      ? { coverageReasonKey: "core.legacy.coverage.partial" }
      : {}),
    coverage: { items, requiredTotal, requiredPassed, optionalTotal, optionalPassed },
  };
}

export function evaluateRequirement(
  state: RequirementState,
  currentCodeSnapshotHash: string | null,
  options: EvaluateRequirementOptions = {},
): ValidityReport {
  const approval = evaluateApproval(state);
  const reviewValidity = evaluateReviewReport(state, currentCodeSnapshotHash);
  const designReviewValidity = evaluateDesignReviewReport(state);
  const baselineOnlyWarning = isFastTrackBaselineOnly(state);

  if (state.stage === "done" && state.acceptance) {
    const acc = state.acceptance;
    const snap = options.acceptanceSnapshot ?? null;
    const snapStatus: AcceptanceArtifactStatus =
      options.acceptanceSnapshotStatus ?? (snap ? "available" : acc.snapshot ? "missing" : "none");

    // 聚合收口不是代码验收：明确返回 aggregated，避免误判为“历史快照缺失”。
    if (acc.aggregate) {
      const verifications = evaluateVerifications(state, currentCodeSnapshotHash);
      const coverage = evaluateCriteriaCoverage(state, verifications, currentCodeSnapshotHash);
      const acceptanceGate = { ok: true, blockers: [] as string[] };
      const { banner, needsDecision, decisionReason, decisionReasonKey, decisionReasonParams } = deriveActionBanner(
        state,
        approval,
        coverage,
        acceptanceGate,
        reviewValidity,
        verifications,
        currentCodeSnapshotHash,
      );
      const provenance: EvidenceProvenance = {
        context: "aggregated",
        coverageSource: verifications.length > 0 ? "live" : "unavailable",
        artifactStatus: "none",
        reason: null,
        reasonKey: "core.evidence.aggregateClose",
        acceptedAt: acc.acceptedAt,
        snapshotId: null,
        snapshotPath: null,
        snapshotCapturedAt: null,
        specHash: acc.specHash,
        codeSnapshotHash: acc.codeSnapshotHash,
        verificationIds: [...acc.verificationIds],
        diffStatus: "unavailable",
        diffBytes: 0,
        diffTruncated: false,
        fileCount: 0,
        commitCount: 0,
        baselineHead: state.baseline?.head ?? null,
        observedHead: null,
        scopeNote: null,
      };
      return {
        approval,
        verifications,
        coverage,
        acceptanceGate,
        reviewValidity,
        designReviewValidity,
        baselineOnlyWarning,
        banner,
        needsDecision,
        decisionReason,
        ...(decisionReasonKey ? { decisionReasonKey } : {}),
        ...(decisionReasonParams ? { decisionReasonParams } : {}),
        evidenceContext: "aggregated",
        provenance,
        aggregateClose: acc.aggregate,
      };
    }

    const snapMatches =
      snap !== null &&
      snapStatus === "available" &&
      snap.requirementId === state.id &&
      snap.specHash === acc.specHash &&
      snap.codeSnapshotHash === acc.codeSnapshotHash &&
      snap.acceptedAt === acc.acceptedAt;

    if (snapMatches) {
      const verifications: EvaluatedVerification[] = snap.verifications.map((ev) => ({
        record: ev.record,
        effectiveState: ev.effectiveState,
        staleReason: ev.staleReason,
      }));
      const coverage: CriteriaCoverage = {
        items: snap.coverage,
        requiredTotal: snap.requiredTotal,
        requiredPassed: snap.requiredPassed,
        optionalTotal: snap.coverage.filter((i) => !i.criterion.required).length,
        optionalPassed: snap.coverage.filter((i) => !i.criterion.required && i.state === "passed").length,
      };
      const acceptanceGate = evaluateAcceptanceGate(state, approval, coverage);
      const { banner, needsDecision, decisionReason, decisionReasonKey, decisionReasonParams } = deriveActionBanner(
        state,
        approval,
        coverage,
        acceptanceGate,
        reviewValidity,
      );
      const provenance: EvidenceProvenance = {
        context: "accepted",
        coverageSource: "snapshot",
        artifactStatus: "available",
        reason: snap.git.reason,
        acceptedAt: acc.acceptedAt,
        snapshotId: snap.id,
        snapshotPath: acc.snapshot?.path ?? null,
        snapshotCapturedAt: snap.capturedAt,
        specHash: snap.specHash,
        codeSnapshotHash: snap.codeSnapshotHash,
        verificationIds: [...acc.verificationIds],
        diffStatus: snap.git.diffStatus,
        diffBytes: snap.git.diffBytes,
        diffTruncated: snap.git.diffTruncated,
        fileCount: snap.git.files.length,
        commitCount: snap.git.commits.length,
        baselineHead: snap.git.baselineHead,
        observedHead: snap.git.observedHead || null,
        scopeNote: snap.git.filesScope === "baseline-relative" ? BASELINE_SCOPE_NOTE : WORKTREE_SCOPE_NOTE,
        scopeNoteKey:
          snap.git.filesScope === "baseline-relative" ? "evidence.scope.baseline" : "evidence.scope.worktree",
      };
      return {
        approval,
        verifications,
        coverage,
        acceptanceGate,
        reviewValidity,
        designReviewValidity,
        baselineOnlyWarning,
        banner,
        needsDecision,
        decisionReason,
        ...(decisionReasonKey ? { decisionReasonKey } : {}),
        ...(decisionReasonParams ? { decisionReasonParams } : {}),
        evidenceContext: "accepted",
        provenance,
      };
    }

    // Legacy done record or missing/corrupt artifact: never backfill historical diff from current HEAD.
    const verifications = evaluateLegacyDoneVerifications(state);
    const { coverage, coverageSource, coverageReason, coverageReasonKey } = evaluateLegacyDoneCoverage(state, verifications);
    const acceptanceGate = evaluateAcceptanceGate(state, approval, coverage);
    const { banner, needsDecision, decisionReason, decisionReasonKey, decisionReasonParams } = deriveActionBanner(
      state,
      approval,
      coverage,
      acceptanceGate,
      reviewValidity,
    );
    const diffReasonKey =
      options.acceptanceSnapshotReasonKey ??
      (options.acceptanceSnapshotReason
        ? undefined
        : snapStatus === "available"
          ? "core.diff.mismatch"
          : acc.snapshot
            ? "core.diff.missing"
            : "core.diff.noSnapshot");
    const diffReasonParams = options.acceptanceSnapshotReasonKey ? options.acceptanceSnapshotReasonParams : undefined;
    const diffReason =
      options.acceptanceSnapshotReason ??
      (snapStatus === "available"
        ? "验收证据快照与验收记录不一致，历史 Diff 不可用"
        : acc.snapshot
          ? "验收证据文件缺失或损坏，历史 Diff 不可用"
          : "历史验收记录未固化代码差异快照，无法从当前工作区回溯");
    const provenance: EvidenceProvenance = {
      context: "legacy-unavailable",
      coverageSource,
      artifactStatus: snapStatus === "available" ? "corrupt" : snapStatus,
      reason: coverageReason ? `${diffReason}；${coverageReason}` : diffReason,
      ...(diffReasonKey ? { reasonKey: diffReasonKey } : {}),
      ...(diffReasonParams ? { reasonParams: diffReasonParams } : {}),
      ...(coverageReasonKey ? { coverageReasonKey } : {}),
      acceptedAt: acc.acceptedAt,
      snapshotId: acc.snapshot?.id ?? null,
      snapshotPath: acc.snapshot?.path ?? null,
      snapshotCapturedAt: acc.snapshot?.capturedAt ?? null,
      specHash: acc.specHash,
      codeSnapshotHash: acc.codeSnapshotHash,
      verificationIds: [...acc.verificationIds],
      diffStatus: "unavailable",
      diffBytes: 0,
      diffTruncated: false,
      fileCount: 0,
      commitCount: 0,
      baselineHead: state.baseline?.head ?? null,
      observedHead: null,
      scopeNote: null,
    };
    return {
      approval,
      verifications,
      coverage,
      acceptanceGate,
      reviewValidity,
      designReviewValidity,
      baselineOnlyWarning,
      banner,
      needsDecision,
      decisionReason,
      ...(decisionReasonKey ? { decisionReasonKey } : {}),
      ...(decisionReasonParams ? { decisionReasonParams } : {}),
      evidenceContext: "legacy-unavailable",
      provenance,
    };
  }

  const verifications = evaluateVerifications(state, currentCodeSnapshotHash);
  const coverage = evaluateCriteriaCoverage(state, verifications, currentCodeSnapshotHash);
  const acceptanceGate = evaluateAcceptanceGate(state, approval, coverage);
  const { banner, needsDecision, decisionReason, decisionReasonKey, decisionReasonParams } = deriveActionBanner(
    state,
    approval,
    coverage,
    acceptanceGate,
    reviewValidity,
    verifications,
    currentCodeSnapshotHash,
  );
  const evidenceContext: EvidenceContext = "live";
  return {
    approval,
    verifications,
    coverage,
    acceptanceGate,
    reviewValidity,
    designReviewValidity,
    baselineOnlyWarning,
    manualCheckPending: deriveManualCheckPendingState(
      state,
      approval,
      coverage,
      currentCodeSnapshotHash,
    ),
    banner,
    needsDecision,
    decisionReason,
    ...(decisionReasonKey ? { decisionReasonKey } : {}),
    ...(decisionReasonParams ? { decisionReasonParams } : {}),
    evidenceContext,
    provenance: buildLiveProvenance(state, currentCodeSnapshotHash),
  };
}
