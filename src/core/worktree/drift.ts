import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withCodeRootLock } from "../code_lock.ts";
import { deriveRequirementCompletion } from "../completion.ts";
import {
  getProjectStatus,
  getRequirement,
  getRequirementState,
  prepareRequirementForConflictSync,
  syncRequirementBaseline,
} from "../engine.ts";
import { WorkbenchError } from "../errors.ts";
import { canonicalRoot, withNamedAdvisoryLock } from "../fs.ts";
import {
  captureWorkingTreeTreeOid,
  fetchRemoteBranch,
  getGitRemoteUrl,
  inspectMergeTreeConflict,
  observeGitSnapshot,
  resolveTargetMainRef,
  type MergeTreeConflictResult,
} from "../git.ts";
import { execGit, resolveGitCommitEnv } from "../git/commands.ts";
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
  type RequirementState,
  type SandboxDriftInfo,
  type SandboxDriftStatus,
  type SiblingConflictInfo,
} from "../types.ts";
import { assertRequirementId } from "../validate.ts";
import {
  hasInProgressMergeOrRebaseAsync,
  isGitAncestorAsync,
  listDirtyPathsExcludingNodeModulesAsync,
  resolveEffectiveSandboxBaseRef,
  resolveEffectiveSandboxBaseRefAsync,
  splitNullStrings,
  syncRequirementMirrorToSandbox,
} from "./shared.ts";

const MERGE_TREE_CACHE_MAX = 256;
const mergeTreeResultCache = new Map<string, MergeTreeConflictResult>();

async function inspectMergeTreeConflictCached(
  base: string,
  params: { baseRef: string; leftRef: string; rightRef: string },
): Promise<MergeTreeConflictResult> {
  const key = `${base}\0${params.baseRef}\0${params.leftRef}\0${params.rightRef}`;
  const cached = mergeTreeResultCache.get(key);
  if (cached) return cached;
  const res = await inspectMergeTreeConflict(base, params);
  if (!res.unavailable) {
    mergeTreeResultCache.delete(key);
    mergeTreeResultCache.set(key, res);
    if (mergeTreeResultCache.size > MERGE_TREE_CACHE_MAX) {
      const oldest = mergeTreeResultCache.keys().next().value;
      if (oldest !== undefined) mergeTreeResultCache.delete(oldest);
    }
  }
  return res;
}

async function revParseHeadAsync(dir: string): Promise<string | null> {
  const res = await execGit(dir, ["rev-parse", "HEAD"]);
  if (res.code !== 0) return null;
  const oid = res.stdout.toString("utf8").trim();
  return oid || null;
}

async function listWorktreeTouchedFilesAsync(wt: string, sinceRef: string): Promise<Set<string>> {
  const [diffRes, lsRes] = await Promise.all([
    execGit(wt, [
      "diff", "--name-only", "-z", "--no-renames", sinceRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
    execGit(wt, [
      "ls-files", "--others", "-z", "--exclude-standard",
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  ]);
  const out = new Set<string>();
  if (diffRes.code === 0) {
    for (const s of splitNullStrings(diffRes.stdout)) out.add(s);
  }
  if (lsRes.code === 0) {
    for (const s of splitNullStrings(lsRes.stdout)) {
      if (s !== "node_modules" && !s.startsWith("node_modules/")) out.add(s);
    }
  }
  return out;
}

async function countBehindAndAheadAsync(
  base: string,
  wt: string,
  effectiveBase: string,
  mainHead: string,
  wtHead: string,
): Promise<{ behindCount: number; aheadCount: number }> {
  const [behindRes, aheadRes] = await Promise.all([
    effectiveBase === mainHead
      ? Promise.resolve({ code: 0, stdout: Buffer.from("0"), stderr: Buffer.alloc(0) })
      : execGit(base, ["rev-list", "--count", `${effectiveBase}..${mainHead}`]),
    effectiveBase === wtHead
      ? Promise.resolve({ code: 0, stdout: Buffer.from("0"), stderr: Buffer.alloc(0) })
      : execGit(wt, ["rev-list", "--count", `${effectiveBase}..HEAD`]),
  ]);
  return {
    behindCount: behindRes.code === 0 ? Number(behindRes.stdout.toString("utf8").trim()) || 0 : 0,
    aheadCount: aheadRes.code === 0 ? Number(aheadRes.stdout.toString("utf8").trim()) || 0 : 0,
  };
}

async function isMainDirtyAsync(base: string): Promise<boolean> {
  const res = await execGit(base, [
    "status", "--porcelain", "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
  ]);
  return res.code === 0 && res.stdout.toString("utf8").trim().length > 0;
}

async function diffMainFilesAsync(base: string, effectiveBase: string, mainHead: string): Promise<Set<string>> {
  if (effectiveBase === mainHead) return new Set();
  const res = await execGit(base, [
    "diff", "--name-only", "-z", "--no-renames", effectiveBase, mainHead,
    "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
  ]);
  return res.code === 0 ? new Set(splitNullStrings(res.stdout)) : new Set();
}

async function resolveMergeBaseAsync(base: string, leftHead: string, rightHead: string, fallback: string): Promise<string> {
  const res = await execGit(base, ["merge-base", leftHead, rightHead]);
  if (res.code === 0) {
    const mb = res.stdout.toString("utf8").trim();
    if (/^[0-9a-f]{7,64}$/i.test(mb)) return mb;
  }
  return fallback;
}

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
  if (await hasInProgressMergeOrRebaseAsync(wt)) return null;

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
  const [targetMain, wtHead] = await Promise.all([
    resolveTargetMainRef(base, configuredBase),
    revParseHeadAsync(wt),
  ]);
  if (!wtHead) return null;

  const mainHead = targetMain?.oid || (await revParseHeadAsync(base)) || "";
  if (!mainHead) return null;

  const effectiveBase = await resolveEffectiveSandboxBaseRefAsync(base, wt, sandbox, mainHead);
  if (!effectiveBase) return null;
  const [ancMain, ancWt] = await Promise.all([
    isGitAncestorAsync(base, effectiveBase, mainHead),
    isGitAncestorAsync(wt, effectiveBase, wtHead),
  ]);
  if (!ancMain || !ancWt) return null;

  const state = getRequirementState(base, reqId);
  const sandboxNeedsUpdate =
    sandbox.baseHead !== effectiveBase &&
    (!sandbox.baseHead || (await isGitAncestorAsync(base, sandbox.baseHead, effectiveBase)));
  const canSyncState = state.stage !== "done" && state.stage !== "cancelled";
  const stateBaseHead = state.baseline?.head ?? null;
  const stateNeedsUpdate =
    canSyncState &&
    stateBaseHead !== effectiveBase &&
    (stateBaseHead ? await isGitAncestorAsync(base, stateBaseHead, effectiveBase) : sandboxNeedsUpdate);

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

  return getRequirement(base, reqId);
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

function resolveRepoStashLockPath(base: string): string {
  const hash = crypto.createHash("sha256").update(base).digest("hex").slice(0, 16);
  const custom = process.env.WORKBENCH_HUB_DIR?.trim();
  const hubDir = custom ? path.resolve(custom) : path.join(os.homedir(), ".workbench-hub");
  return path.join(hubDir, "locks", `git-stash-${hash}.lock`);
}

async function readStashTipAsync(wt: string): Promise<string> {
  const res = await execGit(wt, ["rev-parse", "--verify", "refs/stash"]);
  return res.code === 0 ? res.stdout.toString("utf8").trim() : "";
}

/**
 * Serializes `refs/stash` mutations per repository because Git shares `refs/stash`
 * across all worktrees of the same repo, and returns the exact created stash commit OID.
 */
async function pushWorktreeStash(
  base: string,
  wt: string,
  reqId: string,
  dirtyPaths: string[],
  commitEnv: NodeJS.ProcessEnv,
): Promise<string | null> {
  return withNamedAdvisoryLock(resolveRepoStashLockPath(base), async () => {
    const beforeStash = await readStashTipAsync(wt);
    const pushRes = await execGit(
      wt,
      ["stash", "push", "-u", "-m", `wb-sync-wip-${reqId}`, "--", ...dirtyPaths],
      30_000,
      undefined,
      commitEnv,
    );
    if (pushRes.code !== 0) {
      const msg = pushRes.stderr.toString("utf8").trim() || pushRes.stdout.toString("utf8").trim() || "git stash push failed";
      throw new WorkbenchError("execution_failed", `暂存工作区改动失败: ${msg}`);
    }
    const afterStash = await readStashTipAsync(wt);
    return afterStash && afterStash !== beforeStash ? afterStash : null;
  });
}

async function dropWorktreeStashByOid(base: string, wt: string, stashOid: string): Promise<void> {
  await withNamedAdvisoryLock(resolveRepoStashLockPath(base), async () => {
    const listRes = await execGit(wt, ["stash", "list", "--format=%H"]);
    if (listRes.code !== 0) return;
    const lines = listRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const idx = lines.indexOf(stashOid);
    if (idx >= 0) {
      await execGit(wt, ["stash", "drop", `stash@{${idx}}`]);
    }
  });
}

/** Restores a specific stash commit OID into `wt` and drops only that matching stash entry on success. */
async function restoreWorktreeStash(base: string, wt: string, stashOid: string): Promise<boolean> {
  const applyRes = await execGit(wt, ["stash", "apply", stashOid], 30_000);
  if (applyRes.code !== 0) return false;
  try {
    await dropWorktreeStashByOid(base, wt, stashOid);
  } catch {
    // Best-effort cleanup of the applied stash entry.
  }
  return true;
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

  const [targetMain, wtHead, mainDirty] = await Promise.all([
    resolveTargetMainRef(base, configuredBase),
    revParseHeadAsync(wt),
    isMainDirtyAsync(base),
  ]);
  if (!wtHead) return null;
  const mainHead = targetMain?.oid || (await revParseHeadAsync(base)) || "";
  if (!mainHead) return null;

  const effectiveBase = (await resolveEffectiveSandboxBaseRefAsync(base, wt, sandbox, mainHead)) || wtHead;
  const [{ behindCount, aheadCount }, wtFiles, mainFiles] = await Promise.all([
    countBehindAndAheadAsync(base, wt, effectiveBase, mainHead, wtHead),
    listWorktreeTouchedFilesAsync(wt, effectiveBase),
    diffMainFilesAsync(base, effectiveBase, mainHead),
  ]);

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
    const mt = await inspectMergeTreeConflictCached(base, {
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
  if (options.includeSiblings !== false && wtFiles.size > 0) {
    const siblings = listProjectSandboxes(base).filter((sb) => sb.requirementId !== reqId);
    if (siblings.length > 0) {
      const detected = (
        await Promise.all(
          siblings.map(async (sib): Promise<SiblingConflictInfo | null> => {
            try {
              const sibState = getRequirementState(base, sib.requirementId);
              if (sibState.stage === "cancelled") return null;
              if (sibState.stage === "done" && sibState.github?.pr?.state === "merged") return null;
              const sibWt = canonicalRoot(sib.worktreePath);
              const sibHead = await revParseHeadAsync(sibWt);
              if (!sibHead) return null;
              const sibBase = (await resolveEffectiveSandboxBaseRefAsync(base, sibWt, sib, mainHead)) || sibHead;
              const sibFiles = await listWorktreeTouchedFilesAsync(sibWt, sibBase);
              const sibOverlap = Array.from(wtFiles).filter((f) => sibFiles.has(f)).sort();
              if (sibOverlap.length === 0) return null;

              const [commonBase, wtTree, sibTree] = await Promise.all([
                resolveMergeBaseAsync(base, wtHead, sibHead, effectiveBase),
                getWtTree(),
                captureWorkingTreeTreeOid(sibWt, sibHead),
              ]);
              const sibMt = await inspectMergeTreeConflictCached(base, {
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
              return {
                requirementId: sib.requirementId,
                title: sibState.title,
                branch: sib.branch,
                stage: sibState.stage,
                conflictFiles: sibConflicts,
                overlapFiles: sibOverlap,
                autoMergeable: !sibMt.unavailable && sibMt.clean,
              };
            } catch {
              return null;
            }
          }),
        )
      ).filter((item): item is SiblingConflictInfo => item !== null);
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
    if (await hasInProgressMergeOrRebaseAsync(wt)) {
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

    const [wtHead, dirtyPaths] = await Promise.all([
      revParseHeadAsync(wt),
      listDirtyPathsExcludingNodeModulesAsync(wt),
    ]);
    if (!wtHead) {
      throw new WorkbenchError("execution_failed", "无法解析沙箱分支当前 HEAD");
    }
    const wtDirty = dirtyPaths.length > 0;
    const isLinearFastForward = await isGitAncestorAsync(wt, wtHead, drift.mainHead);
    const commitEnv = resolveGitCommitEnv(wt);

    if (drift.aheadCount === 0 && drift.overlapFiles.length === 0 && isLinearFastForward) {
      const readTreeRes = await execGit(wt, ["read-tree", "-m", "-u", wtHead, drift.mainHead], 30_000);
      if (readTreeRes.code !== 0) {
        const msg = readTreeRes.stderr.toString("utf8").trim() || readTreeRes.stdout.toString("utf8").trim();
        throw new WorkbenchError("execution_failed", `快进同步沙箱工作树失败: ${msg || "git read-tree failed"}`);
      }
      const resetRes = await execGit(wt, ["reset", "--soft", drift.mainHead], 30_000);
      if (resetRes.code !== 0) {
        const msg = resetRes.stderr.toString("utf8").trim() || resetRes.stdout.toString("utf8").trim();
        throw new WorkbenchError("execution_failed", `快进更新沙箱基线失败: ${msg || "git reset failed"}`);
      }
    } else {
      const stashOid = wtDirty ? await pushWorktreeStash(base, wt, reqId, dirtyPaths, commitEnv) : null;

      const mergeArgs =
        drift.aheadCount === 0 && isLinearFastForward
          ? ["merge", "--ff-only", drift.mainHead]
          : ["merge", "--no-edit", drift.mainHead];
      const mergeRes = await execGit(wt, mergeArgs, 60_000, undefined, commitEnv);
      if (mergeRes.code !== 0) {
        try {
          await execGit(wt, ["merge", "--abort"], 15_000);
        } catch {
          // Ignore abort cleanup error.
        }
        if (stashOid) {
          try {
            await restoreWorktreeStash(base, wt, stashOid);
          } catch {
            // Leave stash intact if restore fails.
          }
        }
        throw new WorkbenchError("revision_conflict", "合并主干时产生 Git 冲突，请派发 Agent 处理冲突");
      }

      if (stashOid) {
        const restored = await restoreWorktreeStash(base, wt, stashOid);
        if (!restored) {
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

export interface ProjectSandboxBatchItem extends SandboxRecord {
  stage: RequirementState["stage"] | null;
  title: string;
  canApply: boolean;
  github: RequirementState["github"] | null;
  drift?: SandboxDriftInfo;
}

/**
 * Single shared async batch pass computing both per-sandbox drift (including sibling conflicts)
 * and optimal merge order without redundant O(S^2) git/state recomputation.
 */
export async function inspectProjectSandboxesBatch(
  wbRoot: string,
  options: { fetchRemote?: boolean } = {},
): Promise<{ sandboxes: ProjectSandboxBatchItem[]; mergeOrder: MergeOrderRecommendation }> {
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

  const [targetMain, mainDirty] = await Promise.all([
    resolveTargetMainRef(base, configuredBase),
    isMainDirtyAsync(base),
  ]);
  const mainHead = targetMain?.oid || (await revParseHeadAsync(base)) || "";
  const baseBranch = targetMain?.baseBranch ?? configuredBase ?? "main";

  const allSandboxes = listProjectSandboxes(base, { includeMissing: true });
  const mainFilesByBaseRef = new Map<string, Promise<Set<string>>>();
  const getMainFiles = (effectiveBase: string): Promise<Set<string>> => {
    let p = mainFilesByBaseRef.get(effectiveBase);
    if (!p) {
      p = mainHead ? diffMainFilesAsync(base, effectiveBase, mainHead) : Promise.resolve(new Set());
      mainFilesByBaseRef.set(effectiveBase, p);
    }
    return p;
  };

  interface AnalyzedSandbox {
    sb: SandboxRecord;
    exists: boolean;
    state: RequirementState | null;
    wt: string | null;
    wtHead: string | null;
    effectiveBase: string;
    wtFiles: Set<string>;
    drift: SandboxDriftInfo | null;
    eligibleForSiblings: boolean;
    eligibleForMergeOrder: boolean;
    getWtTree: () => Promise<string>;
  }

  const analyzed: AnalyzedSandbox[] = await Promise.all(
    allSandboxes.map(async (sb): Promise<AnalyzedSandbox> => {
      let state: RequirementState | null = null;
      try {
        state = getRequirementState(base, sb.requirementId);
      } catch {
        state = null;
      }
      const validDir = (() => {
        try {
          const st = fs.lstatSync(sb.worktreePath);
          return !st.isSymbolicLink() && st.isDirectory();
        } catch {
          return false;
        }
      })();
      if (!validDir || !mainHead) {
        return {
          sb,
          exists: validDir,
          state,
          wt: null,
          wtHead: null,
          effectiveBase: "",
          wtFiles: new Set(),
          drift: null,
          eligibleForSiblings: false,
          eligibleForMergeOrder: false,
          getWtTree: async () => "",
        };
      }
      try {
        const wt = canonicalRoot(sb.worktreePath);
        const wtHead = await revParseHeadAsync(wt);
        if (!wtHead) {
          return {
            sb,
            exists: validDir,
            state,
            wt,
            wtHead: null,
            effectiveBase: "",
            wtFiles: new Set(),
            drift: null,
            eligibleForSiblings: false,
            eligibleForMergeOrder: false,
            getWtTree: async () => "",
          };
        }
        const effectiveBase = (await resolveEffectiveSandboxBaseRefAsync(base, wt, sb, mainHead)) || wtHead;
        const [{ behindCount, aheadCount }, wtFiles, mainFiles] = await Promise.all([
          countBehindAndAheadAsync(base, wt, effectiveBase, mainHead, wtHead),
          listWorktreeTouchedFilesAsync(wt, effectiveBase),
          getMainFiles(effectiveBase),
        ]);

        let treePromise: Promise<string> | null = null;
        const getWtTree = () => {
          if (!treePromise) treePromise = captureWorkingTreeTreeOid(wt, wtHead);
          return treePromise;
        };

        const overlapFiles = Array.from(wtFiles).filter((f) => mainFiles.has(f)).sort();
        let driftStatus: SandboxDriftStatus = "up_to_date";
        let conflictFiles: string[] = [];
        if (behindCount === 0) {
          driftStatus = "up_to_date";
        } else if (overlapFiles.length === 0) {
          driftStatus = "clean_behind";
        } else {
          const wtTree = await getWtTree();
          const mt = await inspectMergeTreeConflictCached(base, {
            baseRef: effectiveBase,
            leftRef: mainHead,
            rightRef: wtTree,
          });
          if (!mt.unavailable) {
            if (mt.clean) {
              driftStatus = "auto_mergeable";
            } else {
              driftStatus = "true_conflict";
              conflictFiles = mt.conflictFiles.length > 0 ? mt.conflictFiles : overlapFiles;
            }
          } else {
            driftStatus = "true_conflict";
            conflictFiles = overlapFiles;
          }
        }

        const drift: SandboxDriftInfo = {
          requirementId: sb.requirementId,
          branch: sb.branch,
          baseBranch,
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
        };

        const eligibleForSiblings = Boolean(
          state &&
            state.stage !== "cancelled" &&
            !(state.stage === "done" && state.github?.pr?.state === "merged"),
        );
        const completion = state ? deriveRequirementCompletion(state) : null;
        const eligibleForMergeOrder = Boolean(
          eligibleForSiblings &&
            state &&
            completion?.status !== "complete" &&
            !(state.stage === "done" && state.deliverySettlement?.landedCommit),
        );

        return {
          sb,
          exists: true,
          state,
          wt,
          wtHead,
          effectiveBase,
          wtFiles,
          drift,
          eligibleForSiblings,
          eligibleForMergeOrder,
          getWtTree,
        };
      } catch {
        return {
          sb,
          exists: validDir,
          state,
          wt: null,
          wtHead: null,
          effectiveBase: "",
          wtFiles: new Set(),
          drift: null,
          eligibleForSiblings: false,
          eligibleForMergeOrder: false,
          getWtTree: async () => "",
        };
      }
    }),
  );

  // Pairwise merge-tree computed once per overlapping pair (in parallel) to populate BOTH siblingConflicts and mergeOrder.
  const siblingMap = new Map<string, SiblingConflictInfo[]>();
  const pairConflicts = new Map<string, Set<string>>();
  const pairAutoMerge = new Map<string, Set<string>>();
  for (const a of analyzed) {
    siblingMap.set(a.sb.requirementId, []);
    pairConflicts.set(a.sb.requirementId, new Set());
    pairAutoMerge.set(a.sb.requirementId, new Set());
  }

  interface OverlapPair {
    a: AnalyzedSandbox;
    b: AnalyzedSandbox;
    overlap: string[];
  }
  const pairs: OverlapPair[] = [];
  for (let i = 0; i < analyzed.length; i++) {
    const a = analyzed[i]!;
    if (!a.drift || !a.wtHead || a.wtFiles.size === 0) continue;
    for (let j = i + 1; j < analyzed.length; j++) {
      const b = analyzed[j]!;
      if (!b.drift || !b.wtHead || b.wtFiles.size === 0) continue;
      if (!a.eligibleForSiblings && !b.eligibleForSiblings) continue;
      const overlap = Array.from(a.wtFiles).filter((f) => b.wtFiles.has(f)).sort();
      if (overlap.length > 0) {
        pairs.push({ a, b, overlap });
      }
    }
  }

  await Promise.all(
    pairs.map(async ({ a, b, overlap }) => {
      const [commonBase, treeA, treeB] = await Promise.all([
        resolveMergeBaseAsync(base, a.wtHead!, b.wtHead!, a.effectiveBase),
        a.getWtTree(),
        b.getWtTree(),
      ]);
      const mt = await inspectMergeTreeConflictCached(base, {
        baseRef: commonBase,
        leftRef: treeA,
        rightRef: treeB,
      });
      const conflicts = mt.unavailable
        ? overlap
        : mt.clean
          ? []
          : mt.conflictFiles.length > 0
            ? mt.conflictFiles
            : overlap;
      const autoMergeable = !mt.unavailable && mt.clean;

      if (b.eligibleForSiblings && b.state) {
        siblingMap.get(a.sb.requirementId)!.push({
          requirementId: b.sb.requirementId,
          title: b.state.title,
          branch: b.sb.branch,
          stage: b.state.stage,
          conflictFiles: conflicts,
          overlapFiles: overlap,
          autoMergeable,
        });
      }
      if (a.eligibleForSiblings && a.state) {
        siblingMap.get(b.sb.requirementId)!.push({
          requirementId: a.sb.requirementId,
          title: a.state.title,
          branch: a.sb.branch,
          stage: a.state.stage,
          conflictFiles: conflicts,
          overlapFiles: overlap,
          autoMergeable,
        });
      }
      if (a.eligibleForMergeOrder && b.eligibleForMergeOrder) {
        if (autoMergeable) {
          pairAutoMerge.get(a.sb.requirementId)!.add(b.sb.requirementId);
          pairAutoMerge.get(b.sb.requirementId)!.add(a.sb.requirementId);
        } else {
          pairConflicts.get(a.sb.requirementId)!.add(b.sb.requirementId);
          pairConflicts.get(b.sb.requirementId)!.add(a.sb.requirementId);
        }
      }
    }),
  );

  const sandboxes: ProjectSandboxBatchItem[] = analyzed.map((item) => {
    const siblings = siblingMap.get(item.sb.requirementId) ?? [];
    const drift = item.drift
      ? {
          ...item.drift,
          ...(siblings.length > 0 ? { siblingConflicts: siblings } : {}),
        }
      : undefined;
    return {
      ...item.sb,
      stage: item.state?.stage ?? null,
      title: item.state?.title ?? item.sb.requirementId,
      canApply: Boolean(item.exists && item.state && item.state.stage === "done" && item.state.acceptance !== null),
      github: item.state?.github ?? null,
      ...(drift ? { drift } : {}),
    };
  });

  const stageRank = (s: string) => (s === "done" ? 0 : s === "coding" ? 1 : 2);
  const entries = analyzed
    .filter((c) => c.eligibleForMergeOrder && c.drift && c.state)
    .map<MergeOrderEntry>((c) => {
      const conflictsWith = Array.from(pairConflicts.get(c.sb.requirementId) ?? []).sort();
      const autoWith = Array.from(pairAutoMerge.get(c.sb.requirementId) ?? []).sort();
      const reason: MergeOrderEntry["reason"] =
        c.drift!.conflictFiles.length > 0
          ? "main_conflict"
          : conflictsWith.length > 0
            ? "sibling_conflict"
            : c.drift!.driftStatus === "auto_mergeable" || autoWith.length > 0
              ? "auto_mergeable"
              : "clean_leaf";
      return {
        requirementId: c.sb.requirementId,
        title: c.state!.title,
        stage: c.state!.stage,
        branch: c.sb.branch,
        aheadCount: c.drift!.aheadCount,
        behindCount: c.drift!.behindCount,
        driftStatus: c.drift!.driftStatus,
        conflictFiles: c.drift!.conflictFiles,
        overlapFiles: c.drift!.overlapFiles,
        touchedFilesCount: c.wtFiles.size,
        conflictsWithSiblings: conflictsWith,
        autoMergeableSiblings: autoWith,
        pr: c.state!.github?.pr ?? null,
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
    sandboxes,
    mergeOrder: {
      generatedAt: Date.now(),
      baseBranch,
      mainHead,
      ordered: entries,
    },
  };
}

/**
 * Computes an optimal merge order across active sandboxes in a project using pairwise `git merge-tree`
 * so parallel PRs minimize cascading merge conflicts.
 */
export async function recommendSandboxMergeOrder(
  wbRoot: string,
  options: { fetchRemote?: boolean } = {},
): Promise<MergeOrderRecommendation> {
  const { mergeOrder } = await inspectProjectSandboxesBatch(wbRoot, options);
  return mergeOrder;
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
      const state = getRequirementState(base, sb.requirementId);
      if (state.stage === "cancelled") continue;
      if (state.stage === "done" && state.github?.pr?.state === "merged") continue;
      const drift = await inspectSandboxDrift(base, sb.requirementId, { includeSiblings: false, fetchRemote: false });
      if (!drift) continue;
      if (drift.behindCount === 0) {
        results.push({ requirementId: sb.requirementId, status: "up_to_date", behindCount: 0, driftStatus: drift.driftStatus });
        continue;
      }
      if (options.cleanOnly === true) {
        const wt = fs.existsSync(sb.worktreePath) ? canonicalRoot(sb.worktreePath) : "";
        const [dirtyPaths, wtHead] = wt
          ? await Promise.all([listDirtyPathsExcludingNodeModulesAsync(wt), revParseHeadAsync(wt)])
          : [[], null];
        const isLinearBase = wt && wtHead ? await isGitAncestorAsync(wt, wtHead, drift.mainHead) : false;
        const hasLocalChanges = drift.aheadCount > 0 || dirtyPaths.length > 0 || !isLinearBase;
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
