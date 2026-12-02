import {
  authorizeFastTrack,
  createRequirement,
  getProjectStatus,
  getRequirement,
  linkRequirementGitHubIssue,
  listRequirements,
  type CorruptRequirementEntry,
} from "../../core/engine.ts";
import { WorkbenchError, type StructuredMessageRef } from "../../core/errors.ts";
import { REQUIREMENT_SCOPES, type RequirementScope } from "../../core/types.ts";
import { observeGitSnapshot, resolveProjectRequirementSnapshots } from "../../core/git.ts";
import {
  detectGitRemoteProvider,
  extractGiteeOwner,
  parseGiteeRepoFromRemoteUrl,
  viewGiteeIssue,
  type GiteeIssueItem,
} from "../../core/gitee.ts";
import { parseGitHubRepoFromRemoteUrl, viewGitHubIssue } from "../../core/github.ts";
import { resolveCodeRoot } from "../../core/sandbox.ts";
import { type CriterionInput, type RequirementKind, type RequirementTier, type Stage, type Track } from "../../core/types.ts";
import { isRecord, sanitizeOutput, validateGiteeIssueIdent } from "../../core/validate.ts";
import { createOrReuseWorktree, syncRequirementMirrorToSandbox } from "../../core/worktree.ts";
import { ProjectApiContext, jsonResponse, readBody, readStringArray } from "./shared.ts";

export async function handleRequirementsCollectionRoutes(req: Request, url: URL, method: string, pathname: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps, tryCreateAndLinkIssue, resolveGiteeToken, resolveRemoteUrl } = ctx;
  if (method === "GET" && pathname === "/api/requirements") {
    const rawScope = url.searchParams.get("scope") ?? "active";
    if (!(REQUIREMENT_SCOPES as readonly string[]).includes(rawScope)) {
      throw new WorkbenchError("invalid_input", `无效的 scope: ${rawScope}`);
    }
    const scope = rawScope as RequirementScope;
    const stageParam = url.searchParams.get("stage");
    const { baseSnapshot: snapshot, byReqId } = await resolveProjectRequirementSnapshots(base);
    const corruptItems: CorruptRequirementEntry[] = [];
    const items = listRequirements(base, {
      scope,
      stage: stageParam ? (stageParam as Stage) : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      codeSnapshotsById: byReqId,
      onCorrupt: (corrupt) => {
        console.warn(`[workbench] 跳过损坏需求 ${base}/${corrupt.id}: ${corrupt.message}`);
        corruptItems.push(corrupt);
      },
    });
    return jsonResponse({
      items,
      ...(corruptItems.length > 0 ? { corruptItems } : {}),
      codeSnapshotHash: snapshot?.fingerprint ?? null,
    });
  }

  if (method === "POST" && pathname === "/api/requirements/import-issue") {
    const body = await readBody(req);
    const projectMeta = getProjectStatus(base).project;
    const remoteUrl = await resolveRemoteUrl(base);
    const detectedProvider =
      projectMeta?.gitee?.repo || projectMeta?.gitee?.enterprise
        ? "gitee"
        : projectMeta?.github?.repo
          ? "github"
          : detectGitRemoteProvider(remoteUrl);
    const rawIssueRef =
      typeof body.issueRef === "string" || typeof body.issueRef === "number" ? String(body.issueRef).trim() : "";
    const provider =
      body.provider === "gitee"
        ? "gitee"
        : body.provider === "github"
          ? "github"
          : /gitee\.com/i.test(rawIssueRef)
            ? "gitee"
            : (detectedProvider ?? "github");

    if (provider === "gitee") {
      const token = resolveGiteeToken();
      const remoteRepo = projectMeta?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl);
      const enterprise =
        (typeof body.enterprise === "string" && body.enterprise.trim()) ||
        projectMeta?.gitee?.enterprise ||
        extractGiteeOwner(remoteRepo);

      let giteeIssue: GiteeIssueItem;
      if (isRecord(body.giteeIssue) && typeof body.giteeIssue.ident === "string") {
        const ident = validateGiteeIssueIdent(body.giteeIssue.ident);
        const title = sanitizeOutput(String(body.giteeIssue.title ?? `工作项 #${ident}`), 360).text.trim();
        const urlStr =
          typeof body.giteeIssue.url === "string" && /^https?:\/\//i.test(body.giteeIssue.url)
            ? body.giteeIssue.url
            : enterprise
              ? `https://e.gitee.com/${enterprise}/issues/list?issue=${encodeURIComponent(ident)}`
              : "https://gitee.com";
        const rawState = String(body.giteeIssue.state ?? "open").toLowerCase();
        const state: GiteeIssueItem["state"] =
          rawState === "progressing"
            ? "progressing"
            : rawState === "closed"
              ? "closed"
              : rawState === "rejected"
                ? "rejected"
                : "open";
        giteeIssue = {
          ident,
          url: urlStr,
          title: title || `工作项 #${ident}`,
          body: sanitizeOutput(String(body.giteeIssue.body ?? ""), 64 * 1024).text.trim(),
          state,
          ...(typeof body.giteeIssue.stateName === "string" && body.giteeIssue.stateName.trim()
            ? { stateName: sanitizeOutput(body.giteeIssue.stateName, 60).text }
            : {}),
          ...(typeof body.giteeIssue.issueType === "string" && body.giteeIssue.issueType.trim()
            ? { issueType: sanitizeOutput(body.giteeIssue.issueType, 60).text }
            : {}),
          labels: Array.isArray(body.giteeIssue.labels)
            ? body.giteeIssue.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
            : [],
          repository: typeof body.giteeIssue.repository === "string" ? body.giteeIssue.repository : null,
          enterprise: typeof body.giteeIssue.enterprise === "string" ? body.giteeIssue.enterprise : enterprise,
          programName: typeof body.giteeIssue.programName === "string" ? body.giteeIssue.programName : null,
          updatedAt: typeof body.giteeIssue.updatedAt === "string" ? body.giteeIssue.updatedAt : new Date().toISOString(),
        };
      } else {
        if (!rawIssueRef) {
          throw new WorkbenchError("invalid_input", "请提供 Gitee 工作项编号或 URL", {
            messageKey: "gitee.errIssueRefRequired",
          });
        }
        if (!token) {
          throw new WorkbenchError(
            "invalid_input",
            "尚未配置 Gitee 私人令牌 (Access Token)，请先在「工作台设置 -> 全局设置」中填写",
            { messageKey: "gitee.reasonTokenMissing" },
          );
        }
        giteeIssue = await viewGiteeIssue(
          { token, issueRef: rawIssueRef, enterprise, repo: remoteRepo },
          deps.giteeDeps,
        );
      }

      const snapshot = await observeGitSnapshot(base);
      const existingList = listRequirements(base, {
        scope: "all",
        includeArchived: true,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      const existingMatch = existingList.find(
        (item) =>
          typeof item.github?.issue?.number === "string" &&
          item.github.issue.number.toUpperCase() === giteeIssue.ident.toUpperCase(),
      );
      if (existingMatch) {
        const existingDetail = getRequirement(base, existingMatch.id, {
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        return jsonResponse(
          { detail: existingDetail, alreadyExisted: true, issue: giteeIssue, provider: "gitee" },
          200,
        );
      }

      const metaParts = [
        giteeIssue.issueType ? `类型：${giteeIssue.issueType}` : "",
        giteeIssue.stateName ? `状态：${giteeIssue.stateName}` : `状态：${giteeIssue.state}`,
        giteeIssue.programName ? `所属项目：${giteeIssue.programName}` : "",
        giteeIssue.repository ? `关联仓库：${giteeIssue.repository}` : "未绑定仓库",
      ].filter(Boolean);
      const goal = [
        `# ${giteeIssue.title}`,
        "",
        `> 导入自 Gitee 工作项: [#${giteeIssue.ident}](${giteeIssue.url})`,
        metaParts.length > 0 ? `> ${metaParts.join(" · ")}` : "",
        giteeIssue.labels.length > 0 ? `> 标签：${giteeIssue.labels.join(", ")}` : "",
        "",
        giteeIssue.body || giteeIssue.title,
      ]
        .filter(Boolean)
        .join("\n");

      let detail = await createRequirement(base, {
        goal,
        title: giteeIssue.title,
        track: body.track === "fast_track" ? "fast_track" : "plan_first",
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      const targetRepo = remoteRepo ?? giteeIssue.repository ?? "";
      const targetEnterprise = giteeIssue.enterprise ?? enterprise ?? extractGiteeOwner(targetRepo) ?? undefined;
      detail = await linkRequirementGitHubIssue(base, detail.state.id, {
        provider: "gitee",
        repo: targetRepo,
        enterprise: targetEnterprise,
        issue: {
          number: giteeIssue.ident,
          url: giteeIssue.url,
          title: giteeIssue.title,
          state: giteeIssue.state,
          ...(giteeIssue.issueType ? { issueType: giteeIssue.issueType } : {}),
          ...(giteeIssue.programName ? { programName: giteeIssue.programName } : {}),
          lastSyncedAt: Date.now(),
        },
        summary: `从 Gitee 工作项 #${giteeIssue.ident} 导入`,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });

      deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
      return jsonResponse({ detail, alreadyExisted: false, issue: giteeIssue, provider: "gitee" }, 201);
    }

    const issueRef =
      typeof body.issueRef === "string" || typeof body.issueRef === "number" ? body.issueRef : "";
    if (!String(issueRef).trim()) {
      throw new WorkbenchError("invalid_input", "请提供 GitHub Issue 编号或 URL", {
        messageKey: "github.errIssueRefRequired",
      });
    }
    const remoteRepo = projectMeta?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl);
    const issue = await viewGitHubIssue({ root: base, repo: remoteRepo, issueRef }, deps.githubDeps);
    const snapshot = await observeGitSnapshot(base);

    // Avoid importing the exact same GitHub Issue twice if an active/existing requirement already tracks it.
    const existingList = listRequirements(base, {
      scope: "all",
      includeArchived: true,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    const existingMatch = existingList.find(
      (item) => item.github?.repo === issue.repo && item.github?.issue?.number === issue.number,
    );
    if (existingMatch) {
      const existingDetail = getRequirement(base, existingMatch.id, {
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      return jsonResponse({ detail: existingDetail, alreadyExisted: true, issue, provider: "github" }, 200);
    }

    const goal = [
      `# ${issue.title}`,
      "",
      `> 导入自 GitHub Issue: ${issue.url}`,
      issue.labels.length > 0 ? `> 标签：${issue.labels.join(", ")}` : "",
      "",
      issue.body || issue.title,
    ]
      .filter(Boolean)
      .join("\n");

    let detail = await createRequirement(base, {
      goal,
      title: issue.title,
      track: body.track === "fast_track" ? "fast_track" : "plan_first",
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    detail = await linkRequirementGitHubIssue(base, detail.state.id, {
      provider: "github",
      repo: issue.repo,
      issue: {
        number: issue.number,
        url: issue.url,
        title: issue.title,
        state: issue.state,
        lastSyncedAt: Date.now(),
      },
      summary: `从 GitHub Issue #${issue.number} 导入`,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });

    deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
    return jsonResponse({ detail, alreadyExisted: false, issue, provider: "github" }, 201);
  }

  if (method === "POST" && pathname === "/api/requirements") {
    const body = await readBody(req);
    const goal = typeof body.goal === "string" ? body.goal : "";
    const title = typeof body.title === "string" ? body.title : undefined;
    const track: Track = body.track === "fast_track" ? "fast_track" : "plan_first";
    const kind: RequirementKind = body.kind === "bug" ? "bug" : "feature";
    const tier: RequirementTier = body.tier === "sota" ? "sota" : "standard";
    const startImmediately = body.startImmediately === true;
    const snapshot = await observeGitSnapshot(base);
    const attachmentIds = readStringArray(body.attachmentIds);
    let detail = await createRequirement(base, {
      goal,
      title,
      ...(typeof body.parentId === "string" && body.parentId.trim() ? { parentId: body.parentId.trim() } : {}),
      criteria: Array.isArray(body.criteria) ? (body.criteria as CriterionInput[]) : undefined,
      track,
      kind,
      tier,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
    });

    const projectMeta = getProjectStatus(base).project;
    const shouldCreateIssue =
      body.createGitHubIssue === true ||
      (body.createGitHubIssue !== false && projectMeta?.github?.autoCreateIssue === true);
    let githubWarning: string | undefined;
    let githubWarningRef: StructuredMessageRef | undefined;
    if (shouldCreateIssue) {
      const linked = await tryCreateAndLinkIssue(base, detail, snapshot?.fingerprint ?? null);
      detail = linked.detail;
      githubWarning = linked.warning;
      githubWarningRef = linked.warningRef;
    }

    let sandbox = null;
    const wantsSandbox =
      body.createSandbox === true ||
      (startImmediately &&
        body.createSandbox !== false &&
        projectMeta?.worktree?.enabled !== false &&
        Boolean(snapshot?.head));
    if (wantsSandbox && snapshot?.head) {
      sandbox = await createOrReuseWorktree(base, detail.state.id, {
        branchPrefix: kind === "bug" ? "fix" : "feat",
        ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
          ? { stackedOnReqId: body.stackedOnReqId.trim() }
          : {}),
      });
    }
    if (startImmediately) {
      const codeSnap = await observeGitSnapshot(resolveCodeRoot(base, detail.state.id));
      detail = await authorizeFastTrack(base, detail.state.id, {
        baseline: codeSnap,
        currentCodeSnapshotHash: codeSnap?.fingerprint ?? null,
      });
      if (sandbox) syncRequirementMirrorToSandbox(base, detail.state.id, sandbox.worktreePath);
    }

    deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
    return jsonResponse(
      {
        detail,
        ...(sandbox ? { sandbox } : {}),
        ...(githubWarning ? { githubWarning } : {}),
        ...(githubWarningRef ? { githubWarningRef } : {}),
      },
      201,
    );
  }
  return null;
}
