import type { UiMessageParams } from "./validity.ts";
import type { Stage } from "./requirement.ts";
import type { GitRemoteProvider } from "./project.ts";

export interface ChangedFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
}

export interface CommitInfo {
  hash: string;
  shortHash: string;
  author: string;
  at: number;
  subject: string;
}

export type DiffEvidenceStatus = "captured" | "empty" | "unavailable";

export type DiffFilesScope = "baseline-relative" | "worktree" | "none";

export interface GitObservation {
  isGitRepo: boolean;
  head: string;
  fingerprint: string | null;
  dirty: boolean;
  files: ChangedFile[];
  filesScope: DiffFilesScope;
  diff: string;
  diffBytes: number;
  diffTruncated: boolean;
  diffStatus: DiffEvidenceStatus;
  diffReason: string | null;
  diffReasonKey?: string;
  diffReasonParams?: UiMessageParams;
  binaryFiles: string[];
  omittedFiles: string[];
  baselineRequested: string | null;
  baselineHead: string | null;
  baselineAvailable: boolean;
  commits: CommitInfo[];
  capturedAt: number;
}

/** Git commit record created during the post-acceptance delivery / wrap-up stage. */
export interface DeliveryRecord {
  deliveredAt: number;
  commitHash: string;
  shortHash: string;
  commitMessage: string;
  files: string[];
  branch: string | null;
  prNumber?: number;
  prUrl?: string;
  note?: string;
}

export type CompletionStatus = "not_accepted" | "pending_delivery" | "pending_wrapup" | "complete" | "unknown";

export interface RequirementCompletion {
  status: CompletionStatus;
  reason: string | null;
}

/** Verified target landing and resumable wrap-up, bound to one human acceptance. */
export interface DeliverySettlement {
  acceptedAt: number;
  mode: "local" | "local_merge" | "pr" | null;
  targetBranch: string | null;
  landedCommit: string | null;
  landedAt: number | null;
  mainSync: "pending" | "complete" | "not_required";
  sandboxCleanup: "pending" | "complete" | "not_required";
  reason: string | null;
}

export interface DeliveryCandidateFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  inAcceptedSnapshot: boolean;
}

export type SandboxDriftStatus = "up_to_date" | "clean_behind" | "auto_mergeable" | "true_conflict";

export interface SiblingConflictInfo {
  requirementId: string;
  title: string;
  branch: string;
  stage: Stage;
  conflictFiles: string[];
  overlapFiles: string[];
  autoMergeable: boolean;
}

export interface SandboxDriftInfo {
  requirementId: string;
  branch: string;
  baseBranch?: string;
  baseHead: string;
  mainHead: string;
  targetRef?: string;
  remoteAheadCount?: number;
  behindCount: number;
  aheadCount: number;
  mainDirty: boolean;
  driftStatus: SandboxDriftStatus;
  overlapFiles: string[];
  conflictFiles: string[];
  canAutoSync: boolean;
  siblingConflicts?: SiblingConflictInfo[];
}

export interface MergeOrderEntry {
  requirementId: string;
  title: string;
  stage: Stage;
  branch: string;
  aheadCount: number;
  behindCount: number;
  driftStatus: SandboxDriftStatus;
  conflictFiles: string[];
  overlapFiles: string[];
  touchedFilesCount: number;
  conflictsWithSiblings: string[];
  autoMergeableSiblings: string[];
  pr?: RequirementGitHubPrLink | null;
  reason: "clean_leaf" | "auto_mergeable" | "sibling_conflict" | "main_conflict";
}

export interface MergeOrderRecommendation {
  generatedAt: number;
  baseBranch: string;
  mainHead: string;
  ordered: MergeOrderEntry[];
}

export interface CascadeSyncItemResult {
  requirementId: string;
  status: "synced" | "up_to_date" | "drifted" | "conflict" | "error";
  behindCount: number;
  driftStatus?: SandboxDriftStatus;
  conflictFiles?: string[];
  error?: string;
}

export interface DeliveryPreview {
  requirementId: string;
  stage: Stage;
  isGitRepo: boolean;
  codeRootKind: "project" | "sandbox";
  branch: string | null;
  head: string | null;
  dirty: boolean;
  sandboxActive: boolean;
  aheadCommitsCount: number;
  canCommit: boolean;
  canCreatePr: boolean;
  /** True when an accepted sandbox can be squashed and merged directly into local main (WB-20). */
  canMergeLocal?: boolean;
  /** Number of WIP checkpoint commits on the sandbox branch that will be squashed on delivery. */
  wipCommitCount?: number;
  /** True when the current content tree matches the accepted snapshot tree OID (WB-20 / FLOW §4.2). */
  treeMatchesAcceptance?: boolean;
  /** Human-readable reason when content tree or target base differs from acceptance. */
  treeMismatchReason?: string | null;
  remoteProvider: GitRemoteProvider | null;
  baseBranch: string | null;
  githubRepo: string | null;
  githubReady: boolean;
  githubReason: string | null;
  reason: string | null;
  suggestedMessage: string;
  suggestedBranch: string;
  /** Deterministic zero-LLM-token pre-filled PR title and body (WB-20 / FLOW §4.2). */
  suggestedPrTitle?: string;
  suggestedPrBody?: string;
  candidates: DeliveryCandidateFile[];
  acceptedSnapshotFileCount: number;
  delivered: DeliveryRecord | null;
  githubPr: RequirementGitHubPrLink | null;
  remoteBranchExists?: boolean;
  remoteBranchDiverged?: boolean;
  sandboxDrift?: SandboxDriftInfo | null;
}

export interface RequirementGitHubIssueLink {
  /** GitHub uses positive integer numbers (e.g. 42); Gitee uses alphanumeric ident (e.g. "I8ABCD"). */
  number: number | string;
  url: string;
  title: string;
  state: "open" | "progressing" | "closed" | "rejected";
  issueType?: string;
  programName?: string;
  lastSyncedStage?: Stage;
  lastSyncedAt: number;
}

export interface RequirementGitHubPrLink {
  number: number;
  /** Provider-internal id required for detail lookups (Gitee enterprise PR id). */
  providerId?: number | null;
  url: string;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: "open" | "merged" | "closed";
  mergedAt?: number | null;
  /** Provider-confirmed commit produced by merging the PR into its base branch. */
  mergeCommit?: string | null;
  lastSyncedAt: number;
}

export interface RequirementGitHubLink {
  provider?: GitRemoteProvider;
  repo: string;
  enterprise?: string;
  issue?: RequirementGitHubIssueLink | null;
  pr?: RequirementGitHubPrLink | null;
}
