import { canonicalRoot } from "../fs.ts";
import { computeSelectedFilesContentTreeFingerprint, countCommitsBetween, countWipCommitsBetween, inspectRemoteBranchDivergence, inspectWorkingTreeForDelivery, observeGitSnapshot, resolveDefaultBaseBranch } from "../git.ts";
import { inspectGiteeEnvironment } from "../gitee.ts";
import { buildRequirementPrBody, inspectGitHubEnvironment } from "../github.ts";
import { getSandboxForRequirement, matchesAcceptedOrCleanSyncSnapshot } from "../sandbox.ts";
import { readProject, readRequirementBundle } from "../store.ts";
import type { DeliveryCandidateFile, DeliveryPreview } from "../types.ts";
import { buildSuggestedCommitMessage, resolveProjectRemoteProvider, type DeliveryCommandDeps } from "./delivery-shared.ts";
import { toDetail } from "./shared.ts";

/** Previews workspace or RSI sandbox changes for post-acceptance Git commit & GitHub/Gitee PR delivery. */
export async function getRequirementDeliveryPreview(
  root: string,
  id: string,
  deps?: DeliveryCommandDeps,
): Promise<DeliveryPreview> {
  const base = canonicalRoot(root);
  const bundle = readRequirementBundle(base, id);
  const projectMeta = readProject(base);
  const { state } = bundle;
  const sandbox = getSandboxForRequirement(base, id);
  const sandboxActive = Boolean(sandbox);
  const codeRoot = sandbox ? sandbox.worktreePath : base;
  const codeRootKind = sandbox ? "sandbox" : "project";
  const [tree, remoteProvider] = await Promise.all([
    inspectWorkingTreeForDelivery(codeRoot),
    resolveProjectRemoteProvider(base, projectMeta, deps),
  ]);
  const acceptedSet = new Set((bundle.acceptanceSnapshot?.git.files ?? []).map((f) => f.path));

  const candidates: DeliveryCandidateFile[] = tree.files.map((f) => ({
    path: f.path,
    status: f.status,
    staged: f.staged,
    unstaged: f.unstaged,
    inAcceptedSnapshot: acceptedSet.has(f.path),
  }));

  const explicitBaseBranch =
    remoteProvider === "gitee"
      ? projectMeta.gitee?.defaultBaseBranch?.trim() || undefined
      : projectMeta.github?.defaultBaseBranch?.trim() || undefined;
  let baseBranch: string;
  let remoteRepo: string | null;
  let remoteReady: boolean;
  let remoteReason: string | null;

  if (remoteProvider === "gitee") {
    const giteeEnv = await inspectGiteeEnvironment(base, projectMeta.gitee, deps?.giteeDeps);
    baseBranch = explicitBaseBranch ?? giteeEnv.defaultBaseBranch ?? "master";
    remoteRepo = giteeEnv.repo;
    remoteReady = giteeEnv.ready;
    remoteReason = giteeEnv.reason;
  } else {
    const ghEnv = await inspectGitHubEnvironment(base, projectMeta.github, deps);
    baseBranch = explicitBaseBranch ?? ghEnv.defaultBaseBranch ?? "main";
    remoteRepo = ghEnv.repo;
    remoteReady = ghEnv.ready;
    remoteReason = ghEnv.reason;
  }

  const aheadRef = sandbox
    ? (sandbox.baseHead ?? baseBranch)
    : tree.branch && tree.branch !== baseBranch
      ? baseBranch
      : null;
  let [effectiveAheadCount, wipCommitCount] = await Promise.all([
    tree.isGitRepo && aheadRef ? countCommitsBetween(codeRoot, aheadRef, "HEAD") : Promise.resolve(0),
    tree.isGitRepo && sandbox && aheadRef ? countWipCommitsBetween(codeRoot, aheadRef, "HEAD") : Promise.resolve(0),
  ]);

  const isFeaturePrefix = /^(?:feat|fix|rsi|chore|hotfix|bugfix|refactor|docs|test)\//i;
  if (
    !sandbox &&
    tree.isGitRepo &&
    tree.branch &&
    tree.branch !== baseBranch &&
    !explicitBaseBranch &&
    !isFeaturePrefix.test(tree.branch) &&
    effectiveAheadCount >= 10
  ) {
    const curRemote = await inspectRemoteBranchDivergence(codeRoot, tree.branch, "origin");
    if (curRemote.remoteBranchExists) {
      baseBranch = tree.branch;
      effectiveAheadCount = 0;
    }
  }

  let reason: string | null = null;
  let canCommit = false;
  let canCreatePr = false;
  let canMergeLocal = false;

  if (state.stage !== "done") {
    reason = "仅已验收完成（done）的需求可执行交付提交";
  } else if (!tree.isGitRepo) {
    reason = "当前目录不是 Git 仓库，无法创建交付提交";
  } else if (sandboxActive) {
    if (candidates.length === 0 && effectiveAheadCount === 0) {
      reason = "隔离沙箱中暂无可提交或待推送的变更";
    } else {
      const localTarget = projectMeta.github?.defaultBaseBranch ?? projectMeta.gitee?.defaultBaseBranch ??
        await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false });
      canMergeLocal = Boolean(localTarget);
      if (!remoteReady) {
        reason = !canMergeLocal
          ? "无法确认交付目标，请配置目标主分支"
          : remoteReason ??
            (remoteProvider === "gitee"
              ? "Gitee 环境未就绪，可使用「一键合入本地主干」本地合并"
              : "GitHub 环境未就绪，可使用「一键合入本地主干」本地合并");
      } else {
        canCreatePr = true;
      }
    }
  } else {
    if (candidates.length === 0 && effectiveAheadCount === 0) {
      reason = "当前工作区干净，暂无未提交改动";
    } else {
      canCommit = candidates.length > 0;
      canCreatePr = remoteReady && (candidates.length > 0 || effectiveAheadCount > 0);
    }
  }

  let treeMatchesAcceptance = true;
  let treeMismatchReason: string | null = null;
  const currentSnap = tree.isGitRepo ? (tree.snapshot ?? (await observeGitSnapshot(codeRoot))) : null;
  if (state.stage === "done" && state.acceptance && currentSnap?.fingerprint) {
    const snapshotMatch = matchesAcceptedOrCleanSyncSnapshot(
      currentSnap.fingerprint,
      state.acceptance.codeSnapshotHash,
      sandbox,
    );
    let matchesAccepted = snapshotMatch.matched;
    if (
      !matchesAccepted &&
      !sandboxActive &&
      bundle.acceptanceSnapshot &&
      bundle.acceptanceSnapshot.git.files.length > 0 &&
      bundle.acceptanceSnapshot.git.observedHead &&
      tree.head === bundle.acceptanceSnapshot.git.observedHead
    ) {
      const acceptedPaths = bundle.acceptanceSnapshot.git.files.map((f) => f.path);
      const selectedFp = await computeSelectedFilesContentTreeFingerprint(codeRoot, acceptedPaths);
      if (selectedFp && selectedFp === state.acceptance.codeSnapshotHash) {
        matchesAccepted = true;
      }
    }
    if (!matchesAccepted) {
      treeMatchesAcceptance = false;
      treeMismatchReason = "当前代码内容树与验收快照不一致，请重新验证受影响条件后再交付";
    }
  }

  const suggestedBranch = sandbox
    ? sandbox.branch
    : tree.branch && tree.branch !== baseBranch && tree.branch !== "main" && tree.branch !== "master"
      ? tree.branch
      : `feat/${state.id.toLowerCase()}`;

  const remoteDivergence =
    tree.isGitRepo && suggestedBranch !== baseBranch
      ? await inspectRemoteBranchDivergence(codeRoot, suggestedBranch, "origin")
      : { remoteBranchExists: false, behindRemoteCount: 0, diverged: false };

  const previewFiles =
    candidates.length > 0
      ? candidates.map((c) => c.path)
      : bundle.acceptanceSnapshot?.git.files.map((f) => f.path) ?? [];
  const detailForPreview = toDetail(bundle, currentSnap?.fingerprint ?? null);
  const suggestedPrTitle = `${state.id}: ${state.title}`.slice(0, 200);
  const suggestedPrBody = buildRequirementPrBody(detailForPreview);

  return {
    requirementId: state.id,
    stage: state.stage,
    isGitRepo: tree.isGitRepo,
    codeRootKind,
    branch: tree.branch,
    head: tree.head,
    dirty: tree.dirty,
    sandboxActive,
    aheadCommitsCount: effectiveAheadCount,
    canCommit,
    canCreatePr,
    canMergeLocal,
    wipCommitCount,
    treeMatchesAcceptance,
    treeMismatchReason,
    remoteProvider,
    baseBranch,
    githubRepo: remoteRepo,
    githubReady: remoteReady,
    githubReason: remoteReason,
    reason,
    suggestedMessage: buildSuggestedCommitMessage(state.id, state.title, bundle.specMarkdown, previewFiles),
    suggestedBranch,
    suggestedPrTitle,
    suggestedPrBody,
    candidates,
    acceptedSnapshotFileCount: acceptedSet.size,
    delivered: state.delivery ?? null,
    githubPr: state.github?.pr ?? null,
    remoteBranchExists: remoteDivergence.remoteBranchExists,
    remoteBranchDiverged: remoteDivergence.diverged,
  };
}
