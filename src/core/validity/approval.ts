import type { RequirementState } from "../types/requirement.ts";
import { computeDecisionsHash } from "./hashes.ts";
import type { ApprovalStatus } from "../types/validity.ts";

/**
 * Checks whether a planning requirement with pending decision cards is eligible for
 * the direct-approve exit ("采纳选择并直接批准进入编码") per WB-18 / FLOW §1.4:
 * - Every pending decision must have a valid preset `selectedOptionId` (no unanswered item)
 * - No item may use a custom freeform `customAnswer` (custom answers require a design revision round)
 * - Hard invariant ③: at least 1 required acceptance criterion must already exist.
 */
export function canDirectApproveWithDecisions(state: RequirementState): {
  allowed: boolean;
  reason: string | null;
  reasonKey?: string;
} {
  const pending = state.pendingDecisions ?? [];
  if (pending.length > 0) {
    for (const item of pending) {
      if (item.customAnswer && item.customAnswer.trim().length > 0) {
        return {
          allowed: false,
          reason: `决策 ${item.id} 包含自定义输入，需先提交决策并修订方案后再批准`,
          reasonKey: "decisions.directBlockedCustom",
        };
      }
      const validPreset =
        Boolean(item.selectedOptionId) &&
        item.options.some((opt) => opt.id === item.selectedOptionId);
      if (!validPreset) {
        return {
          allowed: false,
          reason: `仍有未作答的待拍板决策（${item.id}），请先完成选择`,
          reasonKey: "decisions.directBlockedUnanswered",
        };
      }
    }
  }
  const hasRequiredCriterion = state.criteria.some((c) => c.required);
  if (!hasRequiredCriterion) {
    return {
      allowed: false,
      reason: "尚未定义必需验收条件，请先修订方案补齐验收条件后再批准",
      reasonKey: "decisions.directBlockedNoCriteria",
    };
  }
  return { allowed: true, reason: null };
}

export function evaluateApproval(state: RequirementState): ApprovalStatus {
  const approval = state.approval;
  if (!approval) {
    return state.track === "fast_track"
      ? { valid: false, reason: "尚未授权快速通道", reasonKey: "core.approval.notAuthorizedFast" }
      : { valid: false, reason: "尚未批准技术方案", reasonKey: "core.approval.notApproved" };
  }
  if (approval.specHash !== state.specHash) {
    return {
      valid: false,
      reason: "需求规范或验收条件已修改，需要重新确认",
      reasonKey: "core.approval.specChanged",
    };
  }
  const currentDecisionsHash = computeDecisionsHash(state.humanDecisions);
  if (
    (approval.decisionsHash !== undefined || currentDecisionsHash !== "") &&
    (approval.decisionsHash ?? "") !== currentDecisionsHash
  ) {
    return {
      valid: false,
      reason: "已采纳决策发生变更，需要重新批准",
      reasonKey: "core.approval.decisionsChanged",
    };
  }
  if (state.track === "plan_first") {
    if (approval.track !== "plan_first" || state.designHash === "" || approval.designHash !== state.designHash) {
      return { valid: false, reason: "技术方案已更新，需要重新批准", reasonKey: "core.approval.designUpdated" };
    }
  } else if (approval.track !== "fast_track") {
    return { valid: false, reason: "授权轨道不匹配，请重新授权", reasonKey: "core.approval.trackMismatch" };
  }
  return { valid: true, reason: null };
}
