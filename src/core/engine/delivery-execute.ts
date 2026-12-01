import { execFileSync } from "node:child_process";
import { extractMessageRef, WorkbenchError, type StructuredMessageRef } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { resolveDefaultBaseBranch, commitFilesInGit, computeSelectedFilesContentTreeFingerprint, countCommitsBetween, countWipCommitsBetween, createFeatureBranchAtHead, getHeadCommitInfo, inspectWorkingTreeForDelivery, listCommittedFilesBetween, observeGitSnapshot, pushBranchToRemote, squashBranchCommitsToSingleCommit } from "../git.ts";
import { buildGiteeReasonMessageDetails, createOrUpdateGiteePr, inspectGiteeEnvironment } from "../gitee.ts";
import { buildGitHubReasonMessageDetails, buildRequirementPrBody, commentOnGitHubIssue, createOrUpdateGitHubPr, inspectGitHubEnvironment } from "../github.ts";
import { withCodeRootLock } from "../code_lock.ts";
import { getSandboxForRequirement, matchesAcceptedOrCleanSyncSnapshot } from "../sandbox.ts";
import { pendingDeliverySettlement } from "../completion.ts";
import { mutateRequirement, readProject, readRequirementBundle } from "../store.ts";
import type { DeliveryRecord, RequirementDetail, RequirementGitHubLink, RequirementGitHubPrLink } from "../types.ts";
import { isSafeText, normalizeReason, validateGitBranchName } from "../validate.ts";
import { buildSuggestedCommitMessage, normalizeDeliveryFiles, resolveProjectRemoteProvider, type DeliveryCommandDeps } from "./delivery-shared.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

/**
 * Commits selected files to Git (and optionally pushes branch + opens/updates a GitHub PR
 * from either the main workspace or an isolated RSI sandbox worktree) without altering acceptance.
 */
export async function deliverRequirement(
  root: string,
  id: string,
  input: {
    files: string[];
    commitMessage: string;
    expectedRevision?: number;
    note?: string;
    createPr?: boolean;
    branchName?: string;
    baseBranch?: string;
    prTitle?: string;
    prBody?: string;
    forceWithLease?: boolean;
  },
  deps?: DeliveryCommandDeps,
): Promise<{
  detail: RequirementDetail;
  delivery: DeliveryRecord;
  pr?: RequirementGitHubPrLink;
  githubSyncWarning?: string;
  githubSyncWarningRef?: StructuredMessageRef;
  touchesWeb: boolean;
  touchesBackend: boolean;
}> {
  const base = canonicalRoot(root);
  const createPr = input.createPr === true;
  const note = input.note?.trim() ? normalizeReason(input.note, "交付备注") : undefined;

  if (!createPr) {
    const files = normalizeDeliveryFiles(input.files);
    const commitMessage = typeof input.commitMessage === "string" ? input.commitMessage.trim() : "";
    if (!commitMessage || !isSafeText(commitMessage, 4000)) {
      throw new WorkbenchError("invalid_input", "请填写合法的 Git 提交说明");
    }

    let recordedDelivery: DeliveryRecord | null = null;
    const bundle = await withCodeRootLock(base, "write", { kind: "deliver", requirementId: id }, () =>
      mutateRequirement(base, id, input.expectedRevision, async (current, now) => {
        const { state } = current;
        if (state.stage !== "done") {
          throw new WorkbenchError("invalid_transition", `仅已验收完成的需求才能执行交付提交（当前：${state.stage}）`);
        }
        if (!state.acceptance) {
          throw new WorkbenchError("acceptance_gate_failed", "缺少验收内容指纹，无法确认交付内容");
        }
        if (getSandboxForRequirement(base, id)) {
          throw new WorkbenchError("invalid_transition", "改动仍在隔离沙箱中，请勾选提交 GitHub PR 或先应用沙箱改动到主干");
        }
        const tree = await inspectWorkingTreeForDelivery(base);
        if (!tree.isGitRepo) {
          throw new WorkbenchError("execution_failed", "当前目录不是 Git 仓库，无法创建交付提交");
        }
        const dirtySet = new Set(tree.files.map((f) => f.path));
        const missing = files.filter((f) => !dirtySet.has(f));
        if (missing.length > 0) {
          throw new WorkbenchError(
            "invalid_input",
            `以下文件当前没有未提交变更，无法纳入提交: ${missing.slice(0, 5).join(", ")}`,
          );
        }

        // WB-20 / FLOW §4.2: verify selected delivery tree matches accepted snapshot before reusing acceptance.
        if (current.acceptanceSnapshot && current.acceptanceSnapshot.git.files.length > 0) {
          const acceptedFiles = current.acceptanceSnapshot.git.files.map((f) => f.path).sort();
          const selectedSorted = [...files].sort();
          const scopeChanged =
            acceptedFiles.length !== selectedSorted.length ||
            acceptedFiles.some((f, idx) => f !== selectedSorted[idx]);
          if (scopeChanged) {
            throw new WorkbenchError(
              "acceptance_gate_failed",
              "所选交付文件范围与验收快照不一致，请重新验证受影响条件并确认后再交付",
              { requiresReverify: true },
            );
          }
          if (current.acceptanceSnapshot.git.observedHead && tree.head !== current.acceptanceSnapshot.git.observedHead) {
            throw new WorkbenchError(
              "acceptance_gate_failed",
              "目标基线在验收后已发生变化，请重新验证受影响条件并确认后再交付",
              { requiresReverify: true },
            );
          }
        }
        const selectedTreeFp = await computeSelectedFilesContentTreeFingerprint(base, files);
        if (!selectedTreeFp || selectedTreeFp !== state.acceptance.codeSnapshotHash) {
          throw new WorkbenchError(
            "acceptance_gate_failed",
            "无法确认待交付内容与验收指纹一致，请重新验证受影响条件后再交付",
            { requiresReverify: true },
          );
        }

        const project = readProject(base);
        const configuredTarget = project.github?.defaultBaseBranch ?? project.gitee?.defaultBaseBranch;
        const targetBranch = configuredTarget ?? await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false });
        const committed = await commitFilesInGit(base, files, commitMessage);
        let verifiedLanding = false;
        if (targetBranch && committed.branch === targetBranch &&
            await computeSelectedFilesContentTreeFingerprint(base, [], committed.commitHash) === state.acceptance.codeSnapshotHash) {
          try {
            execFileSync("git", ["-C", base, "merge-base", "--is-ancestor", committed.commitHash, `refs/heads/${targetBranch}`], { stdio: "ignore" });
            verifiedLanding = true;
          } catch {
            // Preserve the commit record without claiming an unverified target landing.
          }
        }
        const delivery: DeliveryRecord = {
          deliveredAt: now,
          commitHash: committed.commitHash,
          shortHash: committed.shortHash,
          commitMessage,
          files,
          branch: committed.branch,
          ...(note ? { note } : {}),
        };
        recordedDelivery = delivery;

        const firstLine = commitMessage.split(/\r?\n/, 1)[0] ?? commitMessage;
        return {
          state: {
            ...state,
            delivery,
            deliverySettlement: state.acceptance ? {
              ...pendingDeliverySettlement(state.acceptance.acceptedAt),
              mode: "local",
              targetBranch,
              reason: verifiedLanding ? null : targetBranch ? "提交尚未确认落入目标主分支" : "无法确认交付目标，请配置目标主分支",
              ...(verifiedLanding ? {
                landedCommit: committed.commitHash,
                landedAt: now,
              } : {}),
            } : null,
            timeline: appendTimeline(
              state.timeline,
              makeEvent(
                now,
                "delivered",
                "human",
                `已提交代码交付（${committed.shortHash} · ${files.length} 个文件）：${firstLine.slice(0, 140)}`,
                note,
              ),
            ),
          },
        };
      }),
    );

    const postSnap = await observeGitSnapshot(base);
    const touchesWeb = files.some((f) => f.startsWith("src/web/"));
    const touchesBackend = files.some(
      (f) =>
        f.startsWith("src/server/") ||
        f.startsWith("src/hub/") ||
        f.startsWith("src/core/") ||
        f.startsWith("src/cli/") ||
        f.startsWith("src/mcp/"),
    );

    return {
      detail: toDetail(bundle, postSnap?.fingerprint ?? null),
      delivery: recordedDelivery!,
      touchesWeb,
      touchesBackend,
    };
  }

  // PR delivery path (supports both RSI worktree sandbox and standard repository branches).
  const preBundle = readRequirementBundle(base, id);
  const projectMeta = readProject(base);
  if (input.expectedRevision !== undefined && preBundle.state.revision !== input.expectedRevision) {
    throw new WorkbenchError(
      "revision_conflict",
      `需求 ${id} 已被更新（当前修订 ${preBundle.state.revision}，预期修订 ${input.expectedRevision}），请刷新后重试`,
      {
        requirementId: id,
        expectedRevision: input.expectedRevision,
        currentRevision: preBundle.state.revision,
      },
    );
  }
  if (preBundle.state.stage !== "done" || !preBundle.state.acceptance) {
    throw new WorkbenchError("invalid_transition", `仅已完成人工验收的需求才能提交 GitHub PR（当前：${preBundle.state.stage}）`);
  }

  const sandbox = getSandboxForRequirement(base, id);
  const codeRoot = sandbox ? sandbox.worktreePath : base;
  const tree = await inspectWorkingTreeForDelivery(codeRoot);
  if (!tree.isGitRepo) {
    throw new WorkbenchError("execution_failed", "当前目录不是 Git 仓库，无法推送分支或创建 PR");
  }

  const remoteProvider = await resolveProjectRemoteProvider(base, projectMeta, deps);
  let repo: string;
  let baseBranch: string;
  let giteeToken = "";
  let giteeEnterprise: string | null = null;

  if (remoteProvider === "gitee") {
    giteeToken = (deps?.giteeToken ?? deps?.giteeDeps?.token ?? process.env.GITEE_ACCESS_TOKEN ?? "").trim();
    const giteeEnv = await inspectGiteeEnvironment(base, projectMeta.gitee, giteeToken, deps?.giteeDeps);
    if (!giteeEnv.ready || !giteeEnv.repo) {
      throw new WorkbenchError(
        "execution_failed",
        giteeEnv.reason ?? "Gitee 环境未就绪，无法创建 PR",
        buildGiteeReasonMessageDetails(giteeEnv),
      );
    }
    repo = giteeEnv.repo;
    giteeEnterprise = giteeEnv.enterprise;
    baseBranch = validateGitBranchName(
      input.baseBranch?.trim() || projectMeta.gitee?.defaultBaseBranch || giteeEnv.defaultBaseBranch || "master",
    );
  } else {
    const ghEnv = await inspectGitHubEnvironment(base, projectMeta.github, deps);
    if (!ghEnv.ready || !ghEnv.repo) {
      throw new WorkbenchError(
        "execution_failed",
        ghEnv.reason ?? "GitHub CLI 环境未就绪，无法创建 PR",
        buildGitHubReasonMessageDetails(ghEnv),
      );
    }
    repo = ghEnv.repo;
    baseBranch = validateGitBranchName(
      input.baseBranch?.trim() || projectMeta.github?.defaultBaseBranch || ghEnv.defaultBaseBranch || "main",
    );
  }

  const requestedBranch = input.branchName?.trim() || "";
  let targetBranch = "";
  let committedFiles: string[] = [];
  let commitHash = "";
  let shortHash = "";
  let effectiveCommitMessage = "";

  await withCodeRootLock(codeRoot, "write", { kind: "deliver_pr", requirementId: id }, async () => {
    const liveTree = await inspectWorkingTreeForDelivery(codeRoot);
    if (!liveTree.isGitRepo) {
      throw new WorkbenchError("execution_failed", "当前目录不是 Git 仓库，无法推送分支或创建 PR");
    }
    targetBranch = sandbox ? sandbox.branch : (liveTree.branch ?? "");
    if (
      !sandbox &&
      (!targetBranch ||
        targetBranch === baseBranch ||
        targetBranch === "main" ||
        targetBranch === "master" ||
        targetBranch === "HEAD" ||
        (requestedBranch && requestedBranch !== targetBranch))
    ) {
      targetBranch = await createFeatureBranchAtHead(codeRoot, requestedBranch || `feat/${id.toLowerCase()}`);
    }
    targetBranch = validateGitBranchName(targetBranch);

    const requestedFiles = Array.isArray(input.files) ? input.files.filter((f) => typeof f === "string" && f.trim().length > 0) : [];
    const preDeliverySnap = await observeGitSnapshot(codeRoot);

    if (requestedFiles.length > 0) {
      const normalizedFiles = normalizeDeliveryFiles(requestedFiles);
      const commitMessage = typeof input.commitMessage === "string" ? input.commitMessage.trim() : "";
      if (!commitMessage || !isSafeText(commitMessage, 4000)) {
        throw new WorkbenchError("invalid_input", "请填写合法的 Git 提交说明");
      }
      const dirtySet = new Set(liveTree.files.map((f) => f.path));
      const missing = normalizedFiles.filter((f) => !dirtySet.has(f));
      if (missing.length > 0) {
        throw new WorkbenchError(
          "invalid_input",
          `以下文件当前没有未提交变更，无法纳入提交: ${missing.slice(0, 5).join(", ")}`,
        );
      }
      if (preBundle.acceptanceSnapshot && preBundle.acceptanceSnapshot.git.files.length > 0) {
        const acceptedPaths = new Set(preBundle.acceptanceSnapshot.git.files.map((f) => f.path));
        const omitsAccepted = preBundle.acceptanceSnapshot.git.files.some(
          (f) => dirtySet.has(f.path) && !normalizedFiles.includes(f.path),
        );
        const addsUnaccepted = normalizedFiles.some((f) => !acceptedPaths.has(f));
        if (omitsAccepted || addsUnaccepted) {
          throw new WorkbenchError(
            "acceptance_gate_failed",
            "所选交付文件范围与验收快照不一致，请重新验证受影响条件后再交付",
            { requiresReverify: true },
          );
        }
      }
      if (preBundle.state.acceptance) {
        if (!sandbox) {
          if (
            preBundle.acceptanceSnapshot?.git.observedHead &&
            liveTree.head !== preBundle.acceptanceSnapshot.git.observedHead
          ) {
            throw new WorkbenchError(
              "acceptance_gate_failed",
              "目标基线在验收后已发生变化，请重新验证受影响条件后再创建 PR",
              { requiresReverify: true },
            );
          }
          const selectedTreeFp = await computeSelectedFilesContentTreeFingerprint(codeRoot, normalizedFiles);
          if (selectedTreeFp && selectedTreeFp !== preBundle.state.acceptance.codeSnapshotHash) {
            throw new WorkbenchError(
              "acceptance_gate_failed",
              "待交付文件内容树在验收后已发生变化，请重新验证受影响条件后再创建 PR",
              { requiresReverify: true },
            );
          }
        } else if (
          preDeliverySnap?.fingerprint &&
          !matchesAcceptedOrCleanSyncSnapshot(
            preDeliverySnap.fingerprint,
            preBundle.state.acceptance.codeSnapshotHash,
            sandbox,
          ).matched
        ) {
          throw new WorkbenchError(
            "acceptance_gate_failed",
            "沙箱代码内容树在验收后已发生变化，请重新验证受影响条件后再创建 PR",
            { requiresReverify: true },
          );
        }
      }
      const aheadRefForWip = sandbox?.baseHead || baseBranch;
      const wipCount = sandbox ? await countWipCommitsBetween(codeRoot, aheadRefForWip, "HEAD") : 0;
      if (sandbox && wipCount > 0 && normalizedFiles.length === liveTree.files.length) {
        const squashed = await squashBranchCommitsToSingleCommit(codeRoot, aheadRefForWip, commitMessage);
        if (
          squashed.beforeFingerprint &&
          squashed.afterFingerprint &&
          squashed.beforeFingerprint !== squashed.afterFingerprint
        ) {
          if (squashed.origHead) {
            try {
              execFileSync("git", ["-C", codeRoot, "reset", "--soft", squashed.origHead], { stdio: "ignore" });
            } catch {
              // Ignore rollback error.
            }
          }
          throw new WorkbenchError(
            "acceptance_gate_failed",
            "压缩提交后文件树与验收快照不一致，请重新验证受影响条件后再交付",
            { requiresReverify: true },
          );
        }
        commitHash = squashed.commitHash;
        shortHash = squashed.shortHash;
        committedFiles = squashed.files;
        effectiveCommitMessage = commitMessage;
      } else {
        const committed = await commitFilesInGit(codeRoot, normalizedFiles, commitMessage);
        commitHash = committed.commitHash;
        shortHash = committed.shortHash;
        committedFiles = normalizedFiles;
        effectiveCommitMessage = commitMessage;
      }
    } else {
      if (
        preBundle.state.acceptance &&
        preDeliverySnap?.fingerprint &&
        !matchesAcceptedOrCleanSyncSnapshot(
          preDeliverySnap.fingerprint,
          preBundle.state.acceptance.codeSnapshotHash,
          sandbox,
        ).matched
      ) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          "代码内容树在验收后已发生变化，请重新验证受影响条件后再创建 PR",
          { requiresReverify: true },
        );
      }
      const aheadRef = sandbox?.baseHead || baseBranch;
      const aheadCount = await countCommitsBetween(codeRoot, aheadRef, "HEAD");
      if (aheadCount <= 0 && !liveTree.dirty) {
        throw new WorkbenchError("invalid_input", "请至少选择 1 个要提交的文件，或确保分支已有未推送提交", {
          messageKey: "deliver.errNoFilesOrCommits",
        });
      }
      const wipCount = sandbox ? await countWipCommitsBetween(codeRoot, aheadRef, "HEAD") : 0;
      const shouldAutoSquash = Boolean(sandbox && (wipCount > 0 || aheadCount > 1 || liveTree.dirty));
      if (shouldAutoSquash) {
        const squashMsg =
          (typeof input.commitMessage === "string" && input.commitMessage.trim()) ||
          buildSuggestedCommitMessage(preBundle.state.id, preBundle.state.title, preBundle.specMarkdown);
        const squashed = await squashBranchCommitsToSingleCommit(codeRoot, aheadRef, squashMsg);
        if (
          squashed.beforeFingerprint &&
          squashed.afterFingerprint &&
          squashed.beforeFingerprint !== squashed.afterFingerprint
        ) {
          if (squashed.origHead) {
            try {
              execFileSync("git", ["-C", codeRoot, "reset", "--soft", squashed.origHead], { stdio: "ignore" });
            } catch {
              // Ignore rollback error.
            }
          }
          throw new WorkbenchError(
            "acceptance_gate_failed",
            "压缩提交后文件树与验收快照不一致，请重新验证受影响条件后再交付",
            { requiresReverify: true },
          );
        }
        commitHash = squashed.commitHash;
        shortHash = squashed.shortHash;
        committedFiles = squashed.files;
        effectiveCommitMessage = squashMsg;
      } else {
        const headInfo = await getHeadCommitInfo(codeRoot);
        if (!headInfo) {
          throw new WorkbenchError("execution_failed", "无法读取分支最新提交信息", {
            messageKey: "deliver.errNoHeadInfo",
          });
        }
        commitHash = headInfo.commitHash;
        shortHash = headInfo.shortHash;
        committedFiles = await listCommittedFilesBetween(codeRoot, aheadRef, "HEAD");
        effectiveCommitMessage =
          (typeof input.commitMessage === "string" && input.commitMessage.trim()) ||
          headInfo.subject ||
          buildSuggestedCommitMessage(preBundle.state.id, preBundle.state.title);
      }
    }

    const allowForceLease =
      input.forceWithLease === true &&
      targetBranch !== baseBranch &&
      targetBranch !== "main" &&
      targetBranch !== "master";
    await pushBranchToRemote(codeRoot, targetBranch, "origin", { forceWithLease: allowForceLease });
  });

  const firstLine = effectiveCommitMessage.split(/\r?\n/, 1)[0] ?? effectiveCommitMessage;
  const prTitle = (input.prTitle?.trim() || `${id}: ${preBundle.state.title}`).slice(0, 200);
  const currentSnap = await observeGitSnapshot(codeRoot);
  const detailForBody = toDetail(preBundle, currentSnap?.fingerprint ?? null);
  const prBody = input.prBody?.trim() || buildRequirementPrBody(detailForBody, note);

  const prResult =
    remoteProvider === "gitee"
      ? await createOrUpdateGiteePr(
          {
            repo,
            headBranch: targetBranch,
            baseBranch,
            title: prTitle,
            body: prBody,
            token: giteeToken,
          },
          deps?.giteeDeps,
        )
      : await createOrUpdateGitHubPr(
          {
            root: codeRoot,
            repo,
            headBranch: targetBranch,
            baseBranch,
            title: prTitle,
            body: prBody,
          },
          deps,
        );
  const { created: prCreated, ...prLink } = prResult;
  const platformLabel = remoteProvider === "gitee" ? "Gitee" : "GitHub";

  let recordedDelivery: DeliveryRecord | null = null;
  const bundle = await mutateRequirement(base, id, input.expectedRevision, (current, now) => {
    const { state } = current;
    const delivery: DeliveryRecord = {
      deliveredAt: now,
      commitHash,
      shortHash,
      commitMessage: effectiveCommitMessage,
      files: committedFiles,
      branch: targetBranch,
      prNumber: prLink.number,
      prUrl: prLink.url,
      ...(note ? { note } : {}),
    };
    recordedDelivery = delivery;

    const prevGithub: RequirementGitHubLink = state.github ?? { repo };
    const nextGithub: RequirementGitHubLink = {
      ...prevGithub,
      ...(remoteProvider ? { provider: remoteProvider } : {}),
      ...(giteeEnterprise && !prevGithub.enterprise ? { enterprise: giteeEnterprise } : {}),
      repo,
      pr: prLink,
    };

    let timeline = appendTimeline(
      state.timeline,
      makeEvent(
        now,
        "delivered",
        "human",
        `已提交并推送至 ${targetBranch}（${shortHash} · ${committedFiles.length} 个文件）：${firstLine.slice(0, 120)}`,
        note,
      ),
    );
    timeline = appendTimeline(
      timeline,
      makeEvent(
        now,
        "github_pr_created",
        "human",
        `${prCreated ? "已创建" : "已更新"} ${platformLabel} PR #${prLink.number} (${targetBranch} -> ${baseBranch})`,
        prLink.url,
      ),
    );

    return {
      state: {
        ...state,
        delivery,
        deliverySettlement: state.acceptance ? {
          ...pendingDeliverySettlement(state.acceptance.acceptedAt),
          mode: "pr",
          targetBranch: baseBranch,
          mainSync: "pending",
          sandboxCleanup: sandbox ? "pending" : "not_required",
        } : null,
        github: nextGithub,
        timeline,
      },
    };
  });

  let githubSyncWarning: string | undefined;
  let githubSyncWarningRef: StructuredMessageRef | undefined;
  const linkedIssue = bundle.state.github?.issue;
  if (
    remoteProvider !== "gitee" &&
    linkedIssue &&
    typeof linkedIssue.number === "number" &&
    projectMeta.github?.autoSyncIssue !== false
  ) {
    try {
      await commentOnGitHubIssue(
        {
          root: base,
          repo,
          issueNumber: linkedIssue.number,
          body: `已从需求 \`${id}\` 提交 Pull Request：${prLink.url}（分支 \`${targetBranch}\` → \`${baseBranch}\`，提交 \`${shortHash}\`）。`,
        },
        deps,
      );
    } catch (err) {
      githubSyncWarning = err instanceof Error ? err.message : String(err);
      githubSyncWarningRef = extractMessageRef(err) ?? undefined;
    }
  }

  const touchesWeb = committedFiles.some((f) => f.startsWith("src/web/"));
  const touchesBackend = committedFiles.some(
    (f) =>
      f.startsWith("src/server/") ||
      f.startsWith("src/hub/") ||
      f.startsWith("src/core/") ||
      f.startsWith("src/cli/") ||
      f.startsWith("src/mcp/"),
  );

  return {
    detail: toDetail(bundle, currentSnap?.fingerprint ?? null),
    delivery: recordedDelivery!,
    pr: prLink,
    ...(githubSyncWarning ? { githubSyncWarning } : {}),
    ...(githubSyncWarningRef ? { githubSyncWarningRef } : {}),
    touchesWeb,
    touchesBackend,
  };
}
