import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildSuggestedCommitMessage,
  getProjectStatus,
  getRequirement,
  recordLocalDelivery,
  recordDeliverySettlement,
  recordRequirementGitHubSync,
} from "../engine.ts";
import { WorkbenchError, type StructuredMessageRef } from "../errors.ts";
import { atomicWriteBuffer, canonicalRoot, resolveSafePath } from "../fs.ts";
import {
  computeSelectedFilesContentTreeFingerprint,
  fetchAndFastForwardBranch,
  fetchRemoteBranch,
  observeGitSnapshot,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  squashBranchCommitsToSingleCommit,
} from "../git.ts";
import { viewGiteePr, type GiteeApiDeps } from "../gitee.ts";
import { viewGitHubPr, type GitHubCommandDeps } from "../github.ts";
import {
  getSandboxForRequirement,
  matchesAcceptedOrCleanSyncSnapshot,
  readSandboxes,
  sandboxKey,
  withSandboxLockSync,
  writeSandboxes,
  type SandboxRecord,
} from "../sandbox.ts";
import { readRequirementBundle } from "../store.ts";
import { type CascadeSyncItemResult, type DeliverySettlement, type RequirementDetail } from "../types.ts";
import { assertRequirementId, sanitizeOutput } from "../validate.ts";
import { cascadeSyncProjectSandboxes, inspectSandboxDrift, listWorktreeTouchedFiles } from "./drift.ts";
import { inspectSandboxUnsavedWork } from "./inspect.ts";
import { hasInProgressMergeOrRebase, isGitAncestor, listDirtyPathsExcludingNodeModules, registeredSandbox, resolveCommit, resolveEffectiveSandboxBaseRef, splitNullStrings, withSandboxDeliveryLocks } from "./shared.ts";

export { inspectSandboxUnsavedWork } from "./inspect.ts";

export async function applySandboxToMain(
  wbRoot: string,
  reqId: string,
): Promise<{
  appliedFiles: string[];
  deletedFiles: string[];
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }

  const wt = canonicalRoot(sandbox.worktreePath);
  const wtSnap = await observeGitSnapshot(wt);
  const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
  if (detail.state.stage !== "done" || !detail.state.acceptance) {
    throw new WorkbenchError(
      "acceptance_gate_failed",
      `需求 ${reqId} 尚未完成人工最终验收（当前阶段：${detail.state.stage}），禁止应用沙箱改动`,
    );
  }
  const snapshotMatch = matchesAcceptedOrCleanSyncSnapshot(
    wtSnap?.fingerprint,
    detail.state.acceptance.codeSnapshotHash,
    sandbox,
  );
  if (!wtSnap || !snapshotMatch.matched) {
    throw new WorkbenchError(
      "acceptance_gate_failed",
      `需求 ${reqId} 的沙箱代码在验收后发生了变更，请重新打开需求验证并验收后再应用`,
    );
  }

  const mainSnap = await observeGitSnapshot(base);
  let baseRef = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainSnap?.head ?? null);
  if (!baseRef) {
    if (!mainSnap?.head) {
      throw new WorkbenchError("execution_failed", "无法确定主仓库与沙箱的分叉基准提交");
    }
    baseRef = mainSnap.head;
  }

  const diffTracked = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMT", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );

  const untracked = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "ls-files", "--others", "-z", "--exclude-standard",
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  ).filter((s) => s !== "node_modules" && !s.startsWith("node_modules/"));

  const deleted = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );

  const appliedFiles = Array.from(new Set([...diffTracked, ...untracked]));

  const copyPlan: Array<{ rel: string; dest: string; bytes: Buffer; mode: number }> = [];
  for (const rel of appliedFiles) {
    const safeSrc = resolveSafePath(wt, rel);
    const srcStat = fs.lstatSync(safeSrc);
    if (srcStat.isSymbolicLink()) {
      throw new WorkbenchError("symlink_not_allowed", `禁止通过沙箱应用符号链接文件: ${rel}`);
    }
    if (!srcStat.isFile()) continue;
    const safeDest = resolveSafePath(base, rel);
    copyPlan.push({
      rel,
      dest: safeDest,
      bytes: fs.readFileSync(safeSrc),
      mode: srcStat.mode & 0o777,
    });
  }

  const deletePlan: Array<{ rel: string; dest: string }> = [];
  for (const rel of deleted) {
    const safeDest = resolveSafePath(base, rel);
    if (fs.existsSync(safeDest)) {
      const destStat = fs.lstatSync(safeDest);
      if (destStat.isSymbolicLink()) {
        throw new WorkbenchError("symlink_not_allowed", `拒绝删除主仓库中的符号链接: ${rel}`);
      }
      if (destStat.isFile()) {
        deletePlan.push({ rel, dest: safeDest });
      }
    }
  }

  const mainTouched = new Set<string>();
  const mainDiff = splitNullStrings(
    execFileSync("git", [
      "-C", base, "diff", "--name-only", "-z", "--no-renames", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );
  for (const f of mainDiff) mainTouched.add(f);
  const mainUntracked = splitNullStrings(
    execFileSync("git", [
      "-C", base, "ls-files", "--others", "-z", "--exclude-standard",
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );
  for (const f of mainUntracked) mainTouched.add(f);
  const conflicts = [...appliedFiles, ...deleted].filter((f) => mainTouched.has(f));
  if (conflicts.length > 0) {
    throw new WorkbenchError(
      "revision_conflict",
      `主仓库在沙箱分叉后也修改了相同文件，请手工处理冲突: ${conflicts.slice(0, 10).join(", ")}`,
    );
  }

  for (const item of copyPlan) {
    atomicWriteBuffer(item.dest, item.bytes, { mode: item.mode, durable: false });
  }
  for (const item of deletePlan) {
    fs.rmSync(item.dest, { force: true });
  }

  // Copying files is not a landed Git delivery. Retain the only durable copy until
  // a committed target landing can be verified by the normal delivery flow.
  const project = getProjectStatus(base).project;
  const configuredTarget = (project?.github?.defaultBaseBranch ?? project?.gitee?.defaultBaseBranch)?.trim();
  await recordDeliverySettlement(base, reqId, {
    settlement: {
      acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
      targetBranch: configuredTarget || await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false }),
      landedCommit: null, landedAt: null,
      mainSync: "pending", sandboxCleanup: "pending",
      reason: "沙箱文件已复制到主目录，但尚未提交到主干；已保留沙箱",
    },
  });
  const cascadeResults: CascadeSyncItemResult[] = [];

  const allTouched = [...appliedFiles, ...deleted];
  const touchesWeb = allTouched.some((f) => f.startsWith("src/web/"));
  const touchesBackend = allTouched.some(
    (f) => f.startsWith("src/server/") || f.startsWith("src/hub/") || f.startsWith("src/core/"),
  );
  return { appliedFiles, deletedFiles: deleted, touchesWeb, touchesBackend, cascadeResults };
}

/** Require the accepted state of each changed business path, including deletions
 * and modes. Unrelated target paths may advance independently. Git 2.38 supports
 * these diffs; no newer merge-tree --merge-base option is needed. */
function businessDeltaIsDelivered(base: string, source: string, baseRef: string | null | undefined, landedCommit: string): boolean {
  if (!baseRef || !/^[0-9a-f]{40,64}$/i.test(baseRef)) return false;
  try {
    const changed = splitNullStrings(execFileSync("git", [
      "-C", base, "diff", "--name-only", "--no-renames", "-z", baseRef, source, "--", ".",
      ":(exclude).workbench", ":(exclude).omp/workbench", ":(exclude)node_modules",
    ], { stdio: ["ignore", "pipe", "ignore"] }));
    return treesMatchAtPaths(base, source, landedCommit, changed);
  } catch {
    return false;
  }
}

function treesMatchAtPaths(base: string, source: string, landed: string, paths: string[]): boolean {
  for (let i = 0; i < paths.length; i += 100) {
    try {
      execFileSync("git", [
        "-C", base, "diff", "--quiet", source, landed, "--",
        ...paths.slice(i, i + 100).map((file) => `:(literal)${file}`),
      ], { stdio: "ignore" });
    } catch {
      return false;
    }
  }
  return true;
}

/** Only a reproducible, conflict-free merge proves that overlapping target edits
 * preserved the accepted content. Parent ancestry alone also admits `ours` merges
 * and conflict resolutions that discard it. Never touch the worktree or index. */
function acceptedMergeResultIsDelivered(base: string, mergeCommit: string, acceptedHead: string): boolean {
  try {
    const parents = execFileSync("git", [
      "-C", base, "rev-list", "--parents", "-n", "1", mergeCommit,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\s+/).slice(1);
    if (parents.length !== 2 || parents[1] !== acceptedHead) return false;
    // A conflict makes merge-tree exit nonzero: manual resolutions need fresh
    // verification/acceptance instead of an ancestry-based exception.
    const expectedTree = execFileSync("git", [
      "-C", base, "merge-tree", "--write-tree", parents[0]!, acceptedHead,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n", 1)[0]!.trim();
    execFileSync("git", [
      "-C", base, "diff", "--quiet", expectedTree, mergeCommit, "--", ".",
      ":(exclude).workbench", ":(exclude).omp/workbench", ":(exclude)node_modules",
    ], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Capture actual files, not the sandbox index, without staging or committing
 * user work. Unlike drift's best-effort snapshot, failures must reject cleanup. */
function captureBusinessWorkingTree(wt: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-delivery-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, "index") };
  try {
    execFileSync("git", ["-C", wt, "read-tree", "HEAD"], { env, stdio: "pipe" });
    execFileSync("git", [
      "-C", wt, "add", "-A", "--", ".",
      ":(exclude).workbench", ":(exclude).omp/workbench", ":(exclude)node_modules",
    ], { env, stdio: "pipe" });
    return execFileSync("git", ["-C", wt, "write-tree"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Squash merges and applied uncommitted work can land without sandbox ancestry.
 * Every current dirty business path must also match, including baseline reversions. */
function sandboxContentIsDelivered(base: string, sandbox: SandboxRecord, landedCommit: string): boolean {
  const head = resolveCommit(
    fs.existsSync(sandbox.worktreePath) ? sandbox.worktreePath : base,
    fs.existsSync(sandbox.worktreePath) ? "HEAD" : `refs/heads/${sandbox.branch}`,
  );
  if (!head) return !fs.existsSync(sandbox.worktreePath);
  const branchHead = resolveCommit(base, `refs/heads/${sandbox.branch}`);
  if (branchHead && branchHead !== head && !isGitAncestor(base, branchHead, landedCommit)) return false;
  const dirty = fs.existsSync(sandbox.worktreePath) ? listDirtyPathsExcludingNodeModules(sandbox.worktreePath) : [];
  if (dirty.length === 0) {
    return isGitAncestor(base, head, landedCommit) ||
      businessDeltaIsDelivered(base, head, sandbox.baseHead, landedCommit);
  }
  try {
    const tree = captureBusinessWorkingTree(sandbox.worktreePath);
    return businessDeltaIsDelivered(base, tree, sandbox.baseHead, landedCommit) &&
      treesMatchAtPaths(base, tree, landedCommit, dirty);
  } catch {
    return false;
  }
}

function cleanupSandboxWorktree(
  base: string, reqId: string, sandbox: SandboxRecord,
  options: { discard?: boolean; landedCommit?: string | null } = {},
): void {
  const exists = fs.existsSync(sandbox.worktreePath);
  const wt = exists ? canonicalRoot(sandbox.worktreePath) : sandbox.worktreePath;
  if (!options.discard) {
    if (exists && hasInProgressMergeOrRebase(wt)) {
      throw new WorkbenchError("revision_conflict", "沙箱仍有进行中的合并，已保留沙箱");
    }
    const landed = options.landedCommit ?? resolveCommit(base, "HEAD");
    if (!landed || !sandboxContentIsDelivered(base, sandbox, landed)) {
      throw new WorkbenchError("revision_conflict", "沙箱仍有未确认交付的独有改动，已保留沙箱与分支");
    }
  }
  // --force permits only generated/ignored local files after the business-data
  // checks above. Never fall back to recursive deletion when Git refuses removal.
  if (exists) {
    execFileSync("git", ["-C", base, "worktree", "remove", "--force", wt], { stdio: "pipe" });
  } else {
    execFileSync("git", ["-C", base, "worktree", "prune"], { stdio: "pipe" });
  }
  if (resolveCommit(base, `refs/heads/${sandbox.branch}`)) {
    execFileSync("git", ["-C", base, "branch", "-D", "--", sandbox.branch], { stdio: "pipe" });
  }
  withSandboxLockSync(() => {
    const all = readSandboxes();
    delete all[sandboxKey(base, reqId)];
    writeSandboxes(all);
  });
}

async function settleSandboxCleanup(
  base: string, reqId: string, settlement: DeliverySettlement, sandbox: SandboxRecord | null,
  onBeforeCleanup?: () => void,
): Promise<{ detail: RequirementDetail; cleanedSandbox: boolean }> {
  let cleanedSandbox = false;
  if (settlement.landedCommit && settlement.landedAt) {
    try {
      if (sandbox) {
        onBeforeCleanup?.();
        cleanupSandboxWorktree(base, reqId, sandbox, { landedCommit: settlement.landedCommit });
        cleanedSandbox = true;
      }
      settlement = { ...settlement, sandboxCleanup: sandbox ? "complete" : "not_required" };
    } catch (err) {
      const reason = sanitizeOutput(err instanceof Error ? err.message : String(err), 600).text;
      settlement = {
        ...settlement, sandboxCleanup: "pending",
        reason: [settlement.reason, `沙箱清理失败：${reason}`].filter(Boolean).join("；"),
      };
    }
  }
  const detail = await recordDeliverySettlement(base, reqId, { settlement });
  return { detail, cleanedSandbox };
}

/**
 * Safe sandbox cleanup when cancelling a requirement (WB-20 / FLOW §4.3):
 * automatically removes clean sandboxes with zero undelivered work, while RETAINING worktree & branch
 * when unique commits or local edits exist (unless `options.discard === true`).
 */
export function cleanupSandboxOnCancel(
  wbRoot: string,
  reqId: string,
  options: { discard?: boolean } = {},
): { cleaned: boolean; retained: boolean; aheadCount: number; dirtyFiles: string[]; branch: string | null } {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  if (!sandbox) {
    return { cleaned: false, retained: false, aheadCount: 0, dirtyFiles: [], branch: null };
  }
  const info = inspectSandboxUnsavedWork(base, reqId);
  if (info.hasUnsavedWork && options.discard !== true) {
    return {
      cleaned: false,
      retained: true,
      aheadCount: info.aheadCount,
      dirtyFiles: info.dirtyFiles,
      branch: info.branch,
    };
  }
  cleanupSandboxWorktree(base, reqId, sandbox, { discard: options.discard });
  return {
    cleaned: true,
    retained: false,
    aheadCount: info.aheadCount,
    dirtyFiles: info.dirtyFiles,
    branch: info.branch,
  };
}

/** Explicitly discards a requirement's worktree sandbox and branch (e.g. after inspecting a cancelled sandbox). */
export function discardSandboxWorktree(wbRoot: string, reqId: string): { discarded: boolean; branch: string | null } {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  if (!sandbox) return { discarded: false, branch: null };
  const branch = sandbox.branch;
  cleanupSandboxWorktree(base, reqId, sandbox, { discard: true });
  return { discarded: true, branch };
}

async function requireLocalDeliveryTarget(base: string): Promise<string> {
  const project = getProjectStatus(base).project;
  const targetBranch = (project?.github?.defaultBaseBranch ?? project?.gitee?.defaultBaseBranch)?.trim() ||
    await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false });
  const currentBranch = execFileSync("git", ["-C", base, "branch", "--show-current"], { encoding: "utf8" }).trim();
  if (!targetBranch || currentBranch !== targetBranch || !resolveCommit(base, `refs/heads/${targetBranch}`)) {
    throw new WorkbenchError("invalid_transition", "无法确认主目录位于目标主干分支，请先配置目标分支并切回该分支，已保留现状");
  }
  return currentBranch;
}

/**
 * One-click local main integration for an accepted sandbox requirement (WB-20 / FLOW §4.2 & §4.3):
 * 1. Verifies acceptance state and exact content-tree OID match (rejecting stale/altered trees).
 * 2. Detects drift/conflict against local main (connecting to conflict-resolve flow on true conflicts).
 * 3. Squashes all WIP checkpoint commits + uncommitted non-workbench edits into 1 clean commit, verifying tree stability.
 * 4. Fast-forwards or cleanly merges onto local main, confirms the commit landed on main HEAD BEFORE cleaning up sandbox.
 * 5. Persists `DeliveryRecord`, cleans up sandbox, and cascade-syncs clean sibling sandboxes (reporting dirty siblings as drifted).
 */
export async function mergeSandboxToMain(
  wbRoot: string,
  reqId: string,
  options: { commitMessage?: string; note?: string; expectedRevision?: number; onBeforeCleanup?: () => void } = {},
): Promise<{
  detail: RequirementDetail;
  delivery: NonNullable<RequirementDetail["state"]["delivery"]>;
  squashedCount: number;
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  const existing = getRequirement(base, reqId);
  if (options.expectedRevision !== undefined && existing.state.revision !== options.expectedRevision) {
    throw new WorkbenchError("revision_conflict", `版本冲突：期望 revision=${options.expectedRevision}，实际 revision=${existing.state.revision}`);
  }
  if (existing.completion?.status === "complete" && !sandbox && existing.state.delivery) {
    const files = existing.state.delivery.files;
    return {
      detail: existing, delivery: existing.state.delivery, squashedCount: 0,
      touchesWeb: files.some((f) => f.startsWith("src/web/")),
      touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
      cascadeResults: [],
    };
  }
  const previous = existing.state.deliverySettlement;
  if (existing.state.stage === "done" && existing.state.acceptance && existing.state.delivery &&
      previous?.acceptedAt === existing.state.acceptance.acceptedAt &&
      previous.mode === "local_merge" && previous.landedCommit && previous.landedAt) {
    return withSandboxDeliveryLocks(base, sandbox, "deliver_merge", reqId, async () => {
      const branch = await requireLocalDeliveryTarget(base);
      const synced = branch === previous.targetBranch && isGitAncestor(base, previous.landedCommit!, "HEAD");
      const settlement: DeliverySettlement = {
        ...previous, mainSync: synced ? "complete" : "pending",
        reason: synced ? null : "主目录尚未位于包含交付提交的目标分支，已保留现状",
      };
      await recordDeliverySettlement(base, reqId, { settlement });
      const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox, options.onBeforeCleanup);
      const files = existing.state.delivery!.files;
      return {
        detail: settled.detail, delivery: existing.state.delivery!, squashedCount: 0,
        touchesWeb: files.some((f) => f.startsWith("src/web/")),
        touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
        cascadeResults: synced ? await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true }) : [],
      };
    });
  }
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }
  const wt = canonicalRoot(sandbox.worktreePath);

  return withSandboxDeliveryLocks(base, sandbox, "deliver_merge", reqId, async () => {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      if (options.expectedRevision !== undefined && detail.state.revision !== options.expectedRevision) {
        throw new WorkbenchError(
          "revision_conflict",
          `版本冲突：期望 revision=${options.expectedRevision}，实际 revision=${detail.state.revision}`,
        );
      }
      if (detail.state.stage !== "done" || !detail.state.acceptance) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          `需求 ${reqId} 尚未完成人工最终验收（当前阶段：${detail.state.stage}），禁止合入主干`,
        );
      }
      const snapshotMatch = matchesAcceptedOrCleanSyncSnapshot(
        wtSnap?.fingerprint,
        detail.state.acceptance.codeSnapshotHash,
        sandbox,
      );
      if (!wtSnap || !snapshotMatch.matched) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          `需求 ${reqId} 的沙箱代码内容树在验收后发生了变更，请重新验证受影响条件并确认后再合入主干`,
          { requiresReverify: true },
        );
      }

      const currentBranch = await requireLocalDeliveryTarget(base);
      const landedHead = resolveCommit(base, "HEAD");
      // Resume a merge/file-copy that landed before its bookkeeping completed.
      // Squash commits can deliver content without merging the sandbox ancestry.
      if (landedHead && sandboxContentIsDelivered(base, sandbox, landedHead)) {
        const files = Array.from(listWorktreeTouchedFiles(wt, sandbox.baseHead || landedHead));
        const delivery = {
          deliveredAt: Date.now(), commitHash: landedHead, shortHash: landedHead.slice(0, 7),
          commitMessage: options.commitMessage?.trim() || buildSuggestedCommitMessage(reqId, detail.state.title, detail.specMarkdown, files),
          files, branch: currentBranch,
          ...(options.note?.trim() ? { note: options.note.trim() } : {}),
        };
        const delivered = await recordLocalDelivery(base, reqId, {
          delivery, expectedRevision: options.expectedRevision,
        });
        const settlement: DeliverySettlement = {
          acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
          targetBranch: currentBranch, landedCommit: landedHead, landedAt: delivery.deliveredAt,
          mainSync: "complete", sandboxCleanup: "pending", reason: null,
        };
        await recordDeliverySettlement(base, reqId, { settlement, expectedRevision: delivered.state.revision });
        const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox, options.onBeforeCleanup);
        return {
          detail: settled.detail, delivery, squashedCount: 0,
          touchesWeb: files.some((f) => f.startsWith("src/web/")),
          touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
          cascadeResults: await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true }),
        };
      }

      const drift = await inspectSandboxDrift(base, reqId, { includeSiblings: false, fetchRemote: false });
      if (drift && drift.conflictFiles.length > 0) {
        throw new WorkbenchError(
          "revision_conflict",
          `沙箱分支与本地主干存在真实合并冲突（${drift.conflictFiles.slice(0, 6).join("、")}），请先同步主干并消解冲突后重新验证`,
          { conflictFiles: drift.conflictFiles, needsConflictResolve: true },
        );
      }
      if (drift && drift.behindCount > 0) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          "本地主干基线在验收后已前进，请先同步主干并重新验证确认后再合入主干",
          { requiresReverify: true, needsSyncBase: true },
        );
      }
      if (drift?.mainDirty) {
        const mainDirtyPaths = listDirtyPathsExcludingNodeModules(base);
        const wtFiles = listWorktreeTouchedFiles(wt, drift.baseHead);
        const overlap = mainDirtyPaths.filter((p) => wtFiles.has(p));
        if (overlap.length > 0) {
          throw new WorkbenchError(
            "revision_conflict",
            `主仓库存在未提交改动且与当前需求文件重叠（${overlap.slice(0, 6).join("、")}），请先清理主仓库后再合入`,
            { conflictFiles: overlap },
          );
        }
      }

      const mainHeadBefore = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const mainBranchRaw = execFileSync("git", ["-C", base, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const mainBranch = mainBranchRaw && mainBranchRaw !== "HEAD" ? mainBranchRaw : null;
      if (!mainBranch) {
        throw new WorkbenchError("invalid_transition", "主仓库当前处于 detached HEAD 状态，请先切回目标分支后再合入");
      }
      if (drift?.baseBranch && !drift.baseBranch.includes("/") && mainBranch !== drift.baseBranch) {
        throw new WorkbenchError(
          "invalid_transition",
          `主仓库当前分支为 ${mainBranch}，与目标基线分支 ${drift.baseBranch} 不一致，请切换后再合入`,
        );
      }
      const baseRef = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHeadBefore) || sandbox.baseHead || mainHeadBefore;

      const commitMessage =
        options.commitMessage?.trim() ||
        buildSuggestedCommitMessage(
          detail.state.id,
          detail.state.title,
          detail.specMarkdown,
          detail.acceptanceSnapshot?.git.files.map((f) => f.path),
        );

      // Squash all WIP commits + uncommitted edits into 1 clean commit on sandbox branch.
      const squashed = await squashBranchCommitsToSingleCommit(wt, baseRef, commitMessage);
      if (
        squashed.beforeFingerprint &&
        squashed.afterFingerprint &&
        squashed.beforeFingerprint !== squashed.afterFingerprint
      ) {
        if (squashed.origHead) {
          try {
            execFileSync("git", ["-C", wt, "reset", "--soft", squashed.origHead], { stdio: "ignore" });
          } catch {
            // Ignore rollback error.
          }
        }
        throw new WorkbenchError(
          "acceptance_gate_failed",
          "压缩提交后文件树与验收快照不一致，已取消合入，请重新验证受影响条件",
          { requiresReverify: true },
        );
      }

      // Integrate squashed commit onto local main checkout.
      const canFastForward = isGitAncestor(base, mainHeadBefore, squashed.commitHash);
      const mergeEnv = resolveGitCommitEnv(base);
      try {
        if (canFastForward) {
          execFileSync("git", ["-C", base, "merge", "--ff-only", sandbox.branch], { stdio: "pipe", env: mergeEnv });
        } else {
          execFileSync("git", ["-C", base, "merge", "--no-edit", sandbox.branch], { stdio: "pipe", env: mergeEnv });
        }
      } catch (err) {
        try {
          execFileSync("git", ["-C", base, "merge", "--abort"], { stdio: "ignore" });
        } catch {
          // Ignore abort cleanup.
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new WorkbenchError(
          "revision_conflict",
          `合入本地主干时发生合并冲突，请先执行「同步主干 / 解决冲突」流程后再合入：${sanitizeOutput(msg, 300).text}`,
          { needsConflictResolve: true },
        );
      }

      // Confirm landed commit is actually reachable on main HEAD before removing the sandbox!
      const mainHeadAfter = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (!isGitAncestor(base, squashed.commitHash, mainHeadAfter)) {
        throw new WorkbenchError("execution_failed", "未能确认交付提交已落地到主干，已保留沙箱以防改动丢失");
      }
      const shortHash = execFileSync("git", ["-C", base, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
      const delivery = {
        deliveredAt: Date.now(),
        commitHash: mainHeadAfter,
        shortHash: shortHash || mainHeadAfter.slice(0, 7),
        commitMessage,
        files: squashed.files,
        branch: mainBranch,
        ...(options.note?.trim() ? { note: options.note.trim() } : {}),
      };

      const postSnap = await observeGitSnapshot(base);
      const deliveredDetail = await recordLocalDelivery(base, reqId, {
        delivery,
        expectedRevision: options.expectedRevision,
        currentCodeSnapshotHash: postSnap?.fingerprint ?? null,
      });

      // Persist verified landing BEFORE attempting any destructive cleanup.
      const settlement: DeliverySettlement = {
        acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
        targetBranch: mainBranch, landedCommit: mainHeadAfter, landedAt: delivery.deliveredAt,
        mainSync: "complete", sandboxCleanup: "pending", reason: null,
      };
      await recordDeliverySettlement(base, reqId, {
        settlement, expectedRevision: deliveredDetail.state.revision,
        currentCodeSnapshotHash: postSnap?.fingerprint ?? null,
      });
      const { detail: updatedDetail } = await settleSandboxCleanup(
        base, reqId, settlement, sandbox, options.onBeforeCleanup,
      );
      const cascadeResults = await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true });

      const touchesWeb = squashed.files.some((f) => f.startsWith("src/web/"));
      const touchesBackend = squashed.files.some(
        (f) =>
          f.startsWith("src/server/") ||
          f.startsWith("src/hub/") ||
          f.startsWith("src/core/") ||
          f.startsWith("src/cli/") ||
          f.startsWith("src/mcp/"),
      );

      return {
        detail: updatedDetail,
        delivery,
        squashedCount: squashed.squashedCount,
        touchesWeb,
        touchesBackend,
        cascadeResults,
      };
  });
}

export type SandboxPrSyncDeps = GitHubCommandDeps & {
  giteeDeps?: GiteeApiDeps;
  fetchRemoteBranch?: typeof fetchRemoteBranch;
  fetchAndFastForwardBranch?: typeof fetchAndFastForwardBranch;
};

/** Provider-aware, resumable PR wrap-up. A closed PR is never landing proof. */
export async function syncSandboxPrAndCleanup(
  wbRoot: string,
  reqId: string,
  options: { forceCleanup?: boolean; onBeforeCleanup?: () => void } = {},
  deps?: SandboxPrSyncDeps,
): Promise<{
  detail: RequirementDetail;
  pr: NonNullable<NonNullable<RequirementDetail["state"]["github"]>["pr"]>;
  cleanedSandbox: boolean;
  mainUpdated: boolean;
  mainSyncReason: string | null;
  mainSyncReasonRef?: StructuredMessageRef | null;
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults?: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  return withSandboxDeliveryLocks(base, registeredSandbox(base, reqId), "deliver_pr_sync", reqId, async () => {
    const current = getRequirement(base, reqId);
    const repo = current.state.github?.repo;
    const existingPr = current.state.github?.pr;
    if (!repo || !existingPr) throw new WorkbenchError("not_found", `需求 ${reqId} 尚未创建关联的 PR`);
    const isGitee = current.state.github?.provider === "gitee" || /gitee\.com/i.test(existingPr.url);
    const giteeEnterprise = current.state.github?.enterprise ?? null;
    const latestPr = isGitee
      ? await viewGiteePr(
          {
            repo,
            enterprise: giteeEnterprise,
            prNumber: existingPr.number,
            providerId: existingPr.providerId ?? null,
          },
          deps?.giteeDeps,
        )
      : await viewGitHubPr({ root: base, repo, prNumber: existingPr.number }, deps);
    let detail = await recordRequirementGitHubSync(base, reqId, {
      prPatch: latestPr,
      ...(!isGitee && latestPr.state === "merged" && current.state.github?.issue ? { issuePatch: { state: "closed" } } : {}),
      eventKind: "github_pr_synced",
      summary: `同步 ${isGitee ? "Gitee" : "GitHub"} PR #${latestPr.number} 状态：${latestPr.state}`,
      detail: latestPr.url,
    });
    const sandbox = registeredSandbox(base, reqId);
    let cleanedSandbox = false;
    let mainUpdated = false;
    let mainSyncReason: string | null = null;
    let mainSyncReasonRef: StructuredMessageRef | null = null;
    let cascadeResults: CascadeSyncItemResult[] | undefined;
    if (latestPr.state === "merged" && current.state.stage === "done" && current.state.acceptance &&
        !(current.completion?.status === "complete" && !sandbox)) {
      const targetBranch = latestPr.baseBranch || "main";
      const previous = current.state.deliverySettlement;
      let settlement: DeliverySettlement = previous?.acceptedAt === current.state.acceptance.acceptedAt && previous.mode === "pr"
        ? { ...previous, targetBranch, reason: null }
        : {
          acceptedAt: current.state.acceptance.acceptedAt, mode: "pr", targetBranch,
          landedCommit: null, landedAt: null, mainSync: "pending",
          sandboxCleanup: sandbox ? "pending" : "not_required", reason: null,
        };
      try {
        // Fetch independently of main's cleanliness: the remote can prove landing
        // even when the local checkout must be left untouched.
        const fetched = await (deps?.fetchRemoteBranch ?? fetchRemoteBranch)(base, targetBranch, "origin");
        const remoteHead = resolveCommit(base, `refs/remotes/origin/${targetBranch}`);
        if (!fetched.ok || !remoteHead) throw new Error(fetched.error || "无法获取目标分支以确认 PR 交付提交");
        const mergeCommit = latestPr.mergeCommit && /^[0-9a-f]{40,64}$/i.test(latestPr.mergeCommit)
          ? resolveCommit(base, latestPr.mergeCommit) : null;
        const acceptedHash = current.state.acceptance.codeSnapshotHash;
        const deliveredCommit = current.state.delivery?.prNumber === latestPr.number &&
            current.state.delivery.deliveredAt >= current.state.acceptance.acceptedAt &&
            await computeSelectedFilesContentTreeFingerprint(base, [], current.state.delivery.commitHash) === acceptedHash
          ? resolveCommit(base, current.state.delivery.commitHash) : null;
        const sandboxSnap = sandbox && fs.existsSync(sandbox.worktreePath)
          ? await observeGitSnapshot(sandbox.worktreePath) : null;
        const sandboxAccepted = sandbox && sandboxSnap && matchesAcceptedOrCleanSyncSnapshot(
          sandboxSnap.fingerprint, acceptedHash, sandbox,
        ).matched;
        const sandboxHead = sandboxAccepted && sandboxSnap &&
            await computeSelectedFilesContentTreeFingerprint(base, [], sandboxSnap.head) === sandboxSnap.fingerprint
          ? sandboxSnap.head : null;
        const acceptedBase = readRequirementBundle(base, reqId).acceptanceSnapshot?.git.baselineHead ??
          current.state.baseline?.head ?? sandbox?.baseHead ?? null;
        const candidate = mergeCommit && isGitAncestor(base, mergeCommit, remoteHead) ? mergeCommit : remoteHead;
        const acceptedHead = deliveredCommit ?? sandboxHead;
        const proof = (
          await computeSelectedFilesContentTreeFingerprint(base, [], candidate) === acceptedHash ||
          (deliveredCommit && businessDeltaIsDelivered(base, deliveredCommit, acceptedBase, candidate)) ||
          (sandboxHead && businessDeltaIsDelivered(base, sandboxHead, sandbox?.baseHead ?? acceptedBase, candidate)) ||
          (mergeCommit !== null && candidate === mergeCommit && acceptedHead !== null &&
            acceptedMergeResultIsDelivered(base, mergeCommit, acceptedHead))
        ) ? candidate : null;
        if (!settlement.landedCommit && proof) {
          settlement = { ...settlement, landedCommit: proof, landedAt: latestPr.mergedAt ?? Date.now() };
        }
        if (!settlement.landedCommit || !settlement.landedAt) throw new Error("PR 已标记合并，但尚无可验证的目标分支落地提交");
        await recordDeliverySettlement(base, reqId, { settlement });
        const beforeHead = resolveCommit(base, "HEAD");
        const ff = await (deps?.fetchAndFastForwardBranch ?? fetchAndFastForwardBranch)(base, targetBranch, "origin");
        const afterHead = resolveCommit(base, "HEAD");
        mainUpdated = ff.updated && beforeHead !== afterHead;
        const branch = execFileSync("git", ["-C", base, "branch", "--show-current"], { encoding: "utf8" }).trim();
        const synced = ff.reason === null && branch === targetBranch && !!afterHead &&
          isGitAncestor(base, remoteHead, afterHead) && isGitAncestor(base, settlement.landedCommit, afterHead);
        mainSyncReasonRef = synced ? null : ff.reasonRef ?? null;
        mainSyncReason = synced ? null : ff.reason ?? "主目录尚未同步到目标交付提交";
        settlement = { ...settlement, mainSync: synced ? "complete" : "pending", reason: synced ? null : mainSyncReason };
      } catch (err) {
        mainSyncReason = sanitizeOutput(err instanceof Error ? err.message : String(err), 600).text;
        settlement = { ...settlement, mainSync: "pending", reason: mainSyncReason };
      }
      // Even failed syncs are durable, and cleanup can resume with no directory.
      await recordDeliverySettlement(base, reqId, { settlement });
      const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox, options.onBeforeCleanup);
      detail = settled.detail;
      cleanedSandbox = settled.cleanedSandbox;
      if (detail.state.deliverySettlement?.mainSync === "complete") {
        cascadeResults = await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true });
      }
    } else if (latestPr.state === "closed" && options.forceCleanup && sandbox) {
      // This is the existing explicit user discard, not successful delivery.
      options.onBeforeCleanup?.();
      cleanupSandboxWorktree(base, reqId, sandbox, { discard: true });
      cleanedSandbox = true;
    }
    const touchedFiles = current.state.delivery?.files ??
      readRequirementBundle(base, reqId).acceptanceSnapshot?.git.files.map((f) => f.path) ?? [];
    const remaining = registeredSandbox(base, reqId);
    const snapshot = await observeGitSnapshot(remaining && fs.existsSync(remaining.worktreePath) ? remaining.worktreePath : base);
    detail = getRequirement(base, reqId, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    return {
      detail, pr: latestPr, cleanedSandbox, mainUpdated, mainSyncReason, mainSyncReasonRef,
      touchesWeb: touchedFiles.some((f) => f.startsWith("src/web/")),
      touchesBackend: touchedFiles.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
      ...(cascadeResults ? { cascadeResults } : {}),
    };
  });
}
