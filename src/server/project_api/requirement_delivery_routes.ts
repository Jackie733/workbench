import {
  cancelRequirement,
  deliverRequirement,
  getProjectStatus,
  getRequirement,
  getRequirementDeliveryPreview,
  linkRequirementGitHubIssue,
  reconcileRequirementDelivery,
  reopenRequirement,
  getRequirementArchivePreview,
  setRequirementArchived,
  validateRequirementArchiveInput,
} from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { projectRequirementSummary } from "../../core/engine/shared.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { detectGitRemoteProvider, extractGiteeOwner, parseGiteeRepoFromRemoteUrl, viewGiteeIssue } from "../../core/gitee.ts";
import {
  buildRequirementIssueBody,
  createGitHubIssue,
  inspectGitHubEnvironment,
  parseGitHubRepoFromRemoteUrl,
  viewGitHubIssue,
} from "../../core/github.ts";
import { getSandboxForRequirement, resolveCodeRoot } from "../../core/sandbox.ts";
import { cleanupSandboxOnCancel, inspectSandboxDrift, syncSandboxPrAndCleanup } from "../../core/worktree.ts";
import { ProjectApiContext, jsonResponse, readBody, rebuildWebBundleSilently } from "./shared.ts";

export async function handleRequirementDeliveryRoutes(req: Request, url: URL, method: string, sub: string, id: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps, resolveGiteeToken, resolveRemoteUrl, trySyncIssueMilestone } = ctx;
  if (method === "GET" && sub === "archive-preview") {
    return jsonResponse(getRequirementArchivePreview(base, id));
  }

  if (method === "POST" && sub === "archive") {
    const input = validateRequirementArchiveInput(await readBody(req));
    // In-memory runs are authoritative for this local project.
    const runIds = deps.executor.getActiveRuns(base).filter((run) => run.requirementId === id).map((run) => run.id);
    if (input.archived && runIds.length > 0 &&
      !getRequirement(base, id).state.timeline.some((event) => event.managementReceipt?.operationId === input.operationId)) {
      throw new WorkbenchError("invalid_transition", "需求仍有运行，不能归档", { runIds });
    }
    const result = await setRequirementArchived(base, id, input);
    deps.broadcastUi({ type: "hub.updated", reason: input.archived ? "requirement.archived" : "requirement.restored", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: input.archived ? "requirement.archived" : "requirement.restored", root: base, id, at: Date.now() });
    return jsonResponse({ ...result, summary: projectRequirementSummary(result.detail) });
  }
  if (method === "GET" && sub === "delivery") {
    const preview = await getRequirementDeliveryPreview(base, id, {
      ...deps.githubDeps,
      giteeDeps: deps.giteeDeps,
      giteeToken: resolveGiteeToken(),
    });
    const sandboxDrift = preview.sandboxActive
      ? await inspectSandboxDrift(base, id, { includeSiblings: true, fetchRemote: false }).catch(() => null)
      : null;
    return jsonResponse({ ...preview, ...(sandboxDrift ? { sandboxDrift } : {}) });
  }

  if (method === "POST" && sub === "deliver") {
    const body = await readBody(req);
    const files = Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : [];
    const commitMessage = typeof body.commitMessage === "string" ? body.commitMessage : "";
    const res = await deliverRequirement(
      base,
      id,
      {
        files,
        commitMessage,
        expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        createPr: body.createPr === true,
        branchName: typeof body.branchName === "string" ? body.branchName : undefined,
        baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
        prTitle: typeof body.prTitle === "string" ? body.prTitle : undefined,
        prBody: typeof body.prBody === "string" ? body.prBody : undefined,
        forceWithLease: body.forceWithLease === true,
      },
      {
        ...deps.githubDeps,
        giteeDeps: deps.giteeDeps,
        giteeToken: resolveGiteeToken(),
      },
    );
    if (body.createPr !== true) {
      deps.previewManager?.stopPreview(base, id, "cleanup");
    }
    const webState = await rebuildWebBundleSilently(deps, !body.createPr && res.touchesWeb);
    deps.broadcastUi({ type: "workbench.updated", reason: "delivered", root: base, id, at: Date.now() });
    if (res.pr) {
      deps.broadcastUi({ type: "hub.updated", reason: "github.pr_created", root: base, id, at: Date.now() });
    }
    return jsonResponse({
      detail: res.detail,
      delivery: res.delivery,
      ...(res.pr ? { pr: res.pr } : {}),
      ...(res.githubSyncWarning ? { githubSyncWarning: res.githubSyncWarning } : {}),
      ...(res.githubSyncWarningRef ? { githubSyncWarningRef: res.githubSyncWarningRef } : {}),
      ...webState,
      restartRecommended: !body.createPr && res.touchesBackend,
    });
  }

  if (method === "POST" && sub === "github/issue") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    const projectMeta = getProjectStatus(base).project;
    if (typeof body.issueRef === "string" || typeof body.issueRef === "number") {
      const remoteUrl = await resolveRemoteUrl(base);
      const isGitee =
        body.provider === "gitee" ||
        projectMeta?.gitee?.repo ||
        projectMeta?.gitee?.enterprise ||
        detectGitRemoteProvider(remoteUrl) === "gitee";
      if (isGitee && body.provider !== "github") {
        const token = resolveGiteeToken();
        if (!token) {
          throw new WorkbenchError("invalid_input", "尚未配置 Gitee 私人令牌 (Access Token)", {
            messageKey: "gitee.errTokenMissing",
          });
        }
        const remoteRepo = projectMeta?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl);
        const enterprise = projectMeta?.gitee?.enterprise ?? extractGiteeOwner(remoteRepo);
        const issue = await viewGiteeIssue(
          { token, issueRef: String(body.issueRef), enterprise, repo: remoteRepo },
          deps.giteeDeps,
        );
        const targetRepo = remoteRepo ?? issue.repository ?? "";
        const updated = await linkRequirementGitHubIssue(base, id, {
          provider: "gitee",
          repo: targetRepo,
          enterprise: issue.enterprise ?? enterprise ?? extractGiteeOwner(targetRepo),
          issue: {
            number: issue.ident,
            url: issue.url,
            title: issue.title,
            state: issue.state,
            ...(issue.issueType ? { issueType: issue.issueType } : {}),
            ...(issue.programName ? { programName: issue.programName } : {}),
            lastSyncedAt: Date.now(),
          },
          summary: `关联已有 Gitee 工作项 #${issue.ident}`,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
        return jsonResponse({ detail: updated });
      }
      const remoteRepo = projectMeta?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl);
      const issue = await viewGitHubIssue({ root: base, repo: remoteRepo, issueRef: body.issueRef }, deps.githubDeps);
      const updated = await linkRequirementGitHubIssue(base, id, {
        provider: "github",
        repo: issue.repo,
        issue: {
          number: issue.number,
          url: issue.url,
          title: issue.title,
          state: issue.state,
          lastSyncedAt: Date.now(),
        },
        summary: `关联已有 GitHub Issue #${issue.number}`,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
      return jsonResponse({ detail: updated });
    }
    const ghEnv = await inspectGitHubEnvironment(base, projectMeta?.github, deps.githubDeps);
    if (!ghEnv.ready || !ghEnv.repo) {
      const reasonMessageKey =
        ghEnv.reasonCode === "gh_missing"
          ? "github.reasonGhMissing"
          : ghEnv.reasonCode === "gh_unauthenticated"
            ? "github.reasonGhUnauthenticated"
            : "github.reasonRepoMissing";
      throw new WorkbenchError("execution_failed", ghEnv.reason ?? "GitHub 环境未就绪，无法创建 Issue", {
        messageKey: reasonMessageKey,
      });
    }
    const issue = await createGitHubIssue(
      {
        root: base,
        repo: ghEnv.repo,
        title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : `[${id}] ${detail.state.title}`,
        body: typeof body.body === "string" && body.body.trim() ? body.body.trim() : buildRequirementIssueBody(detail),
      },
      deps.githubDeps,
    );
    const updated = await linkRequirementGitHubIssue(base, id, {
      repo: ghEnv.repo,
      issue,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
    return jsonResponse({ detail: updated }, 201);
  }

  if (method === "POST" && sub === "github/sync-issue") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    if (!detail.state.github?.issue || !detail.state.github?.repo) {
      throw new WorkbenchError("not_found", `需求 ${id} 尚未绑定 GitHub Issue`, {
        messageKey: "github.errIssueNotLinked",
        messageParams: { id },
      });
    }
    const targetState =
      body.state === "closed" || body.state === "open"
        ? (body.state as "open" | "closed")
        : detail.state.stage === "cancelled"
          ? "closed"
          : undefined;
    const comment =
      typeof body.comment === "string" && body.comment.trim()
        ? body.comment.trim()
        : `Workbench 状态同步：需求 \`${id}\` 当前处于阶段 \`${detail.state.stage}\`（必需条件通过 ${detail.validity.coverage.requiredPassed}/${detail.validity.coverage.requiredTotal}${detail.state.github.pr ? ` · PR: ${detail.state.github.pr.url}` : ""}）。`;
    const synced = await trySyncIssueMilestone(base, detail, comment, {
      state: targetState,
      snapHash: snapshot?.fingerprint ?? null,
    });
    if (synced.warning) {
      throw new WorkbenchError(
        "execution_failed",
        synced.warning,
        synced.warningRef
          ? {
              messageKey: synced.warningRef.key,
              ...(synced.warningRef.params ? { messageParams: synced.warningRef.params } : {}),
            }
          : undefined,
      );
    }
    deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_synced", root: base, id, at: Date.now() });
    return jsonResponse({ detail: synced.detail });
  }

  if (method === "POST" && sub === "github/pr-sync") {
    const body = await readBody(req);
    const synced = await syncSandboxPrAndCleanup(
      base, id, {
        forceCleanup: body.forceCleanup === true,
        onBeforeCleanup: () => deps.previewManager?.stopPreview(base, id, "cleanup"),
      },
      { ...deps.githubDeps, giteeDeps: deps.giteeDeps, giteeToken: resolveGiteeToken() },
    );
    const webBundleChanged = (synced.mainUpdated || synced.cleanedSandbox) && synced.touchesWeb;
    const webState = await rebuildWebBundleSilently(deps, webBundleChanged);
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.pr_synced", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "github.pr_synced", root: base, id, at: Date.now() });
    return jsonResponse({
      ...synced,
      ...webState,
      restartRecommended: (synced.mainUpdated || synced.cleanedSandbox) && synced.touchesBackend,
    });
  }

  if (method === "POST" && sub === "delivery/reconcile") {
    const body = await readBody(req);
    if (getSandboxForRequirement(base, id)) {
      throw new WorkbenchError("invalid_transition", "需求仍有活跃沙箱，请使用合入主干操作确认交付并重试收尾");
    }
    const detail = await reconcileRequirementDelivery(base, id, {
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "delivery.reconciled", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "cancel") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await cancelRequirement(base, id, {
      reason: typeof body.reason === "string" ? body.reason : "",
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.previewManager?.stopPreview(base, id, "cleanup");
    const sandboxCleanup = cleanupSandboxOnCancel(base, id, { discard: body.discardSandbox === true });
    deps.broadcastUi({ type: "hub.updated", reason: "cancelled", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "cancelled", root: base, id, at: Date.now() });
    return jsonResponse({ detail, sandboxCleanup });
  }

  if (method === "POST" && sub === "reopen") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await reopenRequirement(base, id, {
      reason: typeof body.reason === "string" ? body.reason : "",
      preserveApproval: body.preserveApproval === true,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "reopened", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }
  return null;
}
