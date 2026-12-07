import { WorkbenchError } from "../errors.ts";
import { canonicalRoot, resolveSafePath } from "../fs.ts";
import { deriveRequirementCompletion, matchesRequirementScope, summarizeParentAggregate } from "../completion.ts";
import {
  listAgentRuns,
  listChildRequirementIds,
  listRequirementIds,
  loadAcceptanceSnapshotForState,
  pruneProjectRunTraces,
  readAgentRun,
  readAgentRunContext,
  readAgentRunTrace,
  readDesignHistory,
  readRequirementBundle,
  readRequirementStateOnly,
  readVerificationEvidence,
  writeAgentRunContext,
} from "../store.ts";
import {
  REQUIREMENT_SCOPES,
  WORKBENCH_DIR,
  type AgentRunRecord,
  type RequirementDetail,
  type RequirementState,
  type RequirementSummary,
  type RequirementScope,
  type RunContextSnapshot,
  type RunTraceEvent,
  type Stage,
  type VerificationRecord,
} from "../types.ts";
import { toDetail, toSummaryFromState } from "./shared.ts";

export interface CorruptRequirementEntry {
  id: string;
  code: string;
  message: string;
}

export function listRequirements(
  root: string,
  options: {
    scope?: RequirementScope;
    stage?: Stage;
    currentCodeSnapshotHash?: string | null;
    codeSnapshotsById?: ReadonlyMap<string, string | null>;
    onCorrupt?: (entry: CorruptRequirementEntry) => void;
  } = {},
): RequirementSummary[] {
  const base = canonicalRoot(root);
  const ids = listRequirementIds(base);
  const scope = options.scope ?? "active";
  if (!(REQUIREMENT_SCOPES as readonly string[]).includes(scope)) {
    throw new WorkbenchError("invalid_input", `无效的 scope: ${String(scope)}`);
  }
  const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  const snapshot = options.currentCodeSnapshotHash ?? null;
  const summaries: RequirementSummary[] = [];

  for (const id of ids) {
    let state: RequirementState;
    try {
      state = readRequirementStateOnly(base, id, {
        verifiedBase: base,
        verifiedItemsDir: itemsDir,
        skipProjectCheck: true,
      });
    } catch (error) {
      const code = error instanceof WorkbenchError ? error.code : "corrupt_record";
      const message = error instanceof Error ? error.message : String(error);
      options.onCorrupt?.({ id, code, message });
      continue;
    }
    const stage = state.stage;
    const completion = deriveRequirementCompletion(state);
    if (!matchesRequirementScope({ stage, completion, archivedAt: state.archivedAt }, scope)) continue;
    if (options.stage && stage !== options.stage) continue;
    const effectiveSnapshot = options.codeSnapshotsById?.has(id)
      ? (options.codeSnapshotsById.get(id) ?? null)
      : snapshot;
    const loadedSnapshot =
      state.stage === "done" && state.acceptance?.snapshot
        ? loadAcceptanceSnapshotForState(base, state)
        : undefined;
    summaries.push(toSummaryFromState(state, effectiveSnapshot, loadedSnapshot));
  }

  return summaries.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
}

/** Lightweight state-only lookup for metadata callers that do not need markdown, snapshots, or children. */
export function getRequirementState(root: string, id: string): RequirementState {
  return readRequirementStateOnly(root, id);
}

export function getRequirement(
  root: string,
  id: string,
  options: { currentCodeSnapshotHash?: string | null } = {},
): RequirementDetail {
  const base = canonicalRoot(root);
  const bundle = readRequirementBundle(base, id);
  const detail = toDetail(bundle, options.currentCodeSnapshotHash ?? null);
  const subRequirementIds = listChildRequirementIds(base, id);
  if (subRequirementIds.length === 0) return detail;
  const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  const snapshot = options.currentCodeSnapshotHash ?? null;
  const subRequirements: RequirementSummary[] = [];
  for (const subId of subRequirementIds) {
    try {
      const subState = readRequirementStateOnly(base, subId, {
        verifiedBase: base,
        verifiedItemsDir: itemsDir,
        skipProjectCheck: true,
      });
      const loadedSnapshot =
        subState.stage === "done" && subState.acceptance?.snapshot
          ? loadAcceptanceSnapshotForState(base, subState)
          : undefined;
      subRequirements.push(toSummaryFromState(subState, snapshot, loadedSnapshot));
    } catch {
      // Skip corrupt child records; the parent detail still loads.
    }
  }
  subRequirements.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  if (subRequirements.length === 0) return detail;
  const parentAggregate = summarizeParentAggregate(subRequirements);
  const parentOpen = detail.state.stage !== "done" && detail.state.stage !== "cancelled";
  if (!parentAggregate.ready || !parentOpen) {
    return { ...detail, subRequirements, parentAggregate };
  }
  return {
    ...detail,
    subRequirements,
    parentAggregate,
    validity: {
      ...detail.validity,
      banner: {
        headline: `全部 ${parentAggregate.completedCount} 条有效子需求已完成交付，可一键收口父需求`,
        headlineKey: "core.banner.parentReady",
        headlineParams: {
          count: parentAggregate.completedCount,
          cancelled: parentAggregate.cancelledCount,
        },
        tone: "success",
        primaryAction: {
          id: "complete_parent",
          label: "一键收口父需求",
          labelKey: "core.action.completeParent",
        },
        secondaryActions: [],
      },
    },
  };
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
