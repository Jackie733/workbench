import { randomUUID } from "node:crypto";
import { WorkbenchError } from "../errors.ts";
import { mutateRequirement } from "../store.ts";
import { MAX_DISCUSSIONS, type DiscussionEntry, type RequirementDetail } from "../types.ts";
import { isSafeText } from "../validate.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

/** Appends a discussion / inline annotation entry without mutating stage or invalidating approvals. */
export async function addDiscussion(
  root: string,
  id: string,
  input: {
    actor: "human" | "agent";
    mode: "ask" | "refine";
    kind?: DiscussionEntry["kind"];
    message: string;
    anchor?: string;
    harness?: string;
    model?: string;
    resolved?: boolean;
    adopted?: boolean;
    runId?: string;
    durationMs?: number;
    toolCallsCount?: number;
    handoffMode?: DiscussionEntry["handoffMode"];
    at?: number;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<{ detail: RequirementDetail; entry: DiscussionEntry }> {
  const message = input.message.trim();
  if (!isSafeText(message, 32 * 1024)) {
    throw new WorkbenchError("invalid_input", "讨论或批注内容不能为空或超过长度上限");
  }
  if (input.at !== undefined && (!Number.isSafeInteger(input.at) || input.at <= 0)) {
    throw new WorkbenchError("invalid_input", "讨论或批注时间戳必须是正整数");
  }
  const at = input.at ?? Date.now();
  const entry: DiscussionEntry = {
    id: `D-${at}-${randomUUID().slice(0, 6)}`,
    at,
    actor: input.actor,
    mode: input.mode,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.anchor?.trim() ? { anchor: input.anchor.trim().slice(0, 120) } : {}),
    ...(input.harness?.trim() ? { harness: input.harness.trim().slice(0, 64) } : {}),
    ...(input.model?.trim() ? { model: input.model.trim().slice(0, 200) } : {}),
    message,
    ...(input.resolved !== undefined ? { resolved: input.resolved } : {}),
    ...(input.adopted !== undefined ? { adopted: input.adopted } : {}),
    ...(input.runId?.trim() ? { runId: input.runId.trim().slice(0, 80) } : {}),
    ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? { durationMs: Math.round(input.durationMs) }
      : {}),
    ...(typeof input.toolCallsCount === "number" && Number.isFinite(input.toolCallsCount) && input.toolCallsCount >= 0
      ? { toolCallsCount: Math.floor(input.toolCallsCount) }
      : {}),
    ...(input.handoffMode ? { handoffMode: input.handoffMode } : {}),
  };

  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    const prev = state.discussions ?? [];
    const next = [...prev, entry].slice(-MAX_DISCUSSIONS);
    const label = entry.anchor ? `[${entry.anchor}] ` : "";
    const prefix =
      input.kind === "steer"
        ? "运行中引导"
        : input.actor === "human"
          ? (input.mode === "ask" ? "提问探讨" : "添加批注")
          : "Agent 回复";
    return {
      state: {
        ...state,
        discussions: next,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "discussed", input.actor, `${prefix}：${label}${message.slice(0, 80)}`),
        ),
      },
    };
  });

  return { detail: toDetail(bundle, input.currentCodeSnapshotHash ?? null), entry };
}

export async function resolveDiscussions(
  root: string,
  id: string,
  input: { ids?: string[]; resolved?: boolean; adopted?: boolean; currentCodeSnapshotHash?: string | null } = {},
): Promise<RequirementDetail> {
  const targetResolved = input.resolved;
  const targetAdopted = input.adopted;
  const bundle = await mutateRequirement(root, id, undefined, (current) => {
    const { state } = current;
    const idSet = input.ids ? new Set(input.ids) : null;
    const next = (state.discussions ?? []).map((item) => {
      if (idSet !== null && !idSet.has(item.id)) return item;
      return {
        ...item,
        ...(targetResolved !== undefined ? { resolved: targetResolved } : targetAdopted === undefined ? { resolved: true } : {}),
        ...(targetAdopted !== undefined ? { adopted: targetAdopted } : {}),
      };
    });
    return {
      state: {
        ...state,
        discussions: next,
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function deleteDiscussion(
  root: string,
  id: string,
  discId: string,
  currentCodeSnapshotHash?: string | null,
): Promise<RequirementDetail> {
  const cleanId = discId.trim();
  if (!cleanId) {
    throw new WorkbenchError("invalid_input", "批注或讨论 ID 不能为空");
  }
  const bundle = await mutateRequirement(root, id, undefined, (current) => {
    const { state } = current;
    const prev = state.discussions ?? [];
    if (!prev.some((item) => item.id === cleanId)) {
      throw new WorkbenchError("not_found", `未找到批注或讨论记录: ${cleanId}`);
    }
    const next = prev.filter((item) => item.id !== cleanId);
    return {
      state: {
        ...state,
        discussions: next,
      },
    };
  });
  return toDetail(bundle, currentCodeSnapshotHash ?? null);
}
