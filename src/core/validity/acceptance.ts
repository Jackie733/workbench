import { isManualCriterion } from "./verification.ts";
import type { RequirementState } from "../types/requirement.ts";
import type { ApprovalStatus, CriteriaCoverage, ManualCheckPendingState, AcceptanceGate, UiMessageRef } from "../types/validity.ts";

/**
 * REQ-028: detect the narrow state where automated verification is fully green and
 * the only remaining required blockers are manual checks. A pure-manual requirement
 * is not surfaced until at least one coding run succeeded or code moved past baseline,
 * so a freshly approved design never prompts for manual verification too early.
 */
export function deriveManualCheckPendingState(
  state: RequirementState,
  approval: ApprovalStatus,
  coverage: CriteriaCoverage,
  currentCodeSnapshotHash: string | null = null,
): ManualCheckPendingState | null {
  if (state.stage !== "coding" || !approval.valid) return null;
  if (coverage.requiredTotal === 0 || coverage.requiredPassed >= coverage.requiredTotal) return null;

  const requiredItems = coverage.items.filter((item) => item.criterion.required);
  // REQ-028 F-2: reuse the canonical manual predicate. A required criterion without a
  // command but also without manual `steps` is NOT a manual check; treating it as one
  // made the banner claim actionable pending items while `setManualCheck` returned 400.
  const requiredCommandItems = requiredItems.filter((item) => !isManualCriterion(item.criterion));
  if (!requiredCommandItems.every((item) => item.state === "passed")) return null;

  const pendingItems = requiredItems.filter(
    (item) => isManualCriterion(item.criterion) && item.state !== "passed",
  );
  if (pendingItems.length === 0) return null;

  if (requiredCommandItems.length === 0) {
    const hasSucceededCodingRun = (state.agentRuns ?? []).some(
      (run) => (run.action === "implement" || run.action === "fix") && run.status === "succeeded",
    );
    const movedPastBaseline =
      Boolean(state.baseline?.fingerprint) &&
      Boolean(currentCodeSnapshotHash) &&
      currentCodeSnapshotHash !== state.baseline!.fingerprint;
    if (!hasSucceededCodingRun && !movedPastBaseline) return null;
  }

  return {
    pendingItems,
    pendingIds: pendingItems.map((item) => item.criterion.id),
    staleIds: pendingItems.filter((item) => item.state === "stale").map((item) => item.criterion.id),
  };
}

export function evaluateAcceptanceGate(
  state: RequirementState,
  approval: ApprovalStatus,
  coverage: CriteriaCoverage,
): AcceptanceGate {
  const blockers: string[] = [];
  const blockerRefs: UiMessageRef[] = [];
  if (state.stage === "cancelled") {
    blockers.push("需求已取消");
    blockerRefs.push({ key: "core.gate.cancelled" });
  } else if (state.stage === "done") {
    blockers.push("需求已完成验收");
    blockerRefs.push({ key: "core.gate.done" });
  }

  if (!approval.valid && state.stage !== "done" && state.stage !== "cancelled") {
    blockers.push(approval.reason ?? "尚未获得实施授权");
    blockerRefs.push({ key: approval.reasonKey ?? "core.approval.notApproved" });
  }
  if (coverage.requiredTotal === 0) {
    blockers.push("至少需要定义 1 条必需验收条件，禁止 0/0 直接通过");
    blockerRefs.push({ key: "core.gate.noRequired" });
  } else if (coverage.requiredPassed < coverage.requiredTotal) {
    const missing = coverage.items
      .filter((item) => item.criterion.required && item.state !== "passed")
      .map((item) => item.criterion.id);
    blockers.push(`仍有 ${missing.length} 项必需验收条件未在当前代码快照下通过（${missing.join(", ")}）`);
    blockerRefs.push({ key: "core.gate.missing", params: { count: missing.length, ids: missing.join(", ") } });
  }

  return { ok: blockers.length === 0, blockers, blockerRefs };
}
