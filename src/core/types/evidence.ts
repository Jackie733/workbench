import type { DiffEvidenceStatus, ChangedFile, DiffFilesScope, CommitInfo } from "./git.ts";
import type { EffectiveVerificationState, CriterionCoverageItem } from "./validity.ts";
import type { ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION } from "./shared.ts";
import type { Criterion } from "./requirement.ts";

export interface VerificationRecord {
  id: string;
  command: string;
  cwd: string;
  criterionIds: string[];
  specHash: string;
  codeSnapshotHash: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: number;
  endedAt: number;
  passed: boolean;
  outputPath: string;
  outputPreview: string;
  truncated: boolean;
}

export interface AcceptanceGitEvidence {
  diffStatus: DiffEvidenceStatus;
  reason: string | null;
  isGitRepo: boolean;
  baselineRequested: string | null;
  baselineHead: string | null;
  baselineAvailable: boolean;
  observedHead: string;
  fingerprint: string | null;
  dirty: boolean;
  files: ChangedFile[];
  filesScope: DiffFilesScope;
  commits: CommitInfo[];
  diff: string;
  diffBytes: number;
  diffTruncated: boolean;
  maxDiffBytes: number;
  binaryFiles: string[];
  omittedFiles: string[];
  capturedAt: number;
}

export interface AcceptanceVerificationEvidence {
  record: VerificationRecord;
  effectiveState: EffectiveVerificationState;
  staleReason: string | null;
  selectedForAcceptance: boolean;
}

/** Immutable record of exactly what a human reviewed at acceptance time. */
export interface AcceptanceSnapshot {
  schemaVersion: typeof ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION;
  id: string;
  requirementId: string;
  capturedAt: number;
  acceptedAt: number;
  specHash: string;
  designHash: string;
  codeSnapshotHash: string;
  codeRootKind: "project" | "sandbox";
  criteria: Criterion[];
  coverage: CriterionCoverageItem[];
  requiredTotal: number;
  requiredPassed: number;
  verifications: AcceptanceVerificationEvidence[];
  omittedVerificationCount: number;
  git: AcceptanceGitEvidence;
  /** Frozen screenshot metadata captured for this requirement; image bytes stay in screenshots/. */
  screenshots?: ScreenshotBatch[];
  contentDigest: string;
}

export interface AcceptanceSnapshotReference {
  id: string;
  path: string;
  schemaVersion: typeof ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION;
  capturedAt: number;
  contentDigest: string;
  sizeBytes: number;
}

export type ScreenshotTrigger = "auto_submit" | "manual" | "agent_attach" | "auto_collect";

export type ScreenshotBatchStatus = "captured" | "partial" | "skipped";

/** Scenario screenshots prove this requirement's change; matrix batches are generic route smoke checks. */
export type ScreenshotSource = "scenario" | "matrix";

export type ScreenshotPhase = "before" | "after" | "state";

/** Stable reason codes for workbench-generated screenshot skips; UI localizes them. */
export type ScreenshotSkipReasonCode =
  | "browser_missing"
  | "chrome_path_missing"
  | "puppeteer_path_missing"
  | "server_unavailable"
  | "browser_launch_failed"
  | "no_shots";

export interface ScreenshotShot {
  /** Stable shot ID such as S-<ts>-<uuid8>. */
  id: string;
  label: string;
  urlPath: string;
  viewport: string;
  theme: "light" | "dark";
  /** Requirement-relative PNG path such as screenshots/shot-<id>.png. */
  path: string;
  sha256: string;
  sizeBytes: number;
  /** Optional scene note explaining what state this shot verifies (≤ 500 characters). */
  description?: string;
  /** Optional change phase marker: baseline, result, or a specific runtime state. */
  phase?: ScreenshotPhase;
  /** Optional acceptance criterion IDs this shot supports, e.g. ["AC-4", "AC-5"]. */
  criterionIds?: string[];
}

export interface ScreenshotBatch {
  id: string;
  createdAt: number;
  trigger: ScreenshotTrigger;
  actor: "agent" | "human" | "system";
  specHash: string;
  codeSnapshotHash: string;
  status: ScreenshotBatchStatus;
  skipReason: string | null;
  /** Present for skips produced by the workbench itself; historical raw reason stays readable. */
  reasonCode?: ScreenshotSkipReasonCode | null;
  /** Missing on legacy batches; those are displayed as generic matrix inspections. */
  source?: ScreenshotSource;
  shots: ScreenshotShot[];
  durationMs: number;
}

export interface ScreenshotCaptureResult {
  status: ScreenshotBatchStatus;
  batchId: string | null;
  reason: string | null;
  reasonCode?: ScreenshotSkipReasonCode | null;
  reasonParams?: Record<string, string> | null;
  batch: ScreenshotBatch | null;
}
