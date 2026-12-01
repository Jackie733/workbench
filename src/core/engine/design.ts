import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { observeGitChanges } from "../git.ts";
import { resolveCodeRoot } from "../sandbox.ts";
import { mutateRequirement, readRequirementBundle } from "../store.ts";
import {
  MAX_HANDOFF_BYTES,
  type AdoptedDecision,
  type BaselineSnapshot,
  type CriterionInput,
  type DecisionItem,
  type RequirementDetail,
  type RequirementState,
  type TimelineEventKind,
} from "../types.ts";
import {
  clipHeadTailUtf8,
  normalizeCriteria,
  normalizeDecisionItems,
  normalizeReason,
  normalizeTitle,
  sanitizeOutput,
  validateMarkdownContent,
} from "../validate.ts";
import { canDirectApproveWithDecisions, computeDecisionsHash, computeDesignHash, computeSpecHash } from "../validity.ts";
import { isNonBreakingCriteriaUpdate, isStrictAppendOnlyCriteriaUpdate, pruneManualChecksForCriteria } from "./criteria.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

/**
 * Extracts structured acceptance criteria from an inline ```workbench-criteria JSON block inside design.md.
 * Returns null if no valid block is present.
 */
export function extractInlineCriteriaFromDesign(designMarkdown: string): CriterionInput[] | null {
  const match = /```workbench-criteria\s*\r?\n([\s\S]*?)```/m.exec(designMarkdown);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!.trim()) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { criteria?: unknown }).criteria)
        ? (parsed as { criteria: unknown[] }).criteria
        : null;
    if (!rawList || rawList.length === 0) return null;
    const out: CriterionInput[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const description = typeof obj.description === "string" ? obj.description.trim() : "";
      if (!description) continue;
      const kind =
        obj.kind === "manual" || obj.type === "manual" || obj.manual === true
          ? ("manual" as const)
          : obj.kind === "command" || obj.type === "command"
            ? ("command" as const)
            : undefined;
      out.push({
        ...(typeof obj.id === "string" && obj.id.trim() ? { id: obj.id.trim() } : {}),
        description,
        required: obj.required === undefined ? true : Boolean(obj.required),
        ...(kind ? { kind } : {}),
        ...(kind !== "manual" && typeof obj.command === "string" && obj.command.trim() ? { command: obj.command.trim() } : {}),
        ...(typeof obj.steps === "string" && obj.steps.trim() ? { steps: obj.steps.trim() } : {}),
      });
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Extracts optional structured pending decisions from an inline ```workbench-decisions JSON block inside design.md (WB-18).
 * Returns null if no valid block is present.
 */
export function extractInlineDecisionsFromDesign(designMarkdown: string): DecisionItem[] | null {
  const match = /```workbench-decisions\s*\r?\n([\s\S]*?)```/m.exec(designMarkdown);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!.trim()) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { decisions?: unknown }).decisions)
        ? (parsed as { decisions: unknown[] }).decisions
        : null;
    if (!rawList || rawList.length === 0) return null;
    const normalized = normalizeDecisionItems(rawList).map(({ selectedOptionId: _s, customAnswer: _c, decidedAt: _d, ...rest }) => rest);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

export async function updateDesign(
  root: string,
  id: string,
  input: {
    designMarkdown: string;
    expectedRevision?: number;
    actor?: "human" | "agent";
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）不允许直接修改技术方案`);
    }
    const nextDesign = validateMarkdownContent(input.designMarkdown, "design", true);
    const nextDesignHash = computeDesignHash(nextDesign);
    const designChanged = nextDesignHash !== state.designHash;

    let nextDesignVersion = state.designVersion;
    let snapshotDesignVersion: number | undefined;
    if (designChanged && nextDesignHash !== "") {
      nextDesignVersion += 1;
      snapshotDesignVersion = nextDesignVersion;
    }

    let nextApproval = state.approval;
    let nextStage = state.stage;
    if (designChanged && nextApproval !== null && state.track === "plan_first") {
      nextApproval = null;
      nextStage = "planning";
    }

    const actor = input.actor ?? "human";
    return {
      designMarkdown: nextDesign,
      snapshotDesignVersion,
      state: {
        ...state,
        designVersion: nextDesignVersion,
        designHash: nextDesignHash,
        approval: nextApproval,
        stage: nextStage,
        ...(designChanged && nextDesignHash !== "" ? { lastFeedback: null } : {}),
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "design_proposed", actor, designChanged ? `在线更新技术方案 v${nextDesignVersion}` : "保存技术方案"),
        ),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export interface DecisionSelectionInput {
  id: string;
  selectedOptionId?: string | null;
  customAnswer?: string | null;
}

export function applyDecisionSelectionsToItems(
  items: DecisionItem[],
  selections: DecisionSelectionInput[],
  now: number,
): DecisionItem[] {
  const byId = new Map(selections.map((s) => [s.id.trim(), s]));
  return items.map((item) => {
    const sel = byId.get(item.id);
    if (!sel) return item;
    const rawCustom = typeof sel.customAnswer === "string" ? sel.customAnswer.trim() : "";
    const customAnswer = rawCustom ? sanitizeOutput(rawCustom, 1000).text.trim() : null;
    const rawOptId = typeof sel.selectedOptionId === "string" ? sel.selectedOptionId.trim() : "";
    const validOptId =
      !customAnswer && rawOptId && item.options.some((opt) => opt.id === rawOptId)
        ? rawOptId
        : null;
    const next: DecisionItem = {
      id: item.id,
      question: item.question,
      ...(item.context ? { context: item.context } : {}),
      options: item.options,
      ...(validOptId ? { selectedOptionId: validOptId } : {}),
      ...(customAnswer ? { customAnswer } : {}),
      ...(validOptId || customAnswer ? { decidedAt: now } : {}),
    };
    return next;
  });
}

function mergePendingDecisionsWithPrior(
  incoming: DecisionItem[],
  prior: DecisionItem[] | undefined,
): DecisionItem[] {
  if (!prior || prior.length === 0) return incoming;
  const priorById = new Map(prior.map((p) => [p.id, p]));
  return incoming.map((item) => {
    const prev = priorById.get(item.id);
    if (!prev || prev.question !== item.question) return item;
    const preservedCustom = !item.customAnswer && !item.selectedOptionId && prev.customAnswer ? prev.customAnswer : item.customAnswer;
    const preservedOpt =
      !preservedCustom &&
      !item.selectedOptionId &&
      prev.selectedOptionId &&
      item.options.some((opt) => opt.id === prev.selectedOptionId)
        ? prev.selectedOptionId
        : !preservedCustom
          ? item.selectedOptionId
          : undefined;
    return {
      ...item,
      ...(preservedOpt ? { selectedOptionId: preservedOpt } : {}),
      ...(preservedCustom ? { customAnswer: preservedCustom } : {}),
      ...(preservedOpt || preservedCustom ? { decidedAt: item.decidedAt ?? prev.decidedAt ?? null } : {}),
    };
  });
}

function mergeAdoptedDecisions(
  existing: AdoptedDecision[] | undefined,
  incoming: AdoptedDecision[],
): AdoptedDecision[] {
  const result = [...(existing ?? [])];
  const byId = new Map<string, number>();
  result.forEach((d, idx) => byId.set(d.id, idx));
  const usedIds = new Set(result.map((d) => d.id));
  for (const ad of incoming) {
    const existingIdx = byId.get(ad.id);
    if (existingIdx !== undefined) {
      if (result[existingIdx]!.question === ad.question) {
        result[existingIdx] = ad;
        continue;
      }
      let suffix = 2;
      let nextId = `${ad.id}-${suffix}`;
      while (usedIds.has(nextId)) {
        suffix += 1;
        nextId = `${ad.id}-${suffix}`;
      }
      usedIds.add(nextId);
      const renamed: AdoptedDecision = { ...ad, id: nextId };
      byId.set(nextId, result.length);
      result.push(renamed);
    } else {
      usedIds.add(ad.id);
      byId.set(ad.id, result.length);
      result.push(ad);
    }
  }
  return result;
}

export async function propose(
  root: string,
  id: string,
  input: {
    title?: string;
    specMarkdown?: string;
    criteria?: CriterionInput[];
    designMarkdown?: string;
    decisions?: DecisionItem[] | null;
    summary?: string;
    expectedRevision?: number;
    actor?: "agent" | "human";
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）不能提交方案或规范提案`);
    }
    if (
      input.title === undefined &&
      input.specMarkdown === undefined &&
      input.criteria === undefined &&
      input.designMarkdown === undefined &&
      input.decisions === undefined
    ) {
      throw new WorkbenchError("invalid_input", "propose 至少需要更新 title、spec、criteria、design 或 decisions 中的一项");
    }

    const nextTitle = input.title !== undefined ? normalizeTitle(input.title) : state.title;
    const nextSpec =
      input.specMarkdown !== undefined
        ? validateMarkdownContent(input.specMarkdown, "spec", false)
        : current.specMarkdown;
    const nextDesign =
      input.designMarkdown !== undefined
        ? validateMarkdownContent(input.designMarkdown, "design", true)
        : current.designMarkdown;
    const inlineCriteria =
      input.criteria === undefined && input.designMarkdown !== undefined
        ? extractInlineCriteriaFromDesign(nextDesign)
        : null;
    const nextCriteria =
      input.criteria !== undefined
        ? normalizeCriteria(input.criteria)
        : inlineCriteria
          ? normalizeCriteria(inlineCriteria)
          : state.criteria;

    let nextPendingDecisions = state.pendingDecisions;
    if (input.decisions === null) {
      nextPendingDecisions = undefined;
    } else if (input.decisions !== undefined) {
      const normalized = normalizeDecisionItems(input.decisions);
      nextPendingDecisions =
        normalized.length > 0 ? mergePendingDecisionsWithPrior(normalized, state.pendingDecisions) : undefined;
    } else if (input.designMarkdown !== undefined) {
      const inlineDecisions = extractInlineDecisionsFromDesign(nextDesign);
      if (inlineDecisions && inlineDecisions.length > 0) {
        nextPendingDecisions = mergePendingDecisionsWithPrior(inlineDecisions, state.pendingDecisions);
      } else if (computeDesignHash(nextDesign) !== state.designHash) {
        // Revised design resolved all open forks when no workbench-decisions block remains.
        nextPendingDecisions = undefined;
      }
    }

    const nextSpecHash = computeSpecHash(nextSpec, nextCriteria);
    const nextDesignHash = computeDesignHash(nextDesign);
    const specChanged = nextSpecHash !== state.specHash;
    const designChanged = nextDesignHash !== state.designHash;

    let nextDesignVersion = state.designVersion;
    let snapshotDesignVersion: number | undefined;
    if (designChanged && nextDesignHash !== "") {
      nextDesignVersion += 1;
      snapshotDesignVersion = nextDesignVersion;
    }

    let nextApproval = state.approval;
    let nextStage = state.stage;
    const actor = input.actor ?? "agent";

    if (
      state.stage === "coding" &&
      state.kind === "bug" &&
      actor === "agent" &&
      (input.criteria !== undefined || inlineCriteria !== null) &&
      !isStrictAppendOnlyCriteriaUpdate(state.criteria, nextCriteria)
    ) {
      throw new WorkbenchError("invalid_input", "Bug 编码期验收条件仅允许「只增不删」追加回归测试，禁止删除或削弱已有条件");
    }

    if (nextApproval !== null && (specChanged || designChanged)) {
      if (
        state.stage === "coding" &&
        state.kind === "bug" &&
        !designChanged &&
        nextSpec === current.specMarkdown &&
        nextTitle === state.title &&
        isStrictAppendOnlyCriteriaUpdate(state.criteria, nextCriteria)
      ) {
        nextStage = "coding";
        nextApproval = {
          ...nextApproval,
          specHash: nextSpecHash,
        };
      } else if (
        state.track === "fast_track" &&
        state.approval?.track === "fast_track" &&
        actor === "agent" &&
        state.criteria.length === 0 &&
        !designChanged &&
        nextSpec === current.specMarkdown &&
        nextTitle === state.title
      ) {
        nextStage = "coding";
        nextApproval = {
          ...state.approval,
          specHash: nextSpecHash,
        };
      } else if (
        state.stage === "coding" &&
        actor === "agent" &&
        !designChanged &&
        nextSpec === current.specMarkdown &&
        nextTitle === state.title &&
        !(state.track === "plan_first" && nextDesignHash === "") &&
        isNonBreakingCriteriaUpdate(state.criteria, nextCriteria)
      ) {
        nextStage = "coding";
        nextApproval = {
          ...nextApproval,
          specHash: nextSpecHash,
          designVersion: nextDesignVersion,
          designHash: nextDesignHash,
        };
      } else if (state.stage === "coding" && actor === "agent") {
        throw new WorkbenchError(
          "invalid_transition",
          "编码阶段 Agent 无权擅自修改已批准的规范/方案、削弱验收条件或回退至 planning 阶段；请暂停上报并由人类发起 revisePlan",
        );
      } else {
        nextApproval = null;
        nextStage = "planning";
      }
    }

    const kind: TimelineEventKind = designChanged ? "design_proposed" : "spec_updated";
    const eventSummary =
      input.summary?.trim() ||
      (designChanged && nextDesignHash !== ""
        ? `提交技术方案 v${nextDesignVersion}${nextPendingDecisions?.length ? `（含 ${nextPendingDecisions.length} 项待拍板决策）` : ""}`
        : "更新需求规范与验收条件");

    const nextManualChecks = pruneManualChecksForCriteria(state.manualChecks, nextCriteria);
    const nextState: RequirementState = {
      ...state,
      title: nextTitle,
      criteria: nextCriteria,
      ...(nextManualChecks !== undefined ? { manualChecks: nextManualChecks } : {}),
      specHash: nextSpecHash,
      designVersion: nextDesignVersion,
      designHash: nextDesignHash,
      approval: nextApproval,
      stage: nextStage,
      lastFeedback: null,
      timeline: appendTimeline(state.timeline, makeEvent(now, kind, actor, eventSummary)),
    };
    if (nextPendingDecisions && nextPendingDecisions.length > 0) {
      nextState.pendingDecisions = nextPendingDecisions;
    } else {
      delete nextState.pendingDecisions;
    }

    return {
      specMarkdown: input.specMarkdown !== undefined ? nextSpec : undefined,
      designMarkdown: input.designMarkdown !== undefined ? nextDesign : undefined,
      snapshotDesignVersion,
      state: nextState,
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/** Persists asynchronous human selections on inline planning decision cards without leaving `planning` (WB-18). */
export async function saveDecisionSelections(
  root: string,
  id: string,
  input: {
    selections: DecisionSelectionInput[];
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）无法更新方案待拍板决策`);
    }
    const pending = state.pendingDecisions ?? [];
    if (pending.length === 0) {
      throw new WorkbenchError("invalid_input", "当前方案没有待拍板决策项");
    }
    const updated = applyDecisionSelectionsToItems(pending, input.selections ?? [], now);
    return {
      state: {
        ...state,
        pendingDecisions: updated,
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/**
 * Exit 2 of the WB-18 inline decision card ("提交决策并修订方案"):
 * persists human selections + bundles ALL card answers and ALL unresolved `refine` annotations
 * into a single consolidated feedback packet for one `design` revision run.
 */
export async function submitDecisionsAndRevise(
  root: string,
  id: string,
  input: {
    selections?: DecisionSelectionInput[];
    note?: string;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  } = {},
): Promise<{ detail: RequirementDetail; feedback: string; unresolvedAnnotationIds: string[] }> {
  let consolidatedFeedback = "";
  let unresolvedIds: string[] = [];

  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）无法提交决策并修订方案`);
    }
    const updatedPending =
      state.pendingDecisions && state.pendingDecisions.length > 0 && input.selections
        ? applyDecisionSelectionsToItems(state.pendingDecisions, input.selections, now)
        : (state.pendingDecisions ?? []);

    const decisionLines: string[] = [];
    const adoptedFromCard: AdoptedDecision[] = [];
    for (const item of updatedPending) {
      const custom = item.customAnswer?.trim() || "";
      const presetOpt = item.selectedOptionId
        ? item.options.find((opt) => opt.id === item.selectedOptionId)
        : undefined;
      if (custom) {
        decisionLines.push(`- [${item.id}] ${item.question} → 自定义结论：${custom}`);
        adoptedFromCard.push({
          id: item.id,
          question: item.question,
          answer: custom,
          adoptedAt: now,
        });
      } else if (presetOpt) {
        decisionLines.push(`- [${item.id}] ${item.question} → 选用「${presetOpt.label}」(${presetOpt.id})`);
        adoptedFromCard.push({
          id: item.id,
          question: item.question,
          answer: presetOpt.label,
          optionId: presetOpt.id,
          optionLabel: presetOpt.label,
          adoptedAt: now,
        });
      }
    }

    const unresolvedNotes = (state.discussions ?? []).filter(
      (d) => d.actor === "human" && d.mode === "refine" && (!d.kind || d.kind === "annotation") && !d.resolved,
    );
    unresolvedIds = unresolvedNotes.map((d) => d.id);
    const noteText = input.note?.trim() ? normalizeReason(input.note, "补充意见") : "";

    if (decisionLines.length === 0 && unresolvedNotes.length === 0 && !noteText) {
      throw new WorkbenchError("invalid_input", "请至少作答 1 项决策、添加批注或填写修订意见");
    }

    const parts: string[] = ["请结合以下人类决策与批注一次性修订方案并补齐验收条件："];
    if (decisionLines.length > 0) {
      parts.push("", "【已拍板决策】", ...decisionLines);
    }
    if (unresolvedNotes.length > 0) {
      parts.push(
        "",
        `【未解决行内批注（共 ${unresolvedNotes.length} 条）】`,
        ...unresolvedNotes.map((d) => `- ${d.anchor ? `[${d.anchor}] ` : ""}${d.message}`),
      );
    }
    if (noteText) {
      parts.push("", `【补充说明】${noteText}`);
    }
    consolidatedFeedback = sanitizeOutput(parts.join("\n"), 7500).text;

    const nextHumanDecisions = mergeAdoptedDecisions(state.humanDecisions, adoptedFromCard);

    const nextState: RequirementState = {
      ...state,
      stage: "planning",
      approval: null,
      lastFeedback: consolidatedFeedback,
      ...(updatedPending.length > 0 ? { pendingDecisions: updatedPending } : {}),
      ...(nextHumanDecisions.length > 0 ? { humanDecisions: nextHumanDecisions } : {}),
      timeline: appendTimeline(
        state.timeline,
        makeEvent(
          now,
          "decisions_updated",
          "human",
          `提交 ${adoptedFromCard.length} 项决策与 ${unresolvedNotes.length} 条批注，触发方案修订`,
          consolidatedFeedback.slice(0, 500),
        ),
      ),
    };
    return { state: nextState };
  });

  return {
    detail: toDetail(bundle, input.currentCodeSnapshotHash ?? null),
    feedback: consolidatedFeedback,
    unresolvedAnnotationIds: unresolvedIds,
  };
}

export async function approveDesign(
  root: string,
  id: string,
  input: {
    expectedRevision?: number;
    baseline?: BaselineSnapshot | null;
    note?: string;
    decisionSelections?: DecisionSelectionInput[];
    resetSandbox?: boolean;
    currentCodeSnapshotHash?: string | null;
  } = {},
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）无法执行方案批准`);
    }
    if (!current.designMarkdown.trim() || state.designHash === "" || state.designVersion < 1) {
      throw new WorkbenchError("approval_required", "尚未提交可批准的技术方案正文（design.md）");
    }

    const updatedPending =
      state.pendingDecisions && state.pendingDecisions.length > 0 && input.decisionSelections
        ? applyDecisionSelectionsToItems(state.pendingDecisions, input.decisionSelections, now)
        : (state.pendingDecisions ?? []);

    const candidateState: RequirementState = {
      ...state,
      ...(updatedPending.length > 0 ? { pendingDecisions: updatedPending } : {}),
    };
    const directCheck = canDirectApproveWithDecisions(candidateState);
    if (!directCheck.allowed) {
      const code = state.criteria.some((c) => c.required) ? "invalid_input" : "approval_required";
      throw new WorkbenchError(code, directCheck.reason ?? "当前不满足直接批准条件，请先修订方案", {
        ...(directCheck.reasonKey ? { messageKey: directCheck.reasonKey } : {}),
      });
    }

    const adoptedNow: AdoptedDecision[] = updatedPending.map((item) => {
      const opt = item.options.find((o) => o.id === item.selectedOptionId)!;
      return {
        id: item.id,
        question: item.question,
        answer: opt.label,
        optionId: opt.id,
        optionLabel: opt.label,
        adoptedAt: now,
      };
    });
    const nextHumanDecisions = mergeAdoptedDecisions(state.humanDecisions, adoptedNow);
    const decisionsHash = computeDecisionsHash(nextHumanDecisions);

    const note = input.note?.trim() ? normalizeReason(input.note, "批准备注") : undefined;
    const baseline =
      state.revisedFromCoding && input.resetSandbox !== true && state.baseline
        ? state.baseline
        : (input.baseline ?? state.baseline);
    const nextState: RequirementState = {
      ...state,
      track: "plan_first",
      stage: "coding",
      baseline,
      lastFeedback: null,
      needsHuman: null,
      revisedFromCoding: false,
      ...(nextHumanDecisions.length > 0 ? { humanDecisions: nextHumanDecisions } : {}),
      approval: {
        approvedAt: now,
        track: "plan_first",
        specHash: state.specHash,
        designVersion: state.designVersion,
        designHash: state.designHash,
        ...(decisionsHash ? { decisionsHash } : {}),
        baselineHead: baseline?.head ?? null,
        baselineFingerprint: baseline?.fingerprint ?? null,
        ...(note ? { note } : {}),
      },
      timeline: appendTimeline(
        state.timeline,
        makeEvent(
          now,
          "approved",
          "human",
          updatedPending.length > 0
            ? `采纳 ${updatedPending.length} 项决策并批准方案 v${state.designVersion}，进入编码阶段`
            : `批准方案 v${state.designVersion}，进入编码阶段`,
          note,
        ),
      ),
    };
    delete nextState.pendingDecisions;

    return {
      snapshotSpecRevision: state.revision,
      state: nextState,
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/**
 * Human-only domain transition `coding -> planning` (WB-19 / FLOW §1.5):
 * invalidates approval, snapshots current `git diff` into `handoff.md`, leaves sandbox working tree untouched,
 * and marks `revisedFromCoding: true` so re-approval can offer optional sandbox reset.
 */
export async function revisePlan(
  root: string,
  id: string,
  input: {
    reason: string;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const base = canonicalRoot(root);
  const reason = normalizeReason(input.reason, "退回修改方案原因");
  const codeRoot = resolveCodeRoot(base, id);
  const preBundle = readRequirementBundle(base, id);
  const changes = await observeGitChanges(codeRoot, {
    sinceHead: preBundle.state.baseline?.head ?? null,
    maxDiffBytes: 24 * 1024,
  }).catch(() => null);

  const diffSectionLines: string[] = [
    "",
    "## 退回修改方案前的代码改动现场（revisePlan）",
    `- **退回原因**：${reason}`,
  ];
  if (changes?.isGitRepo) {
    diffSectionLines.push(`- **代码目录**：\`${codeRoot}\` · HEAD \`${changes.head || "(unborn)"}\` · 变更文件数 ${changes.files.length}`);
    if (changes.files.length > 0) {
      diffSectionLines.push(`- **变更文件**：${changes.files.slice(0, 20).map((f) => `\`${f.path}\``).join("、")}`);
    }
    if (changes.diff.trim()) {
      diffSectionLines.push("```diff", sanitizeOutput(changes.diff.trim(), 16 * 1024).text, "```");
    } else {
      diffSectionLines.push("- 当前相对基线暂无代码差异。");
    }
  }
  const diffSection = diffSectionLines.join("\n");

  const bundle = await mutateRequirement(base, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "coding") {
      throw new WorkbenchError("invalid_transition", `仅编码阶段允许执行退回修改方案（当前：${state.stage}）`);
    }
    const existingHandoff = current.handoffMarkdown.trim();
    const prefixBase = `# ${state.id} · ${state.title}\n`;
    const budgetForExisting = Math.max(0, MAX_HANDOFF_BYTES - Buffer.byteLength(diffSection, "utf8") - 128);
    let combinedHandoff = existingHandoff ? `${existingHandoff}\n${diffSection}\n` : `${prefixBase}${diffSection}\n`;
    if (Buffer.byteLength(combinedHandoff, "utf8") > MAX_HANDOFF_BYTES) {
      const clippedExisting =
        budgetForExisting > 256
          ? clipHeadTailUtf8(existingHandoff, Math.min(2048, Math.floor(budgetForExisting / 4)), Math.floor(budgetForExisting * 0.7)).text
          : "";
      combinedHandoff = clippedExisting ? `${clippedExisting}\n${diffSection}\n` : `${prefixBase}${diffSection}\n`;
      if (Buffer.byteLength(combinedHandoff, "utf8") > MAX_HANDOFF_BYTES) {
        combinedHandoff = sanitizeOutput(combinedHandoff, MAX_HANDOFF_BYTES - 16).text;
      }
    }
    const mergedHandoff = validateMarkdownContent(combinedHandoff, "handoff", true);
    const convertedFromBug = state.kind === "bug" && state.track !== "plan_first";
    return {
      handoffMarkdown: mergedHandoff,
      state: {
        ...state,
        stage: "planning",
        ...(state.kind === "bug" ? { track: "plan_first" as const } : {}),
        approval: null,
        lastFeedback: reason,
        needsHuman: null,
        revisedFromCoding: true,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "plan_revised",
            "human",
            convertedFromBug
              ? "Bug 转常规方案流程（保留 Bug 标签，轨道切为 plan_first，已将当前 Diff 写入 handoff.md）"
              : "人类退回修改方案（coding → planning，已将当前 Diff 写入 handoff.md）",
            reason,
          ),
        ),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? changes?.fingerprint ?? null);
}
