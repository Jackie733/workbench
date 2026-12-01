import type { RequirementState } from "../types/requirement.ts";
import type { DesignReviewValidity, ReviewValidity } from "../types/validity.ts";

/**
 * WB-22 / FLOW §1.3: evaluates independent heterogeneous design review against current specHash + designHash.
 * Strictly isolated from coding `reviewReport` and never blocks human approval or acceptance.
 */
export function evaluateDesignReviewReport(state: RequirementState): DesignReviewValidity {
  const report = state.designReviewReport;
  if (!report) {
    return { effectiveState: "missing", reason: null };
  }
  if (report.reviewedSpecHash !== state.specHash) {
    return {
      effectiveState: "stale",
      reason: "需求规范或验收条件在方案评审后已更新",
      reasonKey: "core.designReview.staleSpec",
    };
  }
  if (!state.designHash || report.reviewedDesignHash !== state.designHash) {
    return {
      effectiveState: "stale",
      reason: "技术方案正文在方案评审后已更新",
      reasonKey: "core.designReview.staleDesign",
    };
  }
  return { effectiveState: "current", reason: null };
}

const GENERIC_BASELINE_DESC_RE = /^(?:项目快速基线验证通过|项目自动化验证通过)$/;

/**
 * WB-23 / FLOW §2.5: honest signal when a `fast_track` item only relies on generic system-injected
 * project baseline command(s) without any requirement-specific test or manual check.
 */
export function isFastTrackBaselineOnly(state: RequirementState): boolean {
  if (state.track !== "fast_track") return false;
  const required = state.criteria.filter((c) => c.required);
  if (required.length === 0) return false;
  return required.every(
    (c) =>
      c.systemInjected === true ||
      (c.kind !== "manual" && Boolean(c.command) && GENERIC_BASELINE_DESC_RE.test(c.description.trim())),
  );
}

export function evaluateReviewReport(
  state: RequirementState,
  currentCodeSnapshotHash: string | null,
): ReviewValidity {
  const report = state.reviewReport;
  if (!report) {
    return { effectiveState: "missing", reason: null };
  }
  if (report.reviewedSpecHash !== state.specHash) {
    return {
      effectiveState: "stale",
      reason: "需求规范或验收条件已修改，建议复审",
      reasonKey: "core.review.staleSpec",
    };
  }
  if (!currentCodeSnapshotHash || report.reviewedCodeSnapshotHash !== currentCodeSnapshotHash) {
    return {
      effectiveState: "stale",
      reason: "审查后工作区代码已有新改动，建议复审",
      reasonKey: "core.review.staleCode",
    };
  }
  return { effectiveState: "current", reason: null };
}
