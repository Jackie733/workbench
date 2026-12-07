import type { VerificationRecord } from "./evidence.ts";
import type { AggregateAcceptance, Criterion, Stage } from "./requirement.ts";
import type { DiffEvidenceStatus, GitObservation } from "./git.ts";

export type EffectiveVerificationState = "passed" | "failed" | "stale" | "unknown";

export interface EvaluatedVerification {
  record: VerificationRecord;
  effectiveState: EffectiveVerificationState;
  staleReason: string | null;
  staleReasonKey?: string;
  staleReasonParams?: UiMessageParams;
}

export type CriterionCoverageState = "passed" | "failed" | "stale" | "unverified" | "unavailable";

export interface CriterionCoverageItem {
  criterion: Criterion;
  state: CriterionCoverageState;
  verificationIds: string[];
  reason: string | null;
  reasonKey?: string;
  reasonParams?: UiMessageParams;
}

export interface CriteriaCoverage {
  items: CriterionCoverageItem[];
  requiredTotal: number;
  requiredPassed: number;
  optionalTotal: number;
  optionalPassed: number;
}

/**
 * Derived view state when every required automated command already passed and
 * only required manual checks remain before the acceptance gate can open (REQ-028).
 */
export interface ManualCheckPendingState {
  pendingItems: CriterionCoverageItem[];
  pendingIds: string[];
  /** Subset of pending IDs whose previous manual check went stale after code/spec changes. */
  staleIds: string[];
}

export interface ApprovalStatus {
  valid: boolean;
  reason: string | null;
  reasonKey?: string;
}

export interface AcceptanceGate {
  ok: boolean;
  blockers: string[];
  blockerRefs?: UiMessageRef[];
}

export type EvidenceContext = "live" | "accepted" | "aggregated" | "legacy-unavailable";

export type AcceptanceArtifactStatus = "none" | "available" | "missing" | "corrupt";

export type CoverageSource = "live" | "snapshot" | "acceptance-hashes" | "unavailable";

/** Where the displayed verification/diff evidence came from, and how it was recovered. */
/** Optional UI message reference so clients can localize stable states while old fields stay readable. */
export interface UiMessageRef {
  key: string;
  params?: UiMessageParams;
}

export type UiMessageParamValue = string | number | UiMessageRef;

export type UiMessageParams = Record<string, UiMessageParamValue>;

export interface EvidenceProvenance {
  context: EvidenceContext;
  coverageSource: CoverageSource;
  artifactStatus: AcceptanceArtifactStatus;
  reason: string | null;
  reasonKey?: string;
  reasonParams?: UiMessageParams;
  coverageReasonKey?: string;
  coverageReasonParams?: UiMessageParams;
  scopeNoteKey?: string;
  acceptedAt: number | null;
  snapshotId: string | null;
  snapshotPath: string | null;
  snapshotCapturedAt: number | null;
  specHash: string | null;
  codeSnapshotHash: string | null;
  verificationIds: string[];
  diffStatus: DiffEvidenceStatus | null;
  diffBytes: number;
  diffTruncated: boolean;
  fileCount: number;
  commitCount: number;
  baselineHead: string | null;
  observedHead: string | null;
  scopeNote: string | null;
}

export interface RequirementDiffView {
  context: EvidenceContext;
  status: DiffEvidenceStatus;
  reason: string | null;
  reasonKey?: string;
  reasonParams?: UiMessageParams;
  acceptedAt: number | null;
  snapshotId: string | null;
  snapshotCapturedAt: number | null;
  scopeNote: string | null;
  scopeNoteKey?: string;
  observation: GitObservation | null;
  /** Deterministic advisory signals when diff deletes test files, skips tests, or removes assertions. */
  testTamperingSignals?: string[];
}

export type ActionId =
  | "dispatch_design"
  | "authorize_fast_track"
  | "approve_and_implement"
  | "approve_only"
  | "request_changes"
  | "revise_plan"
  | "dispatch_implement"
  | "run_all_verifications"
  | "dispatch_fix"
  | "escalate_sota"
  | "dispatch_review"
  | "dispatch_design_review"
  | "dispatch_fix_review"
  | "focus_manual_checks"
  | "sync_base"
  | "accept"
  | "accept_override"
  | "complete_parent"
  | "reopen";

export interface BannerAction {
  id: ActionId;
  label: string;
  labelKey?: string;
  labelParams?: UiMessageParams;
  disabledReason?: string;
}

export interface ActionBanner {
  headline: string;
  headlineKey?: string;
  headlineParams?: UiMessageParams;
  tone: "neutral" | "info" | "success" | "warning" | "danger";
  primaryAction: BannerAction | null;
  secondaryActions: BannerAction[];
}

export interface ReviewValidity {
  effectiveState: "current" | "stale" | "missing";
  reason: string | null;
  reasonKey?: string;
}

export interface DesignReviewValidity {
  effectiveState: "current" | "stale" | "missing";
  reason: string | null;
  reasonKey?: string;
}

/**
 * Stable description of a requirement that currently needs human action.
 * Derived purely from `ValidityReport` so every future decision state inherits alerts.
 */
export interface HumanAttention {
  stage: Stage;
  /** Stable message key for front-end localization (falls back to `reason` when unknown). */
  reasonKey: string;
  /** Human-readable Chinese fallback for unknown message keys. */
  reason: string;
  reasonParams?: UiMessageParams;
  /** Blocking/danger states use the stronger error-style alert. */
  blocking: boolean;
  /** Stable identity used to de-duplicate alerts across runs and reconnects. */
  signature: string;
}

export interface ValidityReport {
  approval: ApprovalStatus;
  verifications: EvaluatedVerification[];
  coverage: CriteriaCoverage;
  acceptanceGate: AcceptanceGate;
  reviewValidity: ReviewValidity;
  /** Validity of independent design review report against current specHash + designHash (WB-22). */
  designReviewValidity?: DesignReviewValidity;
  /** Honest signal when fast_track only passed system-injected generic baseline checks with no dedicated tests (WB-23). */
  baselineOnlyWarning?: boolean;
  /** Present only when automated checks all passed and required manual checks still block acceptance (REQ-028). */
  manualCheckPending?: ManualCheckPendingState | null;
  banner: ActionBanner;
  needsDecision: boolean;
  decisionReason: string | null;
  decisionReasonKey?: string;
  decisionReasonParams?: UiMessageParams;
  evidenceContext: EvidenceContext;
  provenance: EvidenceProvenance;
  /** Aggregated close-out evidence when completion came from child delivery instead of code acceptance. */
  aggregateClose?: AggregateAcceptance;
}
