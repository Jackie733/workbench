import { WorkbenchError } from "../errors.ts";
import { atomicWriteJson, canonicalRoot, resolveSafePath, withProjectWriteLock } from "../fs.ts";
import { inspectRequirementSandboxRegistration } from "../sandbox.ts";
import { listAgentRuns, readRequirementBundle } from "../store.ts";
import { WORKBENCH_DIR, type ManagementReceipt, type RequirementDetail } from "../types.ts";
import { assertRequirementId, isRecord } from "../validate.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";
import { validateRequirementState } from "../validate.ts";

export interface RequirementArchiveInput {
  archived: boolean;
  expectedRevision: number;
  operationId: string;
}

export function validateRequirementArchiveInput(input: unknown): RequirementArchiveInput {
  if (!isRecord(input) || Object.keys(input).some((key) => !["archived", "expectedRevision", "operationId"].includes(key)) ||
    typeof input.archived !== "boolean" || !Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0 ||
    typeof input.operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.operationId)) {
    throw new WorkbenchError("invalid_input", "归档操作需要 archived、非负安全整数 expectedRevision 和 UUID operationId");
  }
  return input as unknown as RequirementArchiveInput;
}

/** Visibility only: preserves delivery, evidence, sandbox registration and numbering. */
export async function setRequirementArchived(
  root: string,
  id: string,
  input: RequirementArchiveInput,
): Promise<{ detail: RequirementDetail; receipt: ManagementReceipt }> {
  validateRequirementArchiveInput(input);
  const base = canonicalRoot(root);
  assertRequirementId(id);
  return withProjectWriteLock(base, () => {
    const bundle = readRequirementBundle(base, id);
    const state = bundle.state;
    const action = input.archived ? "archive" : "restore";
    const prior = state.timeline.find((event) => event.managementReceipt?.operationId === input.operationId)?.managementReceipt;
    if (prior) {
      if (prior.action !== action || prior.expectedRevision !== input.expectedRevision) {
        throw new WorkbenchError("revision_conflict", "管理操作 ID 已用于不同参数");
      }
      return { detail: toDetail(bundle, null), receipt: prior };
    }
    if (state.revision !== input.expectedRevision) {
      throw new WorkbenchError("revision_conflict", "需求修订已改变，请刷新后重试", {
        requirementId: id, expectedRevision: input.expectedRevision, currentRevision: state.revision,
      });
    }
    if (state.revision === Number.MAX_SAFE_INTEGER) {
      throw new WorkbenchError("revision_conflict", "需求修订号已耗尽，不能提交新的管理操作");
    }
    if (input.archived === (state.archivedAt !== undefined)) {
      throw new WorkbenchError("invalid_transition", input.archived ? "需求已经归档" : "需求尚未归档");
    }
    if (input.archived) {
      if (!(state.stage === "cancelled" || (state.stage === "done" && state.acceptance))) {
        throw new WorkbenchError("invalid_transition", "只有已验收或已取消的需求可以归档");
      }
      const runIds = new Set<string>();
      for (const runs of [state.agentRuns ?? [], listAgentRuns(base, id, { strict: true })]) {
        for (const run of runs) if (run.status === "running") runIds.add(run.id);
      }
      if (runIds.size > 0) {
        throw new WorkbenchError("invalid_transition", "需求仍有运行，不能归档", { runIds: [...runIds] });
      }
    }
    const now = Date.now();
    const receipt: ManagementReceipt = {
      operationId: input.operationId, action, expectedRevision: input.expectedRevision,
      appliedRevision: state.revision + 1, appliedAt: now,
    };
    const next = { ...state, revision: receipt.appliedRevision, updatedAt: now };
    if (input.archived) next.archivedAt = now;
    else delete next.archivedAt;
    next.timeline = appendTimeline(state.timeline, {
      ...makeEvent(now, input.archived ? "requirement_archived" : "requirement_restored", "human", input.archived ? "归档需求" : "恢复需求"),
      managementReceipt: receipt,
    });
    validateRequirementState(next, id);
    atomicWriteJson(resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/state.json`), next);
    return { detail: toDetail({ ...bundle, state: next }, null), receipt };
  });
}

export function getRequirementArchivePreview(root: string, id: string) {
  const detail = toDetail(readRequirementBundle(root, id), null);
  return {
    title: detail.state.title,
    revision: detail.state.revision,
    stage: detail.state.stage,
    archivedAt: detail.state.archivedAt ?? null,
    acceptedAt: detail.state.acceptance?.acceptedAt ?? null,
    completion: detail.completion!,
    sandbox: inspectRequirementSandboxRegistration(root, id),
  };
}
