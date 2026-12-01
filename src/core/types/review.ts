export const REVIEW_VERDICTS = ["pass", "concern", "block"] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const REVIEW_FINDING_SEVERITIES = ["high", "medium", "low"] as const;

export type ReviewFindingSeverity = (typeof REVIEW_FINDING_SEVERITIES)[number];

export interface ReviewFinding {
  id: string;
  severity: ReviewFindingSeverity;
  title: string;
  detail?: string;
  criterionIds?: string[];
  files?: string[];
  suggestion?: string;
}

export interface ReviewReport {
  id: string;
  reviewerHarness: string;
  reviewerModel: string;
  verdict: ReviewVerdict;
  summary: string;
  markdown: string;
  findings?: ReviewFinding[];
  reviewedSpecHash: string;
  reviewedCodeSnapshotHash: string;
  /** Git HEAD commit SHA reviewed (e.g. WIP checkpoint), enabling exact incremental re-review diffs. */
  reviewedCommit?: string;
  /** Native reviewer CLI session ID, enabling same-harness same-model session resume on automatic re-review. */
  reviewerSessionId?: string;
  reviewedAt: number;
}

/** Independent heterogeneous design review report bound to specHash + designHash (WB-22 / FLOW §1.3). */
export interface DesignReviewReport {
  id: string;
  reviewerHarness: string;
  reviewerModel: string;
  verdict: ReviewVerdict;
  summary: string;
  markdown: string;
  findings?: ReviewFinding[];
  reviewedSpecHash: string;
  reviewedDesignHash: string;
  reviewedAt: number;
}
