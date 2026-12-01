export {
  isEnvironmentVerificationFailure,
  detectTestTamperingSignals,
  evaluateVerifications,
  isManualCriterion,
  evaluateCriteriaCoverage,
} from "./validity/verification.ts";

export {
  BASELINE_SCOPE_NOTE,
  WORKTREE_SCOPE_NOTE,
  evaluateRequirement,
} from "./validity/requirement.ts";

export type {
  EvaluateRequirementOptions,
} from "./validity/requirement.ts";

export {
  computeSpecHash,
  computeDesignHash,
  computeDecisionsHash,
} from "./validity/hashes.ts";

export {
  canDirectApproveWithDecisions,
  evaluateApproval,
} from "./validity/approval.ts";

export {
  deriveManualCheckPendingState,
  evaluateAcceptanceGate,
} from "./validity/acceptance.ts";

export {
  deriveActionBanner,
} from "./validity/banners.ts";

export {
  deriveHumanAttention,
  shouldEmitAttention,
  stableAttentionParams,
} from "./validity/attention.ts";

export {
  evaluateDesignReviewReport,
  isFastTrackBaselineOnly,
  evaluateReviewReport,
} from "./validity/review.ts";
