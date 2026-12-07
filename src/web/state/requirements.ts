import { matchesRequirementScope } from "../../core/completion.ts";
import type { AgentAction, Criterion, RequirementDetail, RequirementSummary, ReviewReport } from "../../core/types.ts";
import type { UiLanguage } from "../i18n.ts";
import type { Scope } from "./contracts.ts";
import { progressDetail } from "./display.ts";
import { findActiveRequirementRun, type RequirementRunLike } from "./runs.ts";

export function filterRequirementsByScope(
  items: readonly RequirementSummary[],
  scope: Exclude<Scope, "decisions">,
): RequirementSummary[] {
  return items.filter((item) => matchesRequirementScope(item, scope));
}

export interface UnifiedRequirementListOptions {
  allItems: readonly RequirementSummary[];
  scope: Scope;
  runs: Iterable<RequirementRunLike>;
  projectId: string | null;
}

/**
 * 统一需求队列：待拍板需求置顶，阻塞项优先，执行中需求次之，并保持每条需求只出现一次。
 */
export function orderUnifiedRequirements(options: UnifiedRequirementListOptions): {
  items: RequirementSummary[];
  pendingDecisions: RequirementSummary[];
  pendingIdSet: Set<string>;
} {
  const { allItems, scope, runs, projectId } = options;
  const activeItems = filterRequirementsByScope(allItems, "active");
  const runList = Array.from(runs);
  const pendingDecisions = partitionPendingDecisions(activeItems, runList, projectId).humanPending.sort((a, b) => {
    const aBlock = isBlockingDecisionRequirement(a) ? 0 : 1;
    const bBlock = isBlockingDecisionRequirement(b) ? 0 : 1;
    if (aBlock !== bBlock) return aBlock - bBlock;
    return a.updatedAt - b.updatedAt;
  });
  const pendingIdSet = new Set(pendingDecisions.map((item) => item.id));

  if (scope === "decisions") {
    return { items: pendingDecisions, pendingDecisions, pendingIdSet };
  }

  if (scope === "active") {
    // 预先算出执行中的需求集合，避免在比较器里反复扫描运行列表。
    const runningIdSet = new Set<string>();
    for (const item of activeItems) {
      if (pendingIdSet.has(item.id)) continue;
      if (findActiveRequirementRun(runList, item.id, projectId)) {
        runningIdSet.add(item.id);
      }
    }

    const priority = (item: RequirementSummary): number => {
      if (pendingIdSet.has(item.id)) return isBlockingDecisionRequirement(item) ? 0 : 1;
      if (runningIdSet.has(item.id)) return 2;
      return 3;
    };
    const items = [...activeItems].sort((a, b) => {
      const pa = priority(a);
      const pb = priority(b);
      if (pa !== pb) return pa - pb;
      return b.updatedAt - a.updatedAt || b.id.localeCompare(a.id);
    });
    return { items, pendingDecisions, pendingIdSet };
  }

  return {
    items: filterRequirementsByScope(allItems, scope),
    pendingDecisions,
    pendingIdSet,
  };
}

export function filteredItems(items: RequirementSummary[], query: string, language: UiLanguage = "zh-CN"): RequirementSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (item) =>
      item.id.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.progressText.toLowerCase().includes(q) ||
      progressDetail(item, language).toLowerCase().includes(q),
  );
}

export function partitionPendingDecisions(
  items: RequirementSummary[],
  runs: Iterable<RequirementRunLike>,
  projectId: string | null,
): { humanPending: RequirementSummary[]; agentProcessing: RequirementSummary[] } {
  const runList = Array.from(runs);
  const humanPending: RequirementSummary[] = [];
  const agentProcessing: RequirementSummary[] = [];
  for (const item of items) {
    if (!item.needsDecision) continue;
    if (findActiveRequirementRun(runList, item.id, projectId)) {
      agentProcessing.push(item);
    } else {
      humanPending.push(item);
    }
  }
  return { humanPending, agentProcessing };
}

export function isBlockingDecisionRequirement(item: RequirementSummary): boolean {
  if (item.decisionReasonKey) {
    return (
      item.decisionReasonKey === "core.decision.reviewBlock" ||
      item.decisionReasonKey === "core.decision.needsHuman" ||
      item.decisionReasonKey === "core.decision.bugPaused"
    );
  }
  return false;
}

/**
 * 默认选中条件：项目就绪、当前无选中项、存在默认候选，且未被“刚创建需求”的抑制标志拦截。
 */
export function shouldAutoSelectRequirement(input: {
  projectReady: boolean;
  selectedId: string | null;
  defaultId: string | null;
  suppressDefaultSelection: boolean;
}): boolean {
  return Boolean(
    input.projectReady &&
      input.selectedId === null &&
      input.defaultId &&
      !input.suppressDefaultSelection,
  );
}

export function pickDefaultRequirementId(
  items: RequirementSummary[],
  runs: Iterable<RequirementRunLike>,
  projectId: string | null,
): string | null {
  if (items.length === 0) return null;
  const pending = partitionPendingDecisions(items, runs, projectId).humanPending.sort((a, b) => {
    const aBlock = isBlockingDecisionRequirement(a) ? 0 : 1;
    const bBlock = isBlockingDecisionRequirement(b) ? 0 : 1;
    if (aBlock !== bBlock) return aBlock - bBlock;
    return a.updatedAt - b.updatedAt;
  });
  if (pending.length > 0) return pending[0]!.id;
  const active = items.find((item) => matchesRequirementScope(item, "active"));
  if (active) return active.id;
  return items[0]!.id;
}

/**
 * REQ-028 F-2: UI mirror of core `isManualCriterion` (kept in sync deliberately to
 * avoid bundling `node:crypto` into the browser). Command-less criteria without
 * manual `steps` stay non-manual so the checklist never offers a toggle that the
 * backend rejects with 400.
 */
export function isManualChecklistCriterion(
  criterion: Pick<Criterion, "kind" | "command" | "steps">,
): boolean {
  return criterion.kind === "manual" || (!criterion.command?.trim() && Boolean(criterion.steps?.trim()));
}

export function defaultActionForRequirement(d: RequirementDetail): AgentAction {
  const act = d.validity.banner.primaryAction?.id;
  if (act === "dispatch_fix" || act === "dispatch_fix_review" || act === "escalate_sota") return "fix";
  if (act === "dispatch_review") return "review";
  if (act === "dispatch_implement" || act === "approve_and_implement" || act === "authorize_fast_track") return "implement";
  if (d.validity.acceptanceGate.ok) return "review";
  if (d.state.stage === "coding") return "implement";
  return "design";
}

export function formatReviewFixFeedback(report: ReviewReport, selectedFindingIds?: string[]): string {
  const lines: string[] = [
    `请根据跨模型 Code Review（${report.reviewerHarness}/${report.reviewerModel} · ${report.verdict}）的问题进行修复：`,
    `核心结论：${report.summary}`,
  ];
  const findings = report.findings ?? [];
  const chosen =
    selectedFindingIds && selectedFindingIds.length > 0
      ? findings.filter((f) => selectedFindingIds.includes(f.id))
      : findings;
  if (chosen.length > 0) {
    lines.push("", "待修复审查项：");
    for (const f of chosen) {
      const crit = f.criterionIds?.length ? ` [${f.criterionIds.join(", ")}]` : "";
      const files = f.files?.length ? ` (${f.files.join(", ")})` : "";
      lines.push(`- [${f.severity}] ${f.id} ${f.title}${crit}${files}`);
      if (f.suggestion) lines.push(`  修复建议：${f.suggestion}`);
    }
  } else if (report.markdown.trim()) {
    lines.push("", "审查详情摘要：", report.markdown.trim().slice(0, 1400));
  }
  return lines.join("\n").slice(0, 1950);
}

export function canDirectApproveWithDecisions(state: Pick<RequirementDetail["state"], "pendingDecisions" | "criteria">): {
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
