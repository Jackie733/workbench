import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { withCodeRootLock } from "../code_lock.ts";
import {
  getProjectStatus,
  getRequirement,
  prepareRequirementForConflictSync,
  syncRequirementBaseline,
} from "../engine.ts";
import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import {
  captureWorkingTreeTreeOid,
  fetchRemoteBranch,
  getGitRemoteUrl,
  inspectMergeTreeConflict,
  observeGitSnapshot,
  resolveTargetMainRef,
} from "../git.ts";
import {
  getSandboxForRequirement,
  listProjectSandboxes,
  matchesAcceptedOrCleanSyncSnapshot,
  readSandboxes,
  sandboxKey,
  withSandboxLockSync,
  writeSandboxes,
  type SandboxRecord,
} from "../sandbox.ts";
import { isProjectInitialized } from "../store.ts";
import {
  type CascadeSyncItemResult,
  type MergeOrderEntry,
  type MergeOrderRecommendation,
  type RequirementDetail,
  type SandboxDriftInfo,
  type SandboxDriftStatus,
  type SiblingConflictInfo,
} from "../types.ts";
import { assertRequirementId } from "../validate.ts";
import { hasInProgressMergeOrRebase, isGitAncestor, listDirtyPathsExcludingNodeModules, resolveEffectiveSandboxBaseRef, splitNullStrings, syncRequirementMirrorToSandbox } from "./shared.ts";

/**
 * Reconciles `sandbox.baseHead` and `state.baseline.head` when the agent merges or rebases
 * main commits directly inside an isolated worktree.
 */
export async function reconcileSandboxBaseline(
  wbRoot: string,
  reqId: string,
): Promise<RequirementDetail | null> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) return null;
  const wt = canonicalRoot(sandbox.worktreePath);
  if (hasInProgressMergeOrRebase(wt)) return null;

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
  const targetMain = await resolveTargetMainRef(base, configuredBase);

  let mainHead = targetMain?.oid ?? "";
  let wtHead = "";
  try {
    if (!mainHead) {
      mainHead = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    }
    wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }

  const effectiveBase = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHead);
  if (!effectiveBase) return null;
  if (!isGitAncestor(base, effectiveBase, mainHead) || !isGitAncestor(wt, effectiveBase, wtHead)) {
    return null;
  }

  const detail = getRequirement(base, reqId);
  const sandboxNeedsUpdate =
    sandbox.baseHead !== effectiveBase && (!sandbox.baseHead || isGitAncestor(base, sandbox.baseHead, effectiveBase));
  const canSyncState = detail.state.stage !== "done" && detail.state.stage !== "cancelled";
  const stateBaseHead = detail.state.baseline?.head ?? null;
  const stateNeedsUpdate =
    canSyncState &&
    stateBaseHead !== effectiveBase &&
    (stateBaseHead ? isGitAncestor(base, stateBaseHead, effectiveBase) : sandboxNeedsUpdate);

  if (!sandboxNeedsUpdate && !stateNeedsUpdate) return null;

  if (sandboxNeedsUpdate) {
    withSandboxLockSync(() => {
      const all = readSandboxes();
      const key = sandboxKey(base, reqId);
      if (all[key]) {
        all[key] = { ...all[key]!, baseHead: effectiveBase };
        writeSandboxes(all);
      }
    });
  }

  if (stateNeedsUpdate) {
    const snapAfter = await observeGitSnapshot(wt);
    const updated = await syncRequirementBaseline(base, reqId, {
      baselineHead: effectiveBase,
      baselineFingerprint: snapAfter?.fingerprint ?? "0".repeat(64),
      dirty: snapAfter?.dirty ?? false,
      preserveStage: true,
      summary: `检测到沙箱分支已合并主干提交，基线自动推进至 ${effectiveBase.slice(0, 7)}`,
      currentCodeSnapshotHash: snapAfter?.fingerprint ?? null,
    });
    syncRequirementMirrorToSandbox(base, reqId, wt);
    return updated;
  }

  return detail;
}

export function listWorktreeTouchedFiles(wt: string, sinceRef: string): Set<string> {
  return new Set<string>([
    ...splitNullStrings(
      execFileSync("git", [
        "-C", wt, "diff", "--name-only", "-z", "--no-renames", sinceRef,
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ),
    ...splitNullStrings(
      execFileSync("git", [
        "-C", wt, "ls-files", "--others", "-z", "--exclude-standard",
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ).filter((s) => s !== "node_modules" && !s.startsWith("node_modules/")),
  ]);
}

function readStashTip(wt: string): string {
  try {
    return execFileSync("git", ["-C", wt, "rev-parse", "--verify", "refs/stash"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** Inspects whether an isolated worktree has fallen behind main, has hunk-level conflicts, or overlaps with sibling worktrees. */
export async function inspectSandboxDrift(
  wbRoot: string,
  reqId: string,
  options: { includeSiblings?: boolean; fetchRemote?: boolean } = {},
): Promise<SandboxDriftInfo | null> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) return null;
  const wt = canonicalRoot(sandbox.worktreePath);

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;

  if (options.fetchRemote) {
    const remoteUrl = await getGitRemoteUrl(base);
    if (remoteUrl) {
      const preTarget = await resolveTargetMainRef(base, configuredBase);
      if (preTarget?.baseBranch) {
        await fetchRemoteBranch(base, preTarget.baseBranch);
      }
    }
  }

  const targetMain = await resolveTargetMainRef(base, configuredBase);
  let mainHead = targetMain?.oid ?? "";
  let wtHead = "";
  try {
    if (!mainHead) {
      mainHead = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    }
    wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }

  const effectiveBase = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHead) || wtHead;
  let behindCount = 0;
  let aheadCount = 0;
  try {
    behindCount = Number(
      execFileSync("git", ["-C", base, "rev-list", "--count", `${effectiveBase}..${mainHead}`], {
        encoding: "utf8",
      }).trim(),
    ) || 0;
  } catch {
    behindCount = 0;
  }
  try {
    aheadCount = Number(
      execFileSync("git", ["-C", wt, "rev-list", "--count", `${effectiveBase}..HEAD`], {
        encoding: "utf8",
      }).trim(),
    ) || 0;
  } catch {
    aheadCount = 0;
  }

  const wtFiles = listWorktreeTouchedFiles(wt, effectiveBase);
  const mainFiles = new Set<string>(
    splitNullStrings(
      execFileSync("git", [
        "-C", base, "diff", "--name-only", "-z", "--no-renames", effectiveBase, mainHead,
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ),
  );

  const mainDirty =
    execFileSync("git", ["-C", base, "status", "--porcelain", "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench"], {
      encoding: "utf8",
    }).trim().length > 0;

  const overlapFiles = Array.from(wtFiles).filter((f) => mainFiles.has(f)).sort();
  let driftStatus: SandboxDriftStatus = "up_to_date";
  let conflictFiles: string[] = [];
  let cachedWtTree: string | null = null;

  const getWtTree = async () => {
    if (!cachedWtTree) {
      cachedWtTree = await captureWorkingTreeTreeOid(wt, wtHead);
    }
    return cachedWtTree;
  };

  if (behindCount === 0) {
    driftStatus = "up_to_date";
    conflictFiles = [];
  } else if (overlapFiles.length === 0) {
    driftStatus = "clean_behind";
    conflictFiles = [];
  } else {
    const wtTree = await getWtTree();
    const mt = await inspectMergeTreeConflict(base, {
      baseRef: effectiveBase,
      leftRef: mainHead,
      rightRef: wtTree,
    });
    if (!mt.unavailable) {
      if (mt.clean) {
        driftStatus = "auto_mergeable";
        conflictFiles = [];
      } else {
        driftStatus = "true_conflict";
        conflictFiles = mt.conflictFiles.length > 0 ? mt.conflictFiles : overlapFiles;
      }
    } else {
      driftStatus = "true_conflict";
      conflictFiles = overlapFiles;
    }
  }

  let siblingConflicts: SiblingConflictInfo[] | undefined;
  if (options.includeSiblings !== false) {
    const siblings = listProjectSandboxes(base).filter((sb) => sb.requirementId !== reqId);
    if (siblings.length > 0) {
      const detected: SiblingConflictInfo[] = [];
      for (const sib of siblings) {
        try {
          const sibDetail = getRequirement(base, sib.requirementId);
          if (sibDetail.state.stage === "cancelled") continue;
          if (sibDetail.state.stage === "done" && sibDetail.state.github?.pr?.state === "merged") continue;
          const sibWt = canonicalRoot(sib.worktreePath);
          const sibHead = execFileSync("git", ["-C", sibWt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          const sibBase = resolveEffectiveSandboxBaseRef(base, sibWt, sib, mainHead) || sibHead;
          const sibFiles = listWorktreeTouchedFiles(sibWt, sibBase);
          const sibOverlap = Array.from(wtFiles).filter((f) => sibFiles.has(f)).sort();
          if (sibOverlap.length === 0) continue;

          let commonBase = effectiveBase;
          try {
            const mb = execFileSync("git", ["-C", base, "merge-base", wtHead, sibHead], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            }).trim();
            if (/^[0-9a-f]{7,64}$/i.test(mb)) commonBase = mb;
          } catch {
            // Fallback to effectiveBase.
          }
          const wtTree = await getWtTree();
          const sibTree = await captureWorkingTreeTreeOid(sibWt, sibHead);
          const sibMt = await inspectMergeTreeConflict(base, {
            baseRef: commonBase,
            leftRef: wtTree,
            rightRef: sibTree,
          });
          const sibConflicts = sibMt.unavailable
            ? sibOverlap
            : sibMt.clean
              ? []
              : sibMt.conflictFiles.length > 0
                ? sibMt.conflictFiles
                : sibOverlap;
          detected.push({
            requirementId: sib.requirementId,
            title: sibDetail.state.title,
            branch: sib.branch,
            stage: sibDetail.state.stage,
            conflictFiles: sibConflicts,
            overlapFiles: sibOverlap,
            autoMergeable: !sibMt.unavailable && sibMt.clean,
          });
        } catch {
          // Skip inaccessible sibling sandbox.
        }
      }
      if (detected.length > 0) {
        siblingConflicts = detected;
      }
    }
  }

  return {
    requirementId: reqId,
    branch: sandbox.branch,
    baseBranch: targetMain?.baseBranch ?? configuredBase ?? "main",
    baseHead: effectiveBase,
    mainHead,
    targetRef: targetMain?.refName,
    remoteAheadCount: targetMain?.remoteAheadCount ?? 0,
    behindCount,
    aheadCount,
    mainDirty,
    driftStatus,
    overlapFiles,
    conflictFiles,
    canAutoSync: behindCount > 0 && conflictFiles.length === 0,
    ...(siblingConflicts ? { siblingConflicts } : {}),
  };
}

/**
 * Safely fast-forwards/merges an isolated worktree to the latest main target
 * when there are no hunk-level conflicts (clean_behind or auto_mergeable),
 * preserving uncommitted WIP edits via 2-way read-tree or temporary stash/pop.
 */
export async function syncSandboxBase(
  wbRoot: string,
  reqId: string,
  options: { fetchRemote?: boolean; parentLeaseId?: string } = {},
): Promise<{
  synced: boolean;
  upToDate: boolean;
  reopenedForReverify?: boolean;
  conflictFiles: string[];
  drift: SandboxDriftInfo;
  detail: RequirementDetail;
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }
  const wt = canonicalRoot(sandbox.worktreePath);
  return withCodeRootLock(
    wt,
    "write",
    { kind: "sandbox_sync", requirementId: reqId },
    async () => {
    if (hasInProgressMergeOrRebase(wt)) {
      throw new WorkbenchError("revision_conflict", "沙箱当前存在未完成的 merge/rebase，请先完成或中止后再同步主干");
    }
    const drift = await inspectSandboxDrift(base, reqId, {
      includeSiblings: false,
      fetchRemote: options.fetchRemote !== false,
    });
    if (!drift) {
      throw new WorkbenchError("execution_failed", "无法检查沙箱基线状态");
    }
    if (drift.behindCount === 0) {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      return { synced: true, upToDate: true, conflictFiles: [], drift, detail };
    }
    if (drift.conflictFiles.length > 0 || !drift.canAutoSync) {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      return { synced: false, upToDate: false, conflictFiles: drift.conflictFiles, drift, detail };
    }

    const preDetail = getRequirement(base, reqId);
    const isDone = preDetail.state.stage === "done";
    const preSnap = isDone ? await observeGitSnapshot(wt) : null;
    const preMatchedAcceptance =
      isDone &&
      matchesAcceptedOrCleanSyncSnapshot(
        preSnap?.fingerprint,
        preDetail.state.acceptance?.codeSnapshotHash,
        sandbox,
      ).matched;

    const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const dirtyPaths = listDirtyPathsExcludingNodeModules(wt);
    const wtDirty = dirtyPaths.length > 0;
    const isLinearFastForward = isGitAncestor(wt, wtHead, drift.mainHead);

    if (drift.aheadCount === 0 && drift.overlapFiles.length === 0 && isLinearFastForward) {
      execFileSync("git", ["-C", wt, "read-tree", "-m", "-u", wtHead, drift.mainHead], { stdio: "pipe" });
      execFileSync("git", ["-C", wt, "reset", "--soft", drift.mainHead], { stdio: "pipe" });
    } else {
      let createdStash = false;
      if (wtDirty) {
        const beforeStash = readStashTip(wt);
        execFileSync(
          "git",
          ["-C", wt, "stash", "push", "-u", "-m", `wb-sync-wip-${reqId}`, "--", ...dirtyPaths],
          { stdio: "pipe" },
        );
        const afterStash = readStashTip(wt);
        createdStash = Boolean(afterStash && afterStash !== beforeStash);
      }

      try {
        if (drift.aheadCount === 0 && isLinearFastForward) {
          execFileSync("git", ["-C", wt, "merge", "--ff-only", drift.mainHead], { stdio: "pipe" });
        } else {
          execFileSync("git", ["-C", wt, "merge", "--no-edit", drift.mainHead], { stdio: "pipe" });
        }
      } catch {
        try {
          execFileSync("git", ["-C", wt, "merge", "--abort"], { stdio: "ignore" });
        } catch {
          // Ignore abort cleanup error.
        }
        if (createdStash) {
          try {
            execFileSync("git", ["-C", wt, "stash", "pop"], { stdio: "ignore" });
          } catch {
            // Leave stash intact if pop fails.
          }
        }
        throw new WorkbenchError("revision_conflict", "合并主干时产生 Git 冲突，请派发 Agent 处理冲突");
      }

      if (createdStash) {
        try {
          execFileSync("git", ["-C", wt, "stash", "pop"], { stdio: "pipe" });
        } catch {
          throw new WorkbenchError("revision_conflict", "主干已合并，但恢复工作区暂存改动时发生冲突，请派发 Agent 处理冲突");
        }
      }
    }

    const snapAfter = await observeGitSnapshot(wt);
    const keepDoneCleanSync =
      isDone &&
      preMatchedAcceptance &&
      drift.driftStatus === "clean_behind" &&
      drift.overlapFiles.length === 0 &&
      Boolean(snapAfter?.fingerprint);
    const reopenedForReverify = isDone && !keepDoneCleanSync;

    withSandboxLockSync(() => {
      const all = readSandboxes();
      const key = sandboxKey(base, reqId);
      if (all[key]) {
        all[key] = {
          ...all[key]!,
          baseHead: drift.mainHead,
          ...(keepDoneCleanSync && snapAfter?.fingerprint
            ? {
                lastCleanSyncFingerprint: snapAfter.fingerprint,
                ...(preDetail.state.acceptance?.codeSnapshotHash
                  ? { lastCleanSyncAcceptedHash: preDetail.state.acceptance.codeSnapshotHash }
                  : {}),
              }
            : { lastCleanSyncFingerprint: undefined, lastCleanSyncAcceptedHash: undefined }),
        };
        writeSandboxes(all);
      }
    });

    const overlapSummary =
      drift.overlapFiles.length > 0
        ? `（涉及同文件自动三路合并：${drift.overlapFiles.slice(0, 5).join("、")}）`
        : "（同步前代码已偏离验收快照）";
    const autoMergeHint = drift.driftStatus === "auto_mergeable" ? "（含同文件自动三路合并）" : "";
    const detail = await syncRequirementBaseline(base, reqId, {
      baselineHead: drift.mainHead,
      baselineFingerprint: snapAfter?.fingerprint ?? "0".repeat(64),
      dirty: snapAfter?.dirty ?? false,
      preserveStage: keepDoneCleanSync,
      reopenToCoding: reopenedForReverify,
      eventKind: "sandbox_synced",
      summary: keepDoneCleanSync
        ? `已完成需求在无文件重叠状态下同步主干至 ${drift.mainHead.slice(0, 7)}（落后 ${drift.behindCount} 个提交已合并，可直接交付 PR 或合入主干）`
        : reopenedForReverify
          ? `已完成需求同步主干至 ${drift.mainHead.slice(0, 7)}${overlapSummary}，已退回编码阶段（保留方案批准），请复跑验证并重新验收`
          : `沙箱基线已自动同步至主干 ${drift.mainHead.slice(0, 7)}（落后 ${drift.behindCount} 个提交已合并${autoMergeHint}，请复跑验证）`,
      currentCodeSnapshotHash: snapAfter?.fingerprint ?? null,
    });
    syncRequirementMirrorToSandbox(base, reqId, wt);
    const nextDrift =
      (await inspectSandboxDrift(base, reqId, { includeSiblings: true, fetchRemote: false })) ?? {
        ...drift,
        behindCount: 0,
        baseHead: drift.mainHead,
        driftStatus: "up_to_date" as const,
        overlapFiles: [],
        conflictFiles: [],
        canAutoSync: false,
      };
    return {
      synced: true,
      upToDate: false,
      ...(reopenedForReverify ? { reopenedForReverify: true } : {}),
      conflictFiles: [],
      drift: nextDrift,
      detail,
    };
    },
    { parentLeaseId: options.parentLeaseId },
  );
}

/**
 * Computes an optimal merge order across active sandboxes in a project using pairwise `git merge-tree`
 * so parallel PRs minimize cascading merge conflicts.
 */
export async function recommendSandboxMergeOrder(
  wbRoot: string,
  options: { fetchRemote?: boolean } = {},
): Promise<MergeOrderRecommendation> {
  const base = canonicalRoot(wbRoot);
  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
  if (options.fetchRemote) {
    const remoteUrl = await getGitRemoteUrl(base);
    if (remoteUrl) {
      const pre = await resolveTargetMainRef(base, configuredBase);
      if (pre?.baseBranch) await fetchRemoteBranch(base, pre.baseBranch);
    }
  }
  const targetMain = await resolveTargetMainRef(base, configuredBase);
  const mainHead = targetMain?.oid ?? "";
  const baseBranch = targetMain?.baseBranch ?? configuredBase ?? "main";

  const sandboxes = Object.values(readSandboxes()).filter((sb) => sb.projectRoot === base);
  interface Candidate {
    sb: SandboxRecord;
    detail: RequirementDetail;
    drift: SandboxDriftInfo;
    wtFiles: Set<string>;
    wtTree: string;
    wtHead: string;
  }
  const candidates: Candidate[] = [];
  for (const sb of sandboxes) {
    try {
      const detail = getRequirement(base, sb.requirementId);
      if (detail.state.stage === "cancelled") continue;
      if (detail.completion?.status === "complete") continue;
      if (detail.state.stage === "done" &&
          (detail.state.github?.pr?.state === "merged" || detail.state.deliverySettlement?.landedCommit)) {
        continue;
      }
      const drift = await inspectSandboxDrift(base, sb.requirementId, { includeSiblings: false, fetchRemote: false });
      if (!drift) continue;
      const wt = canonicalRoot(sb.worktreePath);
      const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const wtFiles = listWorktreeTouchedFiles(wt, drift.baseHead);
      const wtTree = await captureWorkingTreeTreeOid(wt, wtHead);
      candidates.push({ sb, detail, drift, wtFiles, wtTree, wtHead });
    } catch {
      // Ignore stale or unreadable sandbox entries.
    }
  }

  const pairConflicts = new Map<string, Set<string>>();
  const pairAutoMerge = new Map<string, Set<string>>();
  for (const c of candidates) {
    pairConflicts.set(c.sb.requirementId, new Set());
    pairAutoMerge.set(c.sb.requirementId, new Set());
  }

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      const overlap = Array.from(a.wtFiles).filter((f) => b.wtFiles.has(f));
      if (overlap.length === 0) continue;
      let commonBase = a.drift.baseHead;
      try {
        const mb = execFileSync("git", ["-C", base, "merge-base", a.wtHead, b.wtHead], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (/^[0-9a-f]{7,64}$/i.test(mb)) commonBase = mb;
      } catch {
        // Use baseHead fallback.
      }
      const mt = await inspectMergeTreeConflict(base, {
        baseRef: commonBase,
        leftRef: a.wtTree,
        rightRef: b.wtTree,
      });
      if (!mt.unavailable && mt.clean) {
        pairAutoMerge.get(a.sb.requirementId)!.add(b.sb.requirementId);
        pairAutoMerge.get(b.sb.requirementId)!.add(a.sb.requirementId);
      } else {
        pairConflicts.get(a.sb.requirementId)!.add(b.sb.requirementId);
        pairConflicts.get(b.sb.requirementId)!.add(a.sb.requirementId);
      }
    }
  }

  const stageRank = (s: string) => (s === "done" ? 0 : s === "coding" ? 1 : 2);

  const entries = candidates.map<MergeOrderEntry>((c) => {
    const conflictsWith = Array.from(pairConflicts.get(c.sb.requirementId) ?? []).sort();
    const autoWith = Array.from(pairAutoMerge.get(c.sb.requirementId) ?? []).sort();
    const reason: MergeOrderEntry["reason"] =
      c.drift.conflictFiles.length > 0
        ? "main_conflict"
        : conflictsWith.length > 0
          ? "sibling_conflict"
          : c.drift.driftStatus === "auto_mergeable" || autoWith.length > 0
            ? "auto_mergeable"
            : "clean_leaf";
    return {
      requirementId: c.sb.requirementId,
      title: c.detail.state.title,
      stage: c.detail.state.stage,
      branch: c.sb.branch,
      aheadCount: c.drift.aheadCount,
      behindCount: c.drift.behindCount,
      driftStatus: c.drift.driftStatus,
      conflictFiles: c.drift.conflictFiles,
      overlapFiles: c.drift.overlapFiles,
      touchedFilesCount: c.wtFiles.size,
      conflictsWithSiblings: conflictsWith,
      autoMergeableSiblings: autoWith,
      pr: c.detail.state.github?.pr ?? null,
      reason,
    };
  });

  entries.sort((a, b) => {
    const aHasMainConflict = a.conflictFiles.length > 0 ? 1 : 0;
    const bHasMainConflict = b.conflictFiles.length > 0 ? 1 : 0;
    if (aHasMainConflict !== bHasMainConflict) return aHasMainConflict - bHasMainConflict;
    const stageDiff = stageRank(a.stage) - stageRank(b.stage);
    if (stageDiff !== 0) return stageDiff;
    if (a.conflictsWithSiblings.length !== b.conflictsWithSiblings.length) {
      return a.conflictsWithSiblings.length - b.conflictsWithSiblings.length;
    }
    if (a.touchedFilesCount !== b.touchedFilesCount) {
      return a.touchedFilesCount - b.touchedFilesCount;
    }
    return a.requirementId.localeCompare(b.requirementId);
  });

  return {
    generatedAt: Date.now(),
    baseBranch,
    mainHead,
    ordered: entries,
  };
}

/**
 * Automatically cascade-syncs remaining non-conflicting sandboxes after one sandbox is merged/applied to main.
 * When `options.cleanOnly` is true (FLOW §4.3 post-merge linkage), only clean zero-edit sibling sandboxes
 * are fast-forwarded automatically; active sandboxes with local commits or dirty edits stay untouched and
 * are reported with `status: "drifted"` (or `"conflict"`) for gentle drift notification.
 */
export async function cascadeSyncProjectSandboxes(
  wbRoot: string,
  mergedReqId?: string,
  options: { cleanOnly?: boolean } = {},
): Promise<CascadeSyncItemResult[]> {
  const base = canonicalRoot(wbRoot);
  const siblings = listProjectSandboxes(base).filter((sb) => sb.requirementId !== mergedReqId);
  const results: CascadeSyncItemResult[] = [];
  for (const sb of siblings) {
    try {
      const detail = getRequirement(base, sb.requirementId);
      if (detail.state.stage === "cancelled") continue;
      if (detail.state.stage === "done" && detail.state.github?.pr?.state === "merged") continue;
      const drift = await inspectSandboxDrift(base, sb.requirementId, { includeSiblings: false, fetchRemote: false });
      if (!drift) continue;
      if (drift.behindCount === 0) {
        results.push({ requirementId: sb.requirementId, status: "up_to_date", behindCount: 0, driftStatus: drift.driftStatus });
        continue;
      }
      if (options.cleanOnly === true) {
        const wt = fs.existsSync(sb.worktreePath) ? canonicalRoot(sb.worktreePath) : "";
        const dirtyCount = wt ? listDirtyPathsExcludingNodeModules(wt).length : 0;
        let isLinearBase = false;
        if (wt) {
          try {
            const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
            isLinearBase = isGitAncestor(wt, wtHead, drift.mainHead);
          } catch {
            isLinearBase = false;
          }
        }
        const hasLocalChanges = drift.aheadCount > 0 || dirtyCount > 0 || !isLinearBase;
        if (hasLocalChanges) {
          results.push({
            requirementId: sb.requirementId,
            status: drift.conflictFiles.length > 0 ? "conflict" : "drifted",
            behindCount: drift.behindCount,
            driftStatus: drift.driftStatus,
            ...(drift.conflictFiles.length > 0 ? { conflictFiles: drift.conflictFiles } : {}),
          });
          continue;
        }
      }
      if (!drift.canAutoSync) {
        results.push({
          requirementId: sb.requirementId,
          status: "conflict",
          behindCount: drift.behindCount,
          driftStatus: drift.driftStatus,
          conflictFiles: drift.conflictFiles,
        });
        continue;
      }
      const synced = await syncSandboxBase(base, sb.requirementId, { fetchRemote: false });
      results.push({
        requirementId: sb.requirementId,
        status: synced.synced ? "synced" : "conflict",
        behindCount: drift.behindCount,
        driftStatus: drift.driftStatus,
        ...(synced.conflictFiles.length > 0 ? { conflictFiles: synced.conflictFiles } : {}),
      });
    } catch (err) {
      results.push({
        requirementId: sb.requirementId,
        status: "error",
        behindCount: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

/** Transitions a requirement (`done`) into `coding` for Agent conflict resolution without losing approval. */
export async function prepareSandboxConflictResolution(
  wbRoot: string,
  reqId: string,
): Promise<RequirementDetail> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  const codeRoot = sandbox ? sandbox.worktreePath : base;
  const snap = await observeGitSnapshot(codeRoot);
  const detail = await prepareRequirementForConflictSync(base, reqId, {
    currentCodeSnapshotHash: snap?.fingerprint ?? null,
  });
  if (sandbox) {
    syncRequirementMirrorToSandbox(base, reqId, sandbox.worktreePath);
  }
  return detail;
}
