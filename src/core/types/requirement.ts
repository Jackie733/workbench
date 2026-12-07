import type { ReviewVerdict, ReviewReport, DesignReviewReport } from "./review.ts";
import type { AcceptanceSnapshotReference, VerificationRecord, ScreenshotBatch, AcceptanceSnapshot } from "./evidence.ts";
import type { RunHandoffMode, AgentRunRecord, ProviderSessionCursor } from "./runs.ts";
import type { SCHEMA_VERSION, AttachmentMeta } from "./shared.ts";
import type { DeliveryRecord, DeliverySettlement, RequirementGitHubLink, RequirementCompletion } from "./git.ts";
import type { UiMessageParams, ValidityReport } from "./validity.ts";

export const STAGES = [
  "planning",
  "coding",
  "done",
  "cancelled",
] as const;

export type Stage = (typeof STAGES)[number];

export const REQUIREMENT_SCOPES = ["active", "done", "cancelled", "all", "archived"] as const;
export type RequirementScope = (typeof REQUIREMENT_SCOPES)[number];

export const TRACKS = ["plan_first", "fast_track"] as const;

export type Track = (typeof TRACKS)[number];

export const REQUIREMENT_KINDS = ["feature", "bug"] as const;

export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

export const REQUIREMENT_TIERS = ["standard", "sota"] as const;

export type RequirementTier = (typeof REQUIREMENT_TIERS)[number];

export type CriterionKind = "command" | "manual";

export interface Criterion {
  id: string;
  description: string;
  required: boolean;
  /** Execution mode: executable shell command (default when `command` is set) or human `manual` check. */
  kind?: CriterionKind;
  command?: string;
  /** Explicit human verification steps for `manual` criteria (WB-18 / FLOW §1.2). */
  steps?: string;
  /** True when auto-injected from generic project baseline command (e.g. fast_track / fallback) without requirement-specific test (WB-23). */
  systemInjected?: boolean;
}

export interface CriterionInput {
  id?: string;
  description: string;
  required?: boolean;
  kind?: CriterionKind;
  command?: string;
  steps?: string;
  systemInjected?: boolean;
}

export interface ManualCriterionCheck {
  criterionId: string;
  checked: boolean;
  checkedAt: number;
  specHash: string;
  codeSnapshotHash: string;
  note?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface DecisionItem {
  id: string;
  question: string;
  context?: string;
  options: DecisionOption[];
  /** Selected preset option ID (persisted as user ticks options asynchronously). */
  selectedOptionId?: string | null;
  /** Freeform custom answer typed by human (triggers revision exit rather than direct approve). */
  customAnswer?: string | null;
  decidedAt?: number | null;
}

export interface AdoptedDecision {
  id: string;
  question: string;
  answer: string;
  optionId?: string;
  optionLabel?: string;
  adoptedAt: number;
}

export type NeedsHumanSource =
  | "auto_heal_exhausted"
  | "review_loop_exhausted"
  | "agent_paused"
  | "bug_pause"
  | "env_failure";

export interface NeedsHumanState {
  reason: string;
  reasonKey?: string;
  source: NeedsHumanSource;
  at: number;
}

export interface ApprovalRecord {
  approvedAt: number;
  track: Track;
  specHash: string;
  designVersion: number;
  designHash: string;
  /** SHA-256 hash of adopted `humanDecisions` bound to this approval (WB-18). */
  decisionsHash?: string;
  baselineHead: string | null;
  baselineFingerprint: string | null;
  note?: string;
}

export interface ReviewDisposition {
  reviewId?: string;
  verdict?: ReviewVerdict;
  effectiveState: "current" | "stale" | "missing";
  acceptedRisks?: string[];
}

/** Aggregated close-out evidence when a parent requirement completes because all effective children delivered. */
export interface AggregateAcceptance {
  /** 参与本次收口的“已完成”子需求，按编号排序，保证证据指纹稳定。 */
  childIds: string[];
  /** 被忽略的已取消子需求，保留审计信息。 */
  cancelledChildIds: string[];
  completedAt: number;
  /** 对 childIds 对应的验收时间、代码快照与落地提交计算的 SHA-256。 */
  evidenceHash: string;
}

export interface AcceptanceRecord {
  acceptedAt: number;
  specHash: string;
  codeSnapshotHash: string;
  verificationIds: string[];
  note?: string;
  /** Optional human reason when accepting over a blocking/concern/stale/unreviewed state. */
  overrideReason?: string;
  /** Snapshot of review status and accepted risk items at acceptance time. */
  reviewDisposition?: ReviewDisposition;
  /** Reference to the immutable evidence artifact captured at acceptance; absent on legacy records. */
  snapshot?: AcceptanceSnapshotReference | null;
  /** Present when this completion is an aggregate close-out rather than a code acceptance. */
  aggregate?: AggregateAcceptance;
}

/** Derived parent progress across direct children; never persisted. */
export interface ParentAggregateStatus {
  childCount: number;
  completedCount: number;
  cancelledCount: number;
  pending: Array<{
    id: string;
    title: string;
    stage: Stage;
    completionStatus: RequirementCompletion["status"];
  }>;
  ready: boolean;
}

export interface BaselineSnapshot {
  head: string;
  fingerprint: string;
  dirty: boolean;
  capturedAt: number;
}

export type TimelineEventKind =
  | "created"
  | "spec_updated"
  | "design_proposed"
  | "approved"
  | "fast_tracked"
  | "changes_requested"
  | "plan_revised"
  | "tier_changed"
  | "verified"
  | "manual_checked"
  | "decisions_updated"
  | "needs_human"
  | "screenshots_captured"
  | "accepted"
  | "delivered"
  | "rejected"
  | "cancelled"
  | "reopened"
  | "discussed"
  | "attachment_added"
  | "attachment_removed"
  | "review_submitted"
  | "github_issue_linked"
  | "github_issue_synced"
  | "github_pr_created"
  | "github_pr_synced"
  | "sandbox_synced"
  | "sub_requirements_spawned"
  | "agent_run_started"
  | "agent_run_finished"
  | "agent_handoff"
  | "design_review_submitted"
  | "requirement_archived"
  | "requirement_restored"
  | "parent_completed";

export type DiscussionKind = "chat" | "annotation" | "refine_summary" | "steer";

export interface DiscussionEntry {
  id: string;
  at: number;
  actor: "human" | "agent";
  mode: "ask" | "refine";
  kind?: DiscussionKind;
  anchor?: string;
  harness?: string;
  model?: string;
  message: string;
  resolved?: boolean;
  adopted?: boolean;
  runId?: string;
  durationMs?: number;
  toolCallsCount?: number;
  handoffMode?: RunHandoffMode;
}

export interface ManagementReceipt {
  operationId: string;
  action: "archive" | "restore";
  expectedRevision: number;
  appliedRevision: number;
  appliedAt: number;
}

export interface TimelineEvent {
  id: string;
  at: number;
  kind: TimelineEventKind;
  actor: "human" | "agent" | "system";
  summary: string;
  detail?: string;
  runId?: string;
  managementReceipt?: ManagementReceipt;
}

export interface RequirementState {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  parentId?: string;
  title: string;
  /** Immutable original user input saved at creation time and pinned verbatim above spec.md (WB-18 / FLOW §1.1). */
  originalGoal?: string;
  stage: Stage;
  track: Track;
  /** Requirement kind: feature (default for legacy items) or bug (WB-21 / FLOW §1B). */
  kind?: RequirementKind;
  tier: RequirementTier;
  revision: number;
  archivedAt?: number;
  specHash: string;
  designVersion: number;
  designHash: string;
  criteria: Criterion[];
  /** Human manual criterion verification checkoffs bound to specHash + codeSnapshotHash (WB-18). */
  manualChecks?: ManualCriterionCheck[];
  /** Structured unresolved design decisions proposed by agent for inline human sign-off (WB-18). */
  pendingDecisions?: DecisionItem[];
  /** Authoritative human decisions adopted during planning and shared with coding/fixing/review (WB-18). */
  humanDecisions?: AdoptedDecision[];
  /** Explicit human takeover escalation when auto-heal or review-fix loop exhausts its budget (WB-19). */
  needsHuman?: NeedsHumanState | null;
  /** True when human triggered revisePlan (coding -> planning) so re-approval can offer sandbox reset (WB-19). */
  revisedFromCoding?: boolean;
  approval: ApprovalRecord | null;
  acceptance: AcceptanceRecord | null;
  delivery?: DeliveryRecord | null;
  deliverySettlement?: DeliverySettlement | null;
  baseline: BaselineSnapshot | null;
  verifications: VerificationRecord[];
  timeline: TimelineEvent[];
  lastFeedback: string | null;
  cancelReason?: string | null;
  /** Explicit marker for UI-facing requirements. */
  uiRelated?: boolean;
  /** Bounded screenshot evidence batches, newest last; at most MAX_SCREENSHOT_BATCHES. */
  screenshotBatches?: ScreenshotBatch[];
  discussions?: DiscussionEntry[];
  agentRuns?: AgentRunRecord[];
  /** Per-scope+provider native session cursors for dual-layer context handoff (WB-26). */
  providerSessions?: Record<string, ProviderSessionCursor>;
  reviewReport?: ReviewReport | null;
  /** Independent heterogeneous design review report; strictly isolated from coding `reviewReport` (WB-22). */
  designReviewReport?: DesignReviewReport | null;
  github?: RequirementGitHubLink | null;
  /** 可选附件元数据；旧数据无该字段时行为不变。 */
  attachments?: AttachmentMeta[];
  createdAt: number;
  updatedAt: number;
}

export interface RequirementSummary {
  id: string;
  parentId?: string;
  title: string;
  stage: Stage;
  completion?: RequirementCompletion;
  track: Track;
  /** Requirement kind: feature (default for legacy items) or bug (WB-21 / FLOW §1B). */
  kind?: RequirementKind;
  tier: RequirementTier;
  revision: number;
  archivedAt?: number;
  designVersion: number;
  criteriaCount: number;
  requiredTotal: number;
  requiredPassed: number;
  needsDecision: boolean;
  decisionReason: string | null;
  decisionReasonKey?: string;
  decisionReasonParams?: UiMessageParams;
  progressText: string;
  progressKey?: string;
  progressParams?: UiMessageParams;
  github?: RequirementGitHubLink | null;
  createdAt: number;
  updatedAt: number;
}

export interface RequirementDetail {
  state: RequirementState;
  completion?: RequirementCompletion;
  specMarkdown: string;
  designMarkdown: string;
  handoffMarkdown: string;
  designHistoryVersions: number[];
  validity: ValidityReport;
  /** Frozen acceptance artifact when available; lets the UI render immutable screenshot history. */
  acceptanceSnapshot?: AcceptanceSnapshot | null;
  /** Child requirements spawned from this requirement (populated on detail reads). */
  subRequirements?: RequirementSummary[];
  /** Derived aggregate progress across direct children (populated on detail reads). */
  parentAggregate?: ParentAggregateStatus;
}
