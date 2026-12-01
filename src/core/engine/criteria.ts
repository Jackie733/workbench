import { WorkbenchError } from "../errors.ts";
import { mutateRequirement } from "../store.ts";
import { type Criterion, type CriterionInput, type ManualCriterionCheck, type RequirementDetail } from "../types.ts";
import { normalizeCriteria, normalizeTitle, sanitizeOutput, validateMarkdownContent } from "../validate.ts";
import { computeSpecHash, isManualCriterion } from "../validity.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

function isHumanCriteriaAdjustmentPreservingApproval(prev: Criterion[], next: Criterion[]): boolean {
  if (prev.length === 0 || !next.some((c) => c.required)) return false;
  const prevIds = new Set(prev.map((c) => c.id));
  // Allow relaxing/adjusting existing criteria without resetting approved design; brand-new required criteria still require re-approval.
  return next.every((c) => !c.required || prevIds.has(c.id));
}

/**
 * WB-21 / FLOW §1B: strict append-only check for Bug regression criteria during `coding`.
 * Every prior criterion MUST remain intact (no deletions, no weakening required->optional, no altering commands/steps).
 */
export function isStrictAppendOnlyCriteriaUpdate(prev: Criterion[], next: Criterion[]): boolean {
  const nextById = new Map(next.map((c) => [c.id, c]));
  for (const c of prev) {
    const matched = nextById.get(c.id);
    if (!matched) return false;
    if (matched.required !== c.required) return false;
    if (matched.description !== c.description) return false;
    if ((matched.kind ?? undefined) !== (c.kind ?? undefined)) return false;
    if ((matched.command ?? undefined) !== (c.command ?? undefined)) return false;
    if ((matched.steps ?? undefined) !== (c.steps ?? undefined)) return false;
  }
  return true;
}

/**
 * WB-21 / FLOW §1B: allows `kind: "bug"` in `coding` stage to append regression test criteria
 * without invalidating launch approval; strictly forbids deleting or weakening existing criteria.
 */
export async function appendBugRegressionCriteria(
  root: string,
  id: string,
  input: {
    criteria: CriterionInput[];
    actor?: "agent" | "human";
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  if (!Array.isArray(input.criteria) || input.criteria.length === 0) {
    throw new WorkbenchError("invalid_input", "请提供至少 1 条要追加的回归测试验收条件");
  }
  const actor = input.actor ?? "agent";
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.kind !== "bug") {
      throw new WorkbenchError("invalid_transition", `仅 Bug 类型需求支持编码期只增不删追加回归验收条件`);
    }
    if (state.stage !== "coding") {
      throw new WorkbenchError("invalid_transition", `仅编码阶段允许追加 Bug 回归验收条件（当前：${state.stage}）`);
    }
    const existingIds = new Set(state.criteria.map((c) => c.id));
    let seq = state.criteria.length;
    const incomingWithIds: CriterionInput[] = input.criteria.map((item) => {
      const explicitId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
      if (explicitId && existingIds.has(explicitId)) {
        throw new WorkbenchError(
          "invalid_input",
          `Bug 编码期仅允许只增不删追加新条件，禁止覆盖已有验收条件 ${explicitId}`,
        );
      }
      if (explicitId) {
        existingIds.add(explicitId);
        return { ...item, id: explicitId, systemInjected: false };
      }
      do {
        seq += 1;
      } while (existingIds.has(`AC-${seq}`));
      const autoId = `AC-${seq}`;
      existingIds.add(autoId);
      return { ...item, id: autoId, systemInjected: false };
    });
    const merged = normalizeCriteria([...state.criteria, ...incomingWithIds]);
    if (!isStrictAppendOnlyCriteriaUpdate(state.criteria, merged)) {
      throw new WorkbenchError("invalid_input", "Bug 编码期验收条件仅允许只增不删，禁止删除或削弱已有条件");
    }
    const nextSpecHash = computeSpecHash(current.specMarkdown, merged);
    const nextApproval = state.approval ? { ...state.approval, specHash: nextSpecHash } : null;
    const addedIds = merged.slice(state.criteria.length).map((c) => c.id);
    return {
      state: {
        ...state,
        criteria: merged,
        specHash: nextSpecHash,
        approval: nextApproval,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "spec_updated", actor, `Bug 编码期追加回归测试验收条件：${addedIds.join("、")}`),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function updateSpec(
  root: string,
  id: string,
  input: {
    title?: string;
    specMarkdown?: string;
    criteria?: CriterionInput[];
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）不允许直接修改规范`);
    }
    const nextTitle = input.title !== undefined ? normalizeTitle(input.title) : state.title;
    const nextSpec =
      input.specMarkdown !== undefined
        ? validateMarkdownContent(input.specMarkdown, "spec", false)
        : current.specMarkdown;
    const nextCriteria = input.criteria !== undefined ? normalizeCriteria(input.criteria) : state.criteria;
    const nextSpecHash = computeSpecHash(nextSpec, nextCriteria);
    const specChanged = nextSpecHash !== state.specHash;

    let nextStage = state.stage;
    let nextApproval = state.approval;
    let summary = "更新需求标题";

    if (specChanged) {
      summary = "更新需求规范或验收条件";
      if (nextApproval !== null) {
        if (
          state.stage === "coding" &&
          nextSpec === current.specMarkdown &&
          (isHumanCriteriaAdjustmentPreservingApproval(state.criteria, nextCriteria) ||
            (state.kind === "bug" && isStrictAppendOnlyCriteriaUpdate(state.criteria, nextCriteria)))
        ) {
          nextStage = state.stage;
          nextApproval = { ...nextApproval, specHash: nextSpecHash };
        } else {
          nextApproval = null;
          if (nextStage === "coding") {
            nextStage = "planning";
          }
        }
      }
    }

    const nextManualChecks = pruneManualChecksForCriteria(state.manualChecks, nextCriteria);
    return {
      specMarkdown: input.specMarkdown !== undefined ? nextSpec : undefined,
      state: {
        ...state,
        title: nextTitle,
        criteria: nextCriteria,
        ...(nextManualChecks !== undefined ? { manualChecks: nextManualChecks } : {}),
        specHash: nextSpecHash,
        approval: nextApproval,
        stage: nextStage,
        timeline: appendTimeline(state.timeline, makeEvent(now, "spec_updated", "human", summary)),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export function pruneManualChecksForCriteria(
  manualChecks: ManualCriterionCheck[] | undefined,
  criteria: Criterion[],
): ManualCriterionCheck[] | undefined {
  if (!manualChecks || manualChecks.length === 0) return manualChecks;
  const manualIds = new Set(criteria.filter((c) => isManualCriterion(c)).map((c) => c.id));
  return manualChecks.filter((mc) => manualIds.has(mc.criterionId));
}

export function isNonBreakingCriteriaUpdate(prev: Criterion[], next: Criterion[]): boolean {
  const nextById = new Map(next.map((c) => [c.id, c]));
  for (const c of prev) {
    if (!c.required) continue;
    const matched = nextById.get(c.id);
    if (!matched || !matched.required) return false;
    if (matched.description !== c.description) return false;
    const wasManual = isManualCriterion(c);
    const isNowManual = isManualCriterion(matched);
    if (wasManual !== isNowManual) return false;
    if (wasManual && (matched.steps ?? "") !== (c.steps ?? "")) return false;
    if (c.command && matched.command !== c.command) return false;
  }
  return true;
}

/**
 * Records or clears a human manual criterion checkoff bound to the current `specHash + codeSnapshotHash` (WB-18 / FLOW §1.2).
 */
export async function setManualCriterionCheck(
  root: string,
  id: string,
  input: {
    criterionId: string;
    checked: boolean;
    note?: string;
    expectedRevision?: number;
    currentCodeSnapshotHash: string | null;
  },
): Promise<RequirementDetail> {
  if (!input.currentCodeSnapshotHash || !/^[a-f0-9]{64}$/.test(input.currentCodeSnapshotHash)) {
    throw new WorkbenchError("acceptance_gate_failed", "缺少有效的当前代码快照指纹，无法记录人工核验状态");
  }
  const snapHash = input.currentCodeSnapshotHash;
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "coding") {
      throw new WorkbenchError("invalid_transition", `仅编码阶段允许勾选人工验收条件（当前：${state.stage}）`);
    }
    const crit = state.criteria.find((c) => c.id === input.criterionId);
    if (!crit) {
      throw new WorkbenchError("not_found", `未找到验收条件 ${input.criterionId}`);
    }
    if (input.checked && !isManualCriterion(crit)) {
      throw new WorkbenchError("invalid_input", `验收条件 ${input.criterionId} 为自动化命令验证，请运行命令而非手工勾选`);
    }
    const note = input.note?.trim() ? sanitizeOutput(input.note.trim(), 900).text.trim() : undefined;
    const prev = (state.manualChecks ?? []).filter((mc) => mc.criterionId !== crit.id);
    const nextChecks: ManualCriterionCheck[] = input.checked
      ? [
          ...prev,
          {
            criterionId: crit.id,
            checked: true,
            checkedAt: now,
            specHash: state.specHash,
            codeSnapshotHash: snapHash,
            ...(note ? { note } : {}),
          },
        ]
      : prev;
    return {
      state: {
        ...state,
        manualChecks: nextChecks,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "manual_checked",
            "human",
            input.checked
              ? `人工核验通过验收条件 ${crit.id}（${crit.description.slice(0, 60)}）`
              : `取消人工核验勾选 ${crit.id}`,
            note,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, snapHash);
}
