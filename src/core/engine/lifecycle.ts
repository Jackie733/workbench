import { createHash } from "node:crypto";
import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import {
  listChildRequirementIds,
  mutateRequirement,
  readRequirementStateOnly,
} from "../store.ts";
import { deriveRequirementCompletion, summarizeParentAggregate } from "../completion.ts";
import {
  type BaselineSnapshot,
  type NeedsHumanState,
  type ParentAggregateStatus,
  type RequirementCompletion,
  type RequirementDetail,
  type RequirementState,
  type TimelineEventKind,
  type Track,
} from "../types.ts";
import { normalizeReason, sanitizeOutput, validateMarkdownContent } from "../validate.ts";
import { computeDecisionsHash, computeSpecHash, evaluateApproval } from "../validity.ts";
import { inspectSandboxUnsavedWork } from "../worktree/inspect.ts";
import { getProjectStatus } from "./project.ts";
import { getRequirement } from "./queries.ts";
import { createRequirement } from "./requirements.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

/** Records or clears explicit `needs_human` escalation state on a requirement (WB-19 / FLOW §3.1). */
export async function setRequirementNeedsHuman(
  root: string,
  id: string,
  needsHuman: NeedsHumanState | null,
  currentCodeSnapshotHash?: string | null,
): Promise<RequirementDetail> {
  const sanitizedNeedsHuman = needsHuman
    ? {
        ...needsHuman,
        reason: sanitizeOutput(needsHuman.reason.trim(), 1000).text.trim() || "需人工接管",
      }
    : null;
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      return { state };
    }
    if (!sanitizedNeedsHuman && !state.needsHuman) {
      return { state };
    }
    return {
      state: {
        ...state,
        needsHuman: sanitizedNeedsHuman,
        timeline: sanitizedNeedsHuman
          ? appendTimeline(
              state.timeline,
              makeEvent(now, "needs_human", "system", `升级为需人工接管：${sanitizeOutput(sanitizedNeedsHuman.reason, 300).text.trim()}`),
            )
          : state.timeline,
      },
    };
  });
  return toDetail(bundle, currentCodeSnapshotHash ?? null);
}

export async function authorizeFastTrack(
  root: string,
  id: string,
  input: {
    expectedRevision?: number;
    baseline?: BaselineSnapshot | null;
    note?: string;
    currentCodeSnapshotHash?: string | null;
  } = {},
): Promise<RequirementDetail> {
  const projectMeta = getProjectStatus(root).project;
  const configuredFastCmd = projectMeta?.verification?.fastCommand?.trim() || null;

  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）不能启用快速通道`);
    }
    const note = input.note?.trim() ? normalizeReason(input.note, "授权说明") : undefined;
    const baseline = input.baseline ?? state.baseline;
    const autoCriteria =
      state.criteria.length === 0 && configuredFastCmd
        ? [
            {
              id: "AC-1",
              description: "项目快速基线验证通过",
              required: true,
              command: configuredFastCmd,
              systemInjected: true,
            },
          ]
        : state.criteria;
    const nextSpecHash = autoCriteria !== state.criteria ? computeSpecHash(current.specMarkdown, autoCriteria) : state.specHash;
    const decisionsHash = computeDecisionsHash(state.humanDecisions);
    const isBug = state.kind === "bug";
    const nextState: RequirementState = {
      ...state,
      track: "fast_track",
      stage: "coding",
      criteria: autoCriteria,
      specHash: nextSpecHash,
      baseline,
      lastFeedback: null,
      needsHuman: null,
      revisedFromCoding: false,
      approval: {
        approvedAt: now,
        track: "fast_track",
        specHash: nextSpecHash,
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
          "fast_tracked",
          "human",
          isBug ? "授权开始修复 Bug，直接进入编码、回归测试与验证" : "启用快速通道，跳过方案审批直接进入编码与验证",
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

export interface SpawnSubRequirementItem {
  title: string;
  goal?: string;
  track?: Track;
}

const SPAWN_SKIP_HEADING_RE = /^(?:总体思路|背景|概述|目标|验收|验证|目录|风险|回滚|overview|background|verification|testing|risks?)$/i;

export function extractSpawnCandidatesFromRequirement(detail: RequirementDetail): SpawnSubRequirementItem[] {
  const md = detail.designMarkdown.trim();
  if (!md) return [];
  const candidates: SpawnSubRequirementItem[] = [];
  const lines = md.split(/\r?\n/);
  let currentTitle: string | null = null;
  let currentBody: string[] = [];
  let inFence = false;
  const flush = () => {
    if (!currentTitle) return;
    const body = currentBody.join("\n").trim();
    const cleanTitle = currentTitle.replace(/^\d+(?:\.\d+)*[.)、\s]+/, "").trim() || currentTitle;
    if (!SPAWN_SKIP_HEADING_RE.test(cleanTitle)) {
      candidates.push({
        title: cleanTitle.slice(0, 100),
        goal: body ? body.slice(0, 2000) : cleanTitle,
      });
    }
    currentTitle = null;
    currentBody = [];
  };
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
    }
    if (!inFence) {
      const m = /^##\s+(.+?)\s*#*$/.exec(line.trim());
      if (m) {
        flush();
        currentTitle = m[1]!.trim();
        continue;
      }
    }
    if (currentTitle) {
      currentBody.push(line);
    }
  }
  flush();
  return candidates.slice(0, 12);
}

export async function spawnSubRequirements(
  root: string,
  parentId: string,
  input: {
    items?: SpawnSubRequirementItem[];
    track?: Track;
    currentCodeSnapshotHash?: string | null;
  } = {},
): Promise<{ parent: RequirementDetail; created: RequirementDetail[] }> {
  const base = canonicalRoot(root);
  const parent = getRequirement(base, parentId, { currentCodeSnapshotHash: input.currentCodeSnapshotHash });
  if (parent.state.stage === "cancelled") {
    throw new WorkbenchError("invalid_transition", "已取消的需求不能派生子需求");
  }
  const rawItems =
    input.items && input.items.length > 0
      ? input.items
      : extractSpawnCandidatesFromRequirement(parent);
  const items = rawItems
    .map((item) => ({
      title: item.title?.trim() ?? "",
      goal: item.goal?.trim() || item.title?.trim() || "",
      track: item.track ?? input.track ?? "plan_first",
    }))
    .filter((item) => item.title.length > 0)
    .slice(0, 12);

  if (items.length === 0) {
    throw new WorkbenchError("invalid_input", "请提供至少一条子需求条目，或先在父需求生成方案章节");
  }

  const created: RequirementDetail[] = [];
  for (const item of items) {
    const goalLines: string[] = [
      `# ${item.title}`,
      "",
      `> 派生自父架构需求 \`${parent.state.id}\`（${parent.state.title}）`,
      `> 父方案参考：\`.workbench/items/${parent.state.id}/design.md\``,
      "",
      item.goal,
    ];
    const child = await createRequirement(base, {
      title: item.title,
      goal: goalLines.join("\n"),
      parentId: parent.state.id,
      track: item.track,
      tier: parent.state.tier,
      currentCodeSnapshotHash: input.currentCodeSnapshotHash ?? null,
    });
    created.push(child);
  }

  await mutateRequirement(base, parent.state.id, undefined, (current, now) => ({
    state: {
      ...current.state,
      timeline: appendTimeline(
        current.state.timeline,
        makeEvent(
          now,
          "sub_requirements_spawned",
          "human",
          `派生 ${created.length} 条子需求：${created.map((c) => c.state.id).join("、")}`,
        ),
      ),
    },
  }));

  const updatedParent = getRequirement(base, parent.state.id, {
    currentCodeSnapshotHash: input.currentCodeSnapshotHash ?? null,
  });
  return { parent: updatedParent, created };
}

export async function requestChanges(
  root: string,
  id: string,
  input: {
    feedback: string;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const feedback = normalizeReason(input.feedback, "修改意见");
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "planning") {
      return {
        state: {
          ...state,
          stage: "planning",
          approval: null,
          lastFeedback: feedback,
          timeline: appendTimeline(
            state.timeline,
            makeEvent(now, "changes_requested", "human", "退回方案，要求修改", feedback),
          ),
        },
      };
    }
    if (state.stage === "coding") {
      return {
        state: {
          ...state,
          stage: "coding",
          lastFeedback: feedback,
          needsHuman: null,
          timeline: appendTimeline(state.timeline, makeEvent(now, "rejected", "human", "验收打回修改", feedback)),
        },
      };
    }
    throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）不支持退回修改`);
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function cancelRequirement(
  root: string,
  id: string,
  input: { reason: string; expectedRevision?: number; currentCodeSnapshotHash?: string | null },
): Promise<RequirementDetail> {
  const reason = normalizeReason(input.reason, "取消原因");
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `终态需求（${state.stage}）不能再次取消`);
    }
    return {
      state: {
        ...state,
        stage: "cancelled",
        cancelReason: reason,
        timeline: appendTimeline(state.timeline, makeEvent(now, "cancelled", "human", "取消需求", reason)),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function reopenRequirement(
  root: string,
  id: string,
  input: {
    reason: string;
    preserveApproval?: boolean;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const reason = normalizeReason(input.reason, "重开原因");
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "done" && state.stage !== "cancelled") {
      throw new WorkbenchError("invalid_transition", `只有已完成或已取消的需求才能重新打开（当前：${state.stage}）`);
    }
    const canKeepApproval = input.preserveApproval === true && evaluateApproval(state).valid;
    return {
      state: {
        ...state,
        stage: canKeepApproval ? "coding" : "planning",
        approval: canKeepApproval ? state.approval : null,
        acceptance: null,
        delivery: null,
        deliverySettlement: null,
        cancelReason: null,
        needsHuman: null,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "reopened",
            "human",
            canKeepApproval
              ? "退回编码阶段（保留既有方案批准，历史验收记录仅作存档）"
              : "重新打开需求（历史批准与验收仅作存档，不自动复用）",
            reason,
          ),
        ),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

interface ParentChildSnapshot {
  id: string;
  title: string;
  stage: RequirementState["stage"];
  completion: RequirementCompletion;
  acceptanceAt: number;
  codeSnapshotHash: string;
  landedCommit: string | null;
}

function loadParentChildren(base: string, parentId: string): {
  children: ParentChildSnapshot[];
  aggregate: ParentAggregateStatus;
} {
  const children: ParentChildSnapshot[] = listChildRequirementIds(base, parentId).map((childId) => {
    const state = readRequirementStateOnly(base, childId);
    return {
      id: state.id,
      title: state.title,
      stage: state.stage,
      completion: deriveRequirementCompletion(state),
      acceptanceAt: state.acceptance?.acceptedAt ?? 0,
      codeSnapshotHash: state.acceptance?.codeSnapshotHash ?? "",
      landedCommit: state.deliverySettlement?.landedCommit ?? null,
    };
  });
  return { children, aggregate: summarizeParentAggregate(children) };
}

function assertParentOpen(state: RequirementState): void {
  if (state.stage === "done") {
    throw new WorkbenchError("invalid_transition", "父需求已完成，无需再次收口", { reason: "already_done" });
  }
  if (state.stage === "cancelled") {
    throw new WorkbenchError("invalid_transition", "已取消的父需求不能收口", { reason: "cancelled" });
  }
}

function assertParentCloseable(state: RequirementState, aggregate: ParentAggregateStatus): void {
  assertParentOpen(state);
  if (aggregate.childCount === 0) {
    throw new WorkbenchError("invalid_transition", "父需求没有子需求，不满足收口条件", { reason: "no_children" });
  }
  if (aggregate.completedCount === 0) {
    throw new WorkbenchError("invalid_transition", "父需求没有任何已完成的子需求，不满足收口条件", {
      reason: "no_completed_child",
    });
  }
  if (!aggregate.ready) {
    const pendingIds = aggregate.pending.map((item) => item.id);
    throw new WorkbenchError(
      "invalid_transition",
      `仍有 ${aggregate.pending.length} 条子需求未交付完成：${pendingIds.join("、")}`,
      { reason: "children_incomplete", pending: aggregate.pending, pendingIds },
    );
  }
}

function assertParentSandboxClean(
  sandbox: { hasUnsavedWork: boolean; aheadCount: number; dirtyFiles: string[] } | null | undefined,
): void {
  if (sandbox && (sandbox.hasUnsavedWork || sandbox.aheadCount > 0)) {
    throw new WorkbenchError("invalid_transition", "父需求沙箱存在未清理的本地改动或未交付提交，请先清理或丢弃沙箱改动", {
      reason: "dirty_sandbox",
      dirtyFiles: sandbox.dirtyFiles,
      aheadCount: sandbox.aheadCount,
    });
  }
}

/**
 * Human-only aggregate close-out: marks a parent requirement done when every effective
 * child has been delivered. This never creates delivery commits, sandboxes, or code snapshots.
 */
export async function completeParentRequirement(
  root: string,
  id: string,
  input: {
    expectedRevision?: number;
    note?: string;
    currentCodeSnapshotHash?: string | null;
    activeRunIds?: string[];
    sandbox?: { hasUnsavedWork: boolean; aheadCount: number; dirtyFiles: string[] } | null;
  } = {},
): Promise<RequirementDetail> {
  const base = canonicalRoot(root);
  const preState = readRequirementStateOnly(base, id);
  assertParentOpen(preState);
  if (input.activeRunIds && input.activeRunIds.length > 0) {
    throw new WorkbenchError("invalid_transition", "父需求仍有运行中的 Agent 任务，请先停止任务再收口", {
      reason: "active_runs",
      runIds: input.activeRunIds,
    });
  }
  assertParentSandboxClean(input.sandbox);
  assertParentCloseable(preState, loadParentChildren(base, id).aggregate);
  const note = input.note?.trim() ? normalizeReason(input.note, "收口备注") : undefined;

  const bundle = await mutateRequirement(base, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    // 锁外采集的沙箱事实可能已过期：在提交临界区重新采集，避免等待项目锁期间新增改动绕过门禁。
    assertParentSandboxClean(inspectSandboxUnsavedWork(base, id));
    const { children, aggregate } = loadParentChildren(base, id);
    assertParentCloseable(state, aggregate);

    const completedChildren = children.filter(
      (child) => child.stage === "done" && child.completion.status === "complete",
    );
    const cancelledChildren = children.filter((child) => child.stage === "cancelled");
    const evidenceHash = createHash("sha256")
      .update(
        completedChildren
          .map(
            (child) =>
              `${child.id}:${child.acceptanceAt}:${child.codeSnapshotHash}:${child.landedCommit ?? ""}`,
          )
          .sort()
          .join("\n"),
      )
      .digest("hex");
    const detailParts = [
      note ? `收口备注：${note}` : "",
      cancelledChildren.length > 0
        ? `已忽略 ${cancelledChildren.length} 条取消子需求：${cancelledChildren.map((child) => child.id).join("、")}`
        : "",
      `参与收口子需求：${completedChildren.map((child) => child.id).sort().join("、")}`,
    ].filter(Boolean);

    return {
      state: {
        ...state,
        stage: "done",
        lastFeedback: null,
        needsHuman: null,
        acceptance: {
          acceptedAt: now,
          specHash: state.specHash,
          // 聚合证据指纹，不是代码验收快照。
          codeSnapshotHash: evidenceHash,
          verificationIds: [],
          ...(note ? { note } : {}),
          aggregate: {
            childIds: completedChildren.map((child) => child.id).sort(),
            cancelledChildIds: cancelledChildren.map((child) => child.id).sort(),
            completedAt: now,
            evidenceHash,
          },
        },
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "parent_completed",
            "human",
            `全部 ${completedChildren.length} 条子需求已完成，父需求聚合收口`,
            detailParts.join("\n"),
          ),
        ),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function saveHandoffMarkdown(
  root: string,
  id: string,
  markdown: string,
  currentCodeSnapshotHash?: string | null,
): Promise<RequirementDetail> {
  const valid = validateMarkdownContent(markdown, "handoff", true);
  const bundle = await mutateRequirement(root, id, undefined, (current) => ({
    handoffMarkdown: valid,
    state: current.state,
  }));
  return toDetail(bundle, currentCodeSnapshotHash ?? null);
}

/** Updates requirement baseline HEAD/fingerprint after syncing an isolated sandbox branch to main. */
export async function syncRequirementBaseline(
  root: string,
  id: string,
  input: {
    baselineHead: string;
    baselineFingerprint: string;
    dirty: boolean;
    preserveStage?: boolean;
    reopenToCoding?: boolean;
    eventKind?: TimelineEventKind;
    summary?: string;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    const reopenDone = state.stage === "done" && input.reopenToCoding === true;
    if (state.stage === "cancelled" || (state.stage === "done" && !input.preserveStage && !reopenDone)) {
      throw new WorkbenchError("invalid_transition", `终态需求（${state.stage}）不能刷新基线`);
    }
    const nextStage = reopenDone ? (evaluateApproval(state).valid ? "coding" : "planning") : state.stage;
    return {
      state: {
        ...state,
        stage: nextStage,
        ...(reopenDone ? { acceptance: null, delivery: null, deliverySettlement: null } : {}),
        baseline: {
          head: input.baselineHead,
          fingerprint: input.baselineFingerprint,
          dirty: input.dirty,
          capturedAt: now,
        },
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            input.eventKind ?? "sandbox_synced",
            "system",
            input.summary ?? `已同步主干基线至 ${input.baselineHead.slice(0, 7)}（需在新基线上复跑验证）`,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? input.baselineFingerprint);
}

/**
 * Transitions an approved requirement from `done` to `coding`
 * specifically for sandbox conflict resolution without invalidating `approval` or polluting `lastFeedback`.
 */
export async function prepareRequirementForConflictSync(
  root: string,
  id: string,
  input: { summary?: string; currentCodeSnapshotHash?: string | null } = {},
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    if (state.stage === "coding") {
      return { state };
    }
    if (state.stage !== "done") {
      throw new WorkbenchError(
        "invalid_transition",
        `当前阶段（${state.stage}）不能直接进入主干同步消解冲突，请先批准方案`,
      );
    }
    if (!evaluateApproval(state).valid) {
      throw new WorkbenchError("approval_required", `${id} 尚未获得有效方案批准，请先批准方案`);
    }
    return {
      state: {
        ...state,
        stage: "coding",
        acceptance: null,
        delivery: null,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "sandbox_synced",
            "system",
            input.summary ?? "因主干代码存在合并冲突，已轻量退回编码阶段消解冲突（保留既有方案批准）",
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}
