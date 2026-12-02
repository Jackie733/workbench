import type { DeliverySettlement, RequirementCompletion, RequirementScope, RequirementState, Stage } from "./types.ts";

export function pendingDeliverySettlement(acceptedAt: number): DeliverySettlement {
  return {
    acceptedAt,
    mode: null,
    targetBranch: null,
    landedCommit: null,
    landedAt: null,
    mainSync: "not_required",
    sandboxCleanup: "not_required",
    reason: null,
  };
}

/** Reads recorded evidence only; list and detail reads never perform remote Git operations. */
export function deriveRequirementCompletion(state: RequirementState): RequirementCompletion {
  if (state.stage !== "done") return { status: "not_accepted", reason: null };
  if (!state.acceptance) return { status: "unknown", reason: "缺少验收记录" };
  const settlement = state.deliverySettlement;
  if (settlement && settlement.acceptedAt === state.acceptance.acceptedAt) {
    if (!settlement.landedCommit || settlement.landedAt === null) {
      return { status: "pending_delivery", reason: settlement.reason };
    }
    return {
      status: settlement.mainSync === "pending" || settlement.sandboxCleanup === "pending" ? "pending_wrapup" : "complete",
      reason: settlement.reason,
    };
  }
  if (state.github?.pr?.state === "merged") {
    const pr = state.github.pr;
    const mergedForThisAcceptance =
      (pr.mergedAt !== null && pr.mergedAt !== undefined && pr.mergedAt >= state.acceptance.acceptedAt) ||
      (state.delivery?.prNumber === pr.number && state.delivery.deliveredAt >= state.acceptance.acceptedAt);
    if (mergedForThisAcceptance) return { status: "pending_wrapup", reason: "合并记录尚未核实同步与清理结果" };
    return { status: "pending_delivery", reason: "旧 PR 合并早于本次验收，需重新交付或显式核实" };
  }
  if (state.github?.pr) return { status: "pending_delivery", reason: null };
  return { status: "unknown", reason: "历史记录缺少目标主干交付证据" };
}

export function completionProgress(completion: RequirementCompletion): { text: string; key: string } {
  switch (completion.status) {
    case "pending_delivery": return { text: "已验收 · 待交付", key: "progress.pendingDelivery" };
    case "pending_wrapup": return { text: "已交付 · 待收尾", key: "progress.pendingWrapup" };
    case "complete": return { text: "已完成", key: "progress.done" };
    default: return { text: "已验收 · 待核实", key: "progress.completionUnknown" };
  }
}

export function matchesRequirementScope(
  item: { stage: Stage; completion?: RequirementCompletion; archivedAt?: number },
  scope: RequirementScope,
): boolean {
  if (item.archivedAt !== undefined) {
    return scope === "all" || scope === "done" || scope === "archived" ||
      (scope === "cancelled" && item.stage === "cancelled");
  }
  switch (scope) {
    case "all": return true;
    case "active": return item.stage !== "cancelled" && !(item.stage === "done" && item.completion?.status === "complete");
    case "done": return item.stage === "done" && item.completion?.status === "complete";
    case "cancelled": return item.stage === "cancelled";
    case "archived": return false;
  }
}
