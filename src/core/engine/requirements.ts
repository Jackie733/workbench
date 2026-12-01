import * as fs from "node:fs";
import { WorkbenchError } from "../errors.ts";
import {
  claimAttachments,
  copyAttachments,
  normalizeAttachments,
  removeAttachment as removeAttachmentFile,
  requirementAttachmentsDir,
} from "../attachments.ts";
import { createRequirementFiles, mutateRequirement, readRequirementBundle } from "../store.ts";
import {
  REQUIREMENT_TIERS,
  SCHEMA_VERSION,
  type AttachmentMeta,
  type CriterionInput,
  type RequirementDetail,
  type RequirementKind,
  type RequirementState,
  type RequirementTier,
  type Track,
} from "../types.ts";
import {
  assertRequirementId,
  deriveTitleFromGoal,
  normalizeCriteria,
  normalizeTitle,
  validateMarkdownContent,
} from "../validate.ts";
import { computeSpecHash } from "../validity.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

export async function setRequirementTier(
  root: string,
  id: string,
  tier: RequirementTier,
  options: { expectedRevision?: number; reason?: string; currentCodeSnapshotHash?: string | null } = {},
): Promise<RequirementDetail> {
  if (!REQUIREMENT_TIERS.includes(tier)) {
    throw new WorkbenchError("invalid_input", `无效的执行档位: ${String(tier)}`);
  }
  const bundle = await mutateRequirement(root, id, options.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `终态需求（${state.stage}）不能切换执行档位`);
    }
    if (state.tier === tier && !state.needsHuman) {
      return { state };
    }
    const label = tier === "sota" ? "SOTA 主程" : "标准主程";
    return {
      state: {
        ...state,
        tier,
        ...(tier === "sota" ? { needsHuman: null } : {}),
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "tier_changed", "human", `切换执行档位为：${label}`, options.reason),
        ),
      },
    };
  });
  return toDetail(bundle, options.currentCodeSnapshotHash ?? null);
}

export async function createRequirement(
  root: string,
  input: {
    goal: string;
    title?: string;
    parentId?: string;
    criteria?: CriterionInput[];
    track?: Track;
    kind?: RequirementKind;
    tier?: RequirementTier;
    uiRelated?: boolean;
    currentCodeSnapshotHash?: string | null;
    /** 暂存区附件 ID，创建时认领到 .workbench/items/<REQ>/attachments/ */
    attachmentIds?: string[];
    /** 已落盘附件来源，创建时复制到新需求目录 */
    attachmentSource?: { dir: string; metas: AttachmentMeta[] };
  },
): Promise<RequirementDetail> {
  const specMarkdown = validateMarkdownContent(input.goal, "spec", false);
  const title = input.title?.trim() ? normalizeTitle(input.title) : deriveTitleFromGoal(specMarkdown);
  const criteria = input.criteria ? normalizeCriteria(input.criteria) : [];
  const track: Track = input.track === "fast_track" ? "fast_track" : "plan_first";
  const kind: RequirementKind = input.kind === "bug" ? "bug" : "feature";
  const tier: RequirementTier = input.tier === "sota" ? "sota" : "standard";
  const specHash = computeSpecHash(specMarkdown, criteria);
  const parentId = input.parentId?.trim() ? assertRequirementId(input.parentId.trim()) : undefined;
  if (parentId) {
    readRequirementBundle(root, parentId);
  }

  const bundle = await createRequirementFiles(root, (id, now) => {
    let attachments: AttachmentMeta[] = [];
    if (input.attachmentIds && input.attachmentIds.length > 0) {
      attachments = claimAttachments(input.attachmentIds, requirementAttachmentsDir(root, id));
    } else if (input.attachmentSource && input.attachmentSource.metas.length > 0) {
      attachments = copyAttachments(
        input.attachmentSource.dir,
        input.attachmentSource.metas,
        requirementAttachmentsDir(root, id),
      );
    }
    const state: RequirementState = {
      schemaVersion: SCHEMA_VERSION,
      id,
      ...(parentId ? { parentId } : {}),
      title,
      originalGoal: specMarkdown,
      stage: "planning",
      track,
      ...(kind === "bug" ? { kind: "bug" as const } : {}),
      tier,
      revision: 1,
      specHash,
      designVersion: 0,
      designHash: "",
      criteria,
      approval: null,
      acceptance: null,
      baseline: null,
      verifications: [],
      lastFeedback: null,
      ...(input.uiRelated === true ? { uiRelated: true } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      timeline: [
        makeEvent(now, "created", "human", `${kind === "bug" ? "登记 Bug" : "创建需求"} ${id}：${title}`),
        ...(attachments.length > 0
          ? [makeEvent(now, "attachment_added", "human", `添加 ${attachments.length} 个附件`)]
          : []),
      ],
      createdAt: now,
      updatedAt: now,
    };
    return { state, specMarkdown, designMarkdown: "" };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/** 为已创建的需求补传附件（已最终验收的需求禁止变更）。 */
export async function addRequirementAttachments(
  root: string,
  id: string,
  attachmentIds: string[],
  options: { expectedRevision?: number; currentCodeSnapshotHash?: string | null } = {},
): Promise<RequirementDetail> {
  if (attachmentIds.length === 0) {
    throw new WorkbenchError("invalid_input", "请先上传附件再添加到需求");
  }
  const bundle = await mutateRequirement(root, id, options.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.acceptance !== null || state.stage === "done") {
      throw new WorkbenchError("invalid_transition", `需求 ${id} 已最终验收，禁止再添加附件`);
    }
    const existing = normalizeAttachments(state.attachments) ?? [];
    const targetDir = requirementAttachmentsDir(root, id);
    const added = claimAttachments(attachmentIds, targetDir, existing);
    if (added.length === 0) return { state };
    return {
      state: {
        ...state,
        attachments: [...existing, ...added],
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "attachment_added",
            "human",
            `添加 ${added.length} 个附件：${added.map((a) => a.name).join("、")}`.slice(0, 500),
          ),
        ),
      },
    };
  });
  return toDetail(bundle, options.currentCodeSnapshotHash ?? null);
}

/** 删除需求附件（已最终验收的需求禁止变更）。 */
export async function removeRequirementAttachment(
  root: string,
  id: string,
  attId: string,
  options: { expectedRevision?: number; currentCodeSnapshotHash?: string | null } = {},
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, options.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.acceptance !== null || state.stage === "done") {
      throw new WorkbenchError("invalid_transition", `需求 ${id} 已最终验收，禁止删除附件`);
    }
    const existing = normalizeAttachments(state.attachments) ?? [];
    const targetDir = requirementAttachmentsDir(root, id);
    if (!fs.existsSync(targetDir)) {
      throw new WorkbenchError("not_found", "附件不存在");
    }
    const remaining = removeAttachmentFile(targetDir, attId, existing);
    const removed = existing.find((m) => m.id === attId);
    return {
      state: {
        ...state,
        attachments: remaining,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "attachment_removed", "human", `删除附件：${removed?.name ?? attId}`),
        ),
      },
    };
  });
  return toDetail(bundle, options.currentCodeSnapshotHash ?? null);
}
