import { execFileSync } from "node:child_process";
import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { computeSelectedFilesContentTreeFingerprint, resolveDefaultBaseBranch } from "../git.ts";
import { withCodeRootLock } from "../code_lock.ts";
import { readSandboxes, sandboxKey } from "../sandbox.ts";
import { completionProgress, deriveRequirementCompletion } from "../completion.ts";
import { mutateRequirement, readProject } from "../store.ts";
import type { DeliveryRecord, DeliverySettlement, RequirementDetail } from "../types.ts";
import { validateGitBranchName, validateDeliverySettlement } from "../validate.ts";
import { getRequirement } from "./queries.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

/** Records a completed local squash-merge delivery on a `done` requirement (WB-20). */
export async function recordLocalDelivery(
  root: string,
  id: string,
  input: {
    delivery: DeliveryRecord;
    summary?: string;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "done") {
      throw new WorkbenchError("invalid_transition", `仅已验收完成的需求才能记录交付结果（当前：${state.stage}）`);
    }
    const firstLine = input.delivery.commitMessage.split(/\r?\n/, 1)[0] ?? input.delivery.commitMessage;
    return {
      state: {
        ...state,
        delivery: input.delivery,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "delivered",
            "human",
            input.summary?.trim() ||
              `已一键压缩合入本地主干（${input.delivery.shortHash} · ${input.delivery.files.length} 个文件）：${firstLine.slice(0, 120)}`,
            input.delivery.note,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/** Records verified landing / wrap-up evidence without changing human acceptance. */
export async function recordDeliverySettlement(
  root: string,
  id: string,
  input: {
    settlement: DeliverySettlement;
    expectedRevision?: number;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const settlement = validateDeliverySettlement(input.settlement)!;
  const bundle = await mutateRequirement(root, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    if (state.stage !== "done" || !state.acceptance) {
      throw new WorkbenchError("invalid_transition", "仅已验收的需求可记录交付收尾");
    }
    if (settlement.acceptedAt !== state.acceptance.acceptedAt) {
      throw new WorkbenchError("revision_conflict", "交付证据不属于当前验收记录");
    }
    const previous = state.deliverySettlement;
    const unchanged = previous && Object.keys(settlement).every(
      (key) => previous[key as keyof DeliverySettlement] === settlement[key as keyof DeliverySettlement],
    );
    if (unchanged) return { state };
    const progress = completionProgress(deriveRequirementCompletion({ ...state, deliverySettlement: settlement }));
    return {
      state: {
        ...state,
        deliverySettlement: settlement,
        timeline: appendTimeline(state.timeline, makeEvent(now, "delivered", "system", progress.text, settlement.reason ?? undefined)),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

/** Explicit, offline reconciliation of legacy local deliveries; lack of evidence never means success. */
export async function reconcileRequirementDelivery(
  root: string,
  id: string,
  input: { expectedRevision?: number } = {},
): Promise<RequirementDetail> {
  const base = canonicalRoot(root);
  return withCodeRootLock(base, "write", { kind: "deliver", requirementId: id }, async () => {
    const current = getRequirement(base, id);
    const { state } = current;
    if (input.expectedRevision !== undefined && input.expectedRevision !== state.revision) {
      throw new WorkbenchError("revision_conflict", "需求已更新，请刷新后再核实");
    }
    if (state.stage !== "done" || !state.acceptance) {
      throw new WorkbenchError("invalid_transition", "仅已验收的需求可核实交付");
    }
    if (state.github?.pr || readSandboxes()[sandboxKey(base, id)]) {
      throw new WorkbenchError("invalid_transition", "请使用 PR 状态同步或沙箱交付收尾核实");
    }
    const project = readProject(base);
    const configuredTarget = project.github?.defaultBaseBranch ?? project.gitee?.defaultBaseBranch;
    const target = configuredTarget ?? await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false });
    if (!target) {
      throw new WorkbenchError("acceptance_gate_failed", "无法确认交付目标，请配置目标主分支");
    }
    validateGitBranchName(target);
    let commit: string;
    try {
      const targetRef = `refs/heads/${target}`;
      const targetHead = execFileSync("git", ["-C", base, "rev-parse", "--verify", `${targetRef}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      commit = execFileSync("git", ["-C", base, "rev-parse", "--verify", `${state.delivery?.commitHash ?? targetHead}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      execFileSync("git", ["-C", base, "merge-base", "--is-ancestor", commit, targetHead], { stdio: "ignore" });
      const fingerprint = await computeSelectedFilesContentTreeFingerprint(base, [], commit);
      if (!fingerprint || fingerprint !== state.acceptance.codeSnapshotHash) {
        throw new Error("Content tree differs from acceptance");
      }
      const acceptedPaths = current.acceptanceSnapshot?.git.files.map((file) => file.path) ?? [];
      if (acceptedPaths.length > 0) {
        execFileSync("git", ["-C", base, "--literal-pathspecs", "diff", "--quiet", commit, targetHead, "--", ...acceptedPaths], { stdio: "ignore" });
      } else if (await computeSelectedFilesContentTreeFingerprint(base, [], targetHead) !== state.acceptance.codeSnapshotHash) {
        throw new Error("Target no longer contains the accepted content");
      }
    } catch {
      throw new WorkbenchError("acceptance_gate_failed", "未能确认已验收内容落地到目标主干，保留待核实状态");
    }
    return recordDeliverySettlement(base, id, {
      expectedRevision: state.revision,
      settlement: {
        acceptedAt: state.acceptance.acceptedAt,
        mode: "local",
        targetBranch: target,
        landedCommit: commit,
        landedAt: Date.now(),
        mainSync: "not_required",
        sandboxCleanup: "not_required",
        reason: null,
      },
    });
  });
}
