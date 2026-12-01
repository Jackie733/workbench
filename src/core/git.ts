export type { BaselineSnapshot, ChangedFile, CommitInfo, GitObservation } from "./types.ts";
export { resolveGitCommitEnv } from "./git/commands.ts";
export {
  observeGitSnapshot,
  resolveProjectRequirementSnapshots,
  inspectWorkingTreeForDelivery,
  computeSelectedFilesContentTreeFingerprint,
  captureWorkingTreeTreeOid,
} from "./git/snapshot.ts";
export { detectOmittedDiffContent, observeGitChanges, observeIncrementalDiff } from "./git/diff.ts";
export {
  commitFilesInGit,
  countWipCommitsBetween,
  squashBranchCommitsToSingleCommit,
  getHeadCommitInfo,
  countCommitsBetween,
  listCommittedFilesBetween,
} from "./git/commits.ts";
export {
  getGitRemoteUrl,
  resolveDefaultBaseBranch,
  createFeatureBranchAtHead,
  pushBranchToRemote,
  fetchRemoteBranch,
  resolveTargetMainRef,
  inspectRemoteBranchDivergence,
  fetchAndFastForwardBranch,
  type TargetMainRefInfo,
} from "./git/branches.ts";
export {
  isAncestorCommit,
  hasMergeCommitsBetween,
  inspectMergeTreeConflict,
  extractMergeConflictContext,
  type MergeTreeConflictResult,
} from "./git/merge.ts";
