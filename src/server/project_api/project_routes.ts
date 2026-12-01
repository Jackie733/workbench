import * as path from "node:path";
import {
  appendProjectPlaybookLesson,
  getProjectStatus,
  getRequirement,
  initProject,
  listRequirements,
  pruneProjectTraces,
  readProjectPlaybook,
  updateProjectConfig,
  type PlaybookLessonSource,
} from "../../core/engine.ts";
import { discoverProjectContext } from "../../core/context.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import {
  detectGitRemoteProvider,
  extractGiteeOwner,
  inspectGiteeEnvironment,
  listGiteeMyIssues,
  parseGiteeRepoFromRemoteUrl,
  type GiteeIssueFilter,
} from "../../core/gitee.ts";
import { inspectGitHubEnvironment, parseGitHubRepoFromRemoteUrl } from "../../core/github.ts";
import { normalizeOutputLanguage, resolveEffectiveOutputLanguage } from "../../core/language.ts";
import { getSandboxForRequirement, listProjectSandboxes } from "../../core/sandbox.ts";
import { isProjectInitialized } from "../../core/store.ts";
import {
  WORKBENCH_DIR,
  type OutputLanguage,
  type ProjectGiteeConfig,
  type ProjectGitHubConfig,
  type ProjectVerificationConfig,
  type ProjectWorktreeConfig,
  type RequirementDetail,
} from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import { inspectSandboxDrift, recommendSandboxMergeOrder } from "../../core/worktree.ts";
import { buildInitialProjectRouting, normalizeRoutingConfig } from "../../hub/routing.ts";
import { type RoutingConfig } from "../../hub/types.ts";
import { ProjectApiContext, jsonResponse, readBody } from "./shared.ts";

export async function handleProjectRoutes(req: Request, url: URL, method: string, pathname: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps, resolveGiteeToken, resolveRemoteUrl, resolveProjectRouting } = ctx;
  if (method === "GET" && pathname === "/api/project") {
    const status = getProjectStatus(base);
    const git = await observeGitSnapshot(base);
    const remoteUrl = git ? await resolveRemoteUrl(base) : null;
    const remoteProvider =
      status.project?.gitee?.repo || status.project?.gitee?.enterprise
        ? "gitee"
        : status.project?.github?.repo
          ? "github"
          : detectGitRemoteProvider(remoteUrl) ?? (status.project?.gitee ? "gitee" : null);
    const remoteRepo =
      remoteProvider === "gitee"
        ? (status.project?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl))
        : remoteProvider === "github"
          ? (status.project?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl))
          : null;
    const effectiveOutputLanguage = resolveEffectiveOutputLanguage({
      projectLanguage: status.project?.outputLanguage,
      hubLanguage: deps.getHubOutputLanguage(),
    });
    const projectRouting = resolveProjectRouting(base);
    return jsonResponse({
      ...status,
      project: status.project,
      routing: projectRouting,
      root: base,
      effectiveOutputLanguage,
      remoteProvider,
      remoteRepo,
      context: discoverProjectContext(base, status.project),
      git: git ? { isGitRepo: true, head: git.head, dirty: git.dirty, fingerprint: git.fingerprint } : { isGitRepo: false },
    });
  }

  if (method === "GET" && pathname === "/api/project/routing") {
    return jsonResponse({ routing: resolveProjectRouting(base) });
  }

  if (method === "PUT" && pathname === "/api/project/routing") {
    if (!isProjectInitialized(base)) {
      throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，无法保存项目路由");
    }
    const body = await readBody(req);
    const routing = normalizeRoutingConfig(body);
    await updateProjectConfig(base, { routing });
    deps.broadcastUi({ type: "workbench.updated", reason: "project.routing", root: base, at: Date.now() });
    return jsonResponse({ routing });
  }

  if (method === "PATCH" && pathname === "/api/project/settings") {
    const body = await readBody(req);
    let outputLanguagePatch: OutputLanguage | null | undefined = undefined;
    if (body.outputLanguage === null || body.outputLanguage === "inherit") {
      outputLanguagePatch = null;
    } else if (body.outputLanguage !== undefined) {
      const valid = normalizeOutputLanguage(body.outputLanguage);
      if (!valid) {
        throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
      }
      outputLanguagePatch = valid;
    }
    let routingPatch: RoutingConfig | null | undefined = undefined;
    if (body.routing === null) {
      routingPatch = null;
    } else if (isRecord(body.routing)) {
      routingPatch = normalizeRoutingConfig(body.routing);
    }
    let githubPatch: ProjectGitHubConfig | null | undefined = undefined;
    if (body.github === null) {
      githubPatch = null;
    } else if (isRecord(body.github)) {
      githubPatch = {
        ...(typeof body.github.repo === "string" ? { repo: body.github.repo } : {}),
        ...(typeof body.github.defaultBaseBranch === "string"
          ? { defaultBaseBranch: body.github.defaultBaseBranch }
          : {}),
        ...(typeof body.github.autoCreateIssue === "boolean"
          ? { autoCreateIssue: body.github.autoCreateIssue }
          : {}),
        ...(typeof body.github.autoSyncIssue === "boolean"
          ? { autoSyncIssue: body.github.autoSyncIssue }
          : {}),
      };
    }
    let giteePatch: ProjectGiteeConfig | null | undefined = undefined;
    if (body.gitee === null) {
      giteePatch = null;
    } else if (isRecord(body.gitee)) {
      giteePatch = {
        ...(typeof body.gitee.repo === "string" ? { repo: body.gitee.repo } : {}),
        ...(typeof body.gitee.enterprise === "string" ? { enterprise: body.gitee.enterprise } : {}),
        ...(typeof body.gitee.defaultBaseBranch === "string"
          ? { defaultBaseBranch: body.gitee.defaultBaseBranch }
          : {}),
      };
    }
    let verificationPatch: ProjectVerificationConfig | null | undefined = undefined;
    if (body.verification === null) {
      verificationPatch = null;
    } else if (isRecord(body.verification)) {
      verificationPatch = {
        ...(typeof body.verification.fastCommand === "string" ? { fastCommand: body.verification.fastCommand } : {}),
        ...(typeof body.verification.fullCommand === "string" ? { fullCommand: body.verification.fullCommand } : {}),
        ...(typeof body.verification.autoScreenshots === "boolean"
          ? { autoScreenshots: body.verification.autoScreenshots }
          : {}),
      };
    }
    let worktreePatch: ProjectWorktreeConfig | null | undefined = undefined;
    if (body.worktree === null) {
      worktreePatch = null;
    } else if (isRecord(body.worktree)) {
      worktreePatch = {
        ...(typeof body.worktree.enabled === "boolean" ? { enabled: body.worktree.enabled } : {}),
        ...(Array.isArray(body.worktree.copyFiles)
          ? { copyFiles: body.worktree.copyFiles.filter((f): f is string => typeof f === "string") }
          : {}),
        ...(typeof body.worktree.setupScript === "string" ? { setupScript: body.worktree.setupScript } : {}),
      };
    }
    const project = await updateProjectConfig(base, {
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(outputLanguagePatch !== undefined ? { outputLanguage: outputLanguagePatch } : {}),
      ...(routingPatch !== undefined ? { routing: routingPatch } : {}),
      ...(githubPatch !== undefined ? { github: githubPatch } : {}),
      ...(giteePatch !== undefined ? { gitee: giteePatch } : {}),
      ...(verificationPatch !== undefined ? { verification: verificationPatch } : {}),
      ...(worktreePatch !== undefined ? { worktree: worktreePatch } : {}),
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "project.settings", root: base, at: Date.now() });
    return jsonResponse({ project });
  }

  if (method === "GET" && pathname === "/api/project/playbook") {
    if (!isProjectInitialized(base)) {
      return jsonResponse({ markdown: "", lessons: [], path: `${WORKBENCH_DIR}/playbook.md` });
    }
    return jsonResponse(readProjectPlaybook(base));
  }

  if (method === "POST" && pathname === "/api/project/playbook/lessons") {
    const body = await readBody(req);
    const lesson = typeof body.lesson === "string" ? body.lesson : "";
    const source =
      body.source === "reject" || body.source === "accept" || body.source === "review_block" || body.source === "manual"
        ? (body.source as PlaybookLessonSource)
        : "manual";
    const requirementId = typeof body.requirementId === "string" ? body.requirementId.trim() : undefined;
    const result = await appendProjectPlaybookLesson(base, {
      lesson,
      source,
      ...(requirementId ? { requirementId } : {}),
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "playbook.updated", root: base, at: Date.now() });
    return jsonResponse(result, result.added ? 201 : 200);
  }

  if (method === "GET" && pathname === "/api/project/sandboxes") {
    if (!isProjectInitialized(base)) {
      return jsonResponse({ sandboxes: [], mergeOrder: null });
    }
    const fetchRemote = url.searchParams.get("fetch") === "1";
    const mergeOrder = await recommendSandboxMergeOrder(base, { fetchRemote }).catch(() => null);
    const sandboxes = await Promise.all(
      listProjectSandboxes(base, { includeMissing: true }).map(async (sb) => {
        const drift = await inspectSandboxDrift(base, sb.requirementId, {
          includeSiblings: true,
          fetchRemote: false,
        }).catch(() => null);
        let detail: RequirementDetail | null = null;
        try {
          detail = getRequirement(base, sb.requirementId);
        } catch {
          detail = null;
        }
        return {
          ...sb,
          stage: detail?.state.stage ?? null,
          title: detail?.state.title ?? sb.requirementId,
          canApply: Boolean(detail && detail.state.stage === "done" && detail.state.acceptance !== null &&
            getSandboxForRequirement(base, sb.requirementId)),
          github: detail?.state.github ?? null,
          ...(drift ? { drift } : {}),
        };
      }),
    );
    return jsonResponse({ sandboxes, mergeOrder });
  }

  if (method === "POST" && pathname === "/api/project/runs/prune") {
    if (!isProjectInitialized(base)) {
      return jsonResponse({ result: { deletedFiles: 0, freedBytes: 0, scannedRuns: 0 } });
    }
    const body = await readBody(req);
    const retentionDays =
      typeof body.retentionDays === "number" && Number.isFinite(body.retentionDays)
        ? Math.max(0, Math.floor(body.retentionDays))
        : 30;
    const activeRunIds = new Set(deps.executor.getActiveRuns(base).map((r) => r.id));
    const result = pruneProjectTraces(base, retentionDays, activeRunIds);
    deps.broadcastUi({ type: "workbench.updated", reason: "runs.pruned", root: base, at: Date.now() });
    return jsonResponse({ result });
  }


  if (method === "GET" && pathname === "/api/github/status") {
    const status = getProjectStatus(base);
    const envStatus = await inspectGitHubEnvironment(base, status.project?.github, deps.githubDeps);
    return jsonResponse(envStatus);
  }

  if (method === "GET" && pathname === "/api/gitee/status") {
    const status = getProjectStatus(base);
    const envStatus = await inspectGiteeEnvironment(base, status.project?.gitee, resolveGiteeToken(), deps.giteeDeps);
    return jsonResponse(envStatus);
  }

  if (method === "GET" && pathname === "/api/gitee/issues") {
    const token = resolveGiteeToken();
    if (!token) {
      throw new WorkbenchError("invalid_input", "尚未配置 Gitee 私人令牌 (Access Token)，请先在「工作台设置 -> 全局设置」中填写", {
        messageKey: "gitee.reasonTokenMissing",
      });
    }
    const status = getProjectStatus(base);
    const remoteRepo = status.project?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(await resolveRemoteUrl(base));
    const enterprise =
      url.searchParams.get("enterprise")?.trim() ||
      status.project?.gitee?.enterprise ||
      extractGiteeOwner(remoteRepo);
    const rawFilter = url.searchParams.get("filter");
    const filter: GiteeIssueFilter =
      rawFilter === "assigned" || rawFilter === "created" || rawFilter === "all" ? rawFilter : "all";
    const rawState = url.searchParams.get("state");
    const state =
      rawState === "open" || rawState === "progressing" || rawState === "closed" || rawState === "all"
        ? rawState
        : "active";
    const search = url.searchParams.get("q") ?? undefined;
    const result = await listGiteeMyIssues(
      { token, enterprise, filter, state, search },
      deps.giteeDeps,
    );
    const existingReqs = isProjectInitialized(base)
      ? listRequirements(base, { scope: "all" })
      : [];
    const importedByIdent = new Map<string, string>();
    for (const reqItem of existingReqs) {
      const num = reqItem.github?.issue?.number;
      if (typeof num === "string" && num.trim()) {
        importedByIdent.set(num.trim().toUpperCase(), reqItem.id);
      }
    }
    return jsonResponse({
      account: result.account,
      enterprise: result.enterprise,
      items: result.items.map((item) => ({
        ...item,
        importedRequirementId: importedByIdent.get(item.ident.toUpperCase()) ?? null,
      })),
    });
  }

  if (method === "POST" && pathname === "/api/project/init") {
    const body = await readBody(req);
    let outputLanguage: OutputLanguage | undefined;
    if (body.outputLanguage !== undefined && body.outputLanguage !== "inherit") {
      outputLanguage = normalizeOutputLanguage(body.outputLanguage);
      if (!outputLanguage) {
        throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
      }
    }
    const routing = isRecord(body.routing)
      ? normalizeRoutingConfig(body.routing)
      : buildInitialProjectRouting(await deps.executor.getHarnesses(false));
    const project = await initProject(base, {
      name: typeof body.name === "string" ? body.name : undefined,
      privacyMode: body.privacyMode === "tracked" ? "tracked" : "local",
      ...(outputLanguage ? { outputLanguage } : {}),
      routing,
    });
    deps.ensureWatcherFor(base);
    deps.broadcastUi({ type: "workbench.updated", reason: "project.init", root: base, at: Date.now() });
    return jsonResponse({ initialized: true, project }, 201);
  }

  return null;
}
