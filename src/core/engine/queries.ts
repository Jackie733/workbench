import { WorkbenchError } from "../errors.ts";
import { deriveRequirementCompletion, matchesRequirementScope } from "../completion.ts";
import {
  listAgentRuns,
  listChildRequirementIds,
  listRequirementIds,
  pruneProjectRunTraces,
  readAgentRun,
  readAgentRunContext,
  readAgentRunTrace,
  readDesignHistory,
  readRequirementBundle,
  readVerificationEvidence,
  writeAgentRunContext,
  type RequirementBundle,
} from "../store.ts";
import {
  REQUIREMENT_SCOPES,
  type AgentRunRecord,
  type RequirementDetail,
  type RequirementSummary,
  type RequirementScope,
  type RunContextSnapshot,
  type RunTraceEvent,
  type Stage,
  type VerificationRecord,
} from "../types.ts";
import { toDetail, toSummary } from "./shared.ts";

export interface CorruptRequirementEntry {
  id: string;
  code: string;
  message: string;
}

export function listRequirements(
  root: string,
  options: {
    scope?: RequirementScope;
    includeArchived?: boolean;
    stage?: Stage;
    currentCodeSnapshotHash?: string | null;
    codeSnapshotsById?: ReadonlyMap<string, string | null>;
    onCorrupt?: (entry: CorruptRequirementEntry) => void;
  } = {},
): RequirementSummary[] {
  const ids = listRequirementIds(root);
  const scope = options.scope ?? "active";
  if (!(REQUIREMENT_SCOPES as readonly string[]).includes(scope)) {
    throw new WorkbenchError("invalid_input", `无效的 scope: ${String(scope)}`);
  }
  const snapshot = options.currentCodeSnapshotHash ?? null;
  const summaries: RequirementSummary[] = [];

  for (const id of ids) {
    let bundle: RequirementBundle;
    try {
      bundle = readRequirementBundle(root, id);
    } catch (error) {
      const code = error instanceof WorkbenchError ? error.code : "corrupt_record";
      const message = error instanceof Error ? error.message : String(error);
      options.onCorrupt?.({ id, code, message });
      continue;
    }
    const stage = bundle.state.stage;
    const completion = deriveRequirementCompletion(bundle.state);
    if (!(scope === "all" && options.includeArchived) &&
      !matchesRequirementScope({ stage, completion, archivedAt: bundle.state.archivedAt }, scope)) continue;
    if (options.stage && stage !== options.stage) continue;
    const effectiveSnapshot = options.codeSnapshotsById?.has(id)
      ? (options.codeSnapshotsById.get(id) ?? null)
      : snapshot;
    summaries.push(toSummary(bundle, effectiveSnapshot));
  }

  return summaries.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
}

export function getRequirement(
  root: string,
  id: string,
  options: { currentCodeSnapshotHash?: string | null } = {},
): RequirementDetail {
  const bundle = readRequirementBundle(root, id);
  const detail = toDetail(bundle, options.currentCodeSnapshotHash ?? null);
  const subRequirementIds = listChildRequirementIds(root, id);
  if (subRequirementIds.length === 0) return detail;
  const snapshot = options.currentCodeSnapshotHash ?? null;
  const subRequirements: RequirementSummary[] = [];
  for (const subId of subRequirementIds) {
    try {
      subRequirements.push(toSummary(readRequirementBundle(root, subId), snapshot));
    } catch {
      // Skip corrupt child records; the parent detail still loads.
    }
  }
  subRequirements.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  return subRequirements.length > 0 ? { ...detail, subRequirements } : detail;
}

export function getDesignHistoryVersion(root: string, id: string, version: number): string {
  return readDesignHistory(root, id, version);
}

export function getVerificationEvidence(
  root: string,
  id: string,
  verificationId: string,
): { record: VerificationRecord; log: string } {
  return readVerificationEvidence(root, id, verificationId);
}

export function getAgentRunDetail(
  root: string,
  id: string,
  runId: string,
): { record: AgentRunRecord; log: string } {
  return readAgentRun(root, id, runId);
}

export function listRequirementAgentRuns(root: string, id: string): AgentRunRecord[] {
  return listAgentRuns(root, id);
}

export function getAgentRunTrace(
  root: string,
  id: string,
  runId: string,
  opts?: { afterSeq?: number; limit?: number },
): {
  record: AgentRunRecord;
  events: RunTraceEvent[];
  nextSeq: number;
  totalEvents: number;
  hasMore: boolean;
  traceAvailable: boolean;
} {
  return readAgentRunTrace(root, id, runId, opts);
}

export function getAgentRunContext(root: string, id: string, runId: string): RunContextSnapshot | null {
  return readAgentRunContext(root, id, runId);
}

export function saveAgentRunContext(
  root: string,
  id: string,
  runId: string,
  snapshot: RunContextSnapshot,
): string {
  return writeAgentRunContext(root, id, runId, snapshot);
}

export function pruneProjectTraces(
  root: string,
  olderThanDays: number,
  activeRunIds?: Set<string>,
): { deletedFiles: number; freedBytes: number; scannedRuns: number } {
  return pruneProjectRunTraces(root, olderThanDays, activeRunIds);
}
