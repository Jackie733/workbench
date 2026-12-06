export type { SandboxDriftInfo } from "./types.ts";

export {
  syncRequirementMirrorToSandbox,
} from "./worktree/shared.ts";
export {
  type CreateWorktreeOptions,
  createOrReuseWorktree,
  retryOrIgnoreSandboxSetup,
  commitSandboxWipCheckpoint,
  resetSandboxToBaseHead,
  syncCleanSandboxBeforeFirstImplement,
  prewarmWorktreeInBackground,
} from "./worktree/setup.ts";
export {
  reconcileSandboxBaseline,
  inspectSandboxDrift,
  inspectProjectSandboxesBatch,
  syncSandboxBase,
  recommendSandboxMergeOrder,
  cascadeSyncProjectSandboxes,
  prepareSandboxConflictResolution,
} from "./worktree/drift.ts";
export {
  applySandboxToMain,
  inspectSandboxUnsavedWork,
  cleanupSandboxOnCancel,
  discardSandboxWorktree,
  mergeSandboxToMain,
  type SandboxPrSyncDeps,
  syncSandboxPrAndCleanup,
} from "./worktree/delivery.ts";
