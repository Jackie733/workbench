import type { GitRemoteProvider } from "./project.ts";

export interface BaselineSnapshot {
  head: string;
  dirty: boolean;
  fingerprint: string;
  capturedAt: number;
}

export interface ChangedFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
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
  binaryFiles: string[];
  omittedFiles: string[];
  baselineRequested: string | null;
  baselineHead: string | null;
  baselineAvailable: boolean;
  commits: CommitInfo[];
  capturedAt: number;
}

export interface TaskDiffStats {
  additions: number;
  deletions: number;
  filesChanged: number;
}

export interface RemotePrLink {
  number: number;
  providerId?: number | null;
  url: string;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: "open" | "merged" | "closed";
  mergedAt?: number | null;
  mergeCommit?: string | null;
  lastSyncedAt: number;
}

export interface TaskPrLink extends RemotePrLink {
  provider: GitRemoteProvider;
  repo: string;
}

export interface TaskDeliveryState {
  deliveredAt: number;
  mode: "local_merge" | "pr";
  commitHash?: string;
  shortHash?: string;
  commitMessage?: string;
  targetBranch?: string;
  filesCount?: number;
  pr?: TaskPrLink | null;
}

export interface CascadeSyncItemResult {
  taskId: string;
  status: "synced" | "up_to_date" | "drifted" | "conflict" | "error";
  behindCount: number;
  error?: string;
}
