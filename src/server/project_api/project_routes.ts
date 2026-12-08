import {
  discoverProjectSkills,
  getProjectStatus,
  initProject,
  recycleIdleCleanWorktrees,
  updateProjectConfig,
} from "../../core/engine.ts";
import { normalizeOutputLanguage } from "../../core/language.ts";
import { type HarnessId, type PrivacyMode, type ProjectAutomationConfig, type ProjectChecksConfig, type ProjectGitHubConfig, type ProjectGiteeConfig, type ProjectWorktreeConfig } from "../../core/types.ts";
import { isLegacyReviewerRouting } from "../../core/validate.ts";
import { buildInitialProjectRouting } from "../../hub/routing.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

export async function handleProjectRoutes(
  req: Request,
  _url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  if (method === "GET" && pathname === "/api/project") {
    const status = getProjectStatus(base);
    const skills = status.initialized ? discoverProjectSkills(base) : [];
    return jsonResponse({
      ...status,
      skills,
      activeRuns: ctx.executor.listActiveRuns(base),
      pendingApprovals: ctx.executor.listPendingApprovals(base),
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  if (method === "POST" && pathname === "/api/project/init") {
    const body = await readBody<{
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: string;
      routing?: unknown;
    }>(req);
    const routing = body.routing ?? buildInitialProjectRouting(await ctx.executor.getHarnesses());
    const project = await initProject(base, {
      name: body.name,
      privacyMode: body.privacyMode === "tracked" ? "tracked" : "local",
      outputLanguage: normalizeOutputLanguage(body.outputLanguage),
      routing,
    });
    ctx.ensureWatcherFor?.(base);
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ project }, 201);
  }

  if (method === "PATCH" && pathname === "/api/project") {
    const body = await readBody<{
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: string | null;
      routing?: unknown;
      automation?: Partial<ProjectAutomationConfig>;
      checks?: ProjectChecksConfig;
      github?: ProjectGitHubConfig | null;
      gitee?: ProjectGiteeConfig | null;
      worktree?: Partial<ProjectWorktreeConfig>;
    }>(req);
    let freshInstalledHarnesses: Set<HarnessId> | undefined;
    if (isLegacyReviewerRouting(body.routing)) {
      // A cached result cannot authorize discarding a submitted legacy fallback list.
      const harnesses = await ctx.executor.getHarnesses(true);
      freshInstalledHarnesses = new Set();
      for (const harness of harnesses) {
        if (harness.installed) freshInstalledHarnesses.add(harness.id);
      }
    }
    const project = await updateProjectConfig(
      base,
      {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.privacyMode !== undefined ? { privacyMode: body.privacyMode } : {}),
        ...(body.outputLanguage === null
          ? { outputLanguage: null }
          : body.outputLanguage !== undefined
            ? { outputLanguage: normalizeOutputLanguage(body.outputLanguage) }
            : {}),
        ...(body.routing !== undefined ? { routing: body.routing } : {}),
        ...(body.automation !== undefined ? { automation: body.automation } : {}),
        ...(body.checks !== undefined ? { checks: body.checks } : {}),
        ...(body.github !== undefined ? { github: body.github } : {}),
        ...(body.gitee !== undefined ? { gitee: body.gitee } : {}),
        ...(body.worktree !== undefined ? { worktree: body.worktree } : {}),
      },
      { freshInstalledHarnesses },
    );
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ project });
  }

  if (method === "GET" && pathname === "/api/skills") {
    return jsonResponse({ skills: discoverProjectSkills(base) });
  }

  if (method === "POST" && pathname === "/api/worktrees/recycle") {
    const body = await readBody<{ idleHours?: number }>(req);
    const activeIds = ctx.executor.getActiveTaskIdsForRoot(base);
    const recycled = await recycleIdleCleanWorktrees(base, {
      activeTaskIds: activeIds,
      overrideIdleHours: typeof body.idleHours === "number" ? body.idleHours : 0,
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ recycled });
  }

  if (method === "GET" && pathname === "/api/runs/active") {
    return jsonResponse({
      runs: ctx.executor.listActiveRuns(base),
      pendingApprovals: ctx.executor.listPendingApprovals(base),
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  return null;
}
