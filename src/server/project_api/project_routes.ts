import {
  detectWorktreeFileOverlaps,
  discoverProjectSkills,
  getProjectStatus,
  initProject,
  recycleIdleCleanWorktrees,
  updateProjectConfig,
  type WorktreeFileOverlap,
} from "../../core/engine.ts";
import { readCurrentGitBranch, resolveDefaultBaseBranch } from "../../core/git.ts";
import { normalizeOutputLanguage } from "../../core/language.ts";
import { type PrivacyMode, type ProjectAutomationConfig, type ProjectChecksConfig, type ProjectGitHubConfig, type ProjectGiteeConfig, type ProjectWorktreeConfig } from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

const OVERLAP_CACHE_TTL_MS = 2_500;
const overlapCache = new Map<string, { at: number; overlaps: Record<string, WorktreeFileOverlap[]> }>();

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
    const currentBranch = await readCurrentGitBranch(base);
    const configuredDefaultBranch =
      status.project?.github?.defaultBaseBranch?.trim() ||
      status.project?.gitee?.defaultBaseBranch?.trim() ||
      null;
    const defaultBranch =
      configuredDefaultBranch ||
      (await resolveDefaultBaseBranch(base)) ||
      currentBranch;
    return jsonResponse({
      ...status,
      currentBranch,
      defaultBranch,
      skills,
      activeRuns: ctx.executor.listActiveRuns(base),
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  if (method === "POST" && pathname === "/api/project/init") {
    const body = await readBody<{
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: string;
    }>(req);
    const project = await initProject(base, {
      name: body.name,
      privacyMode: body.privacyMode === "tracked" ? "tracked" : "local",
      outputLanguage: normalizeOutputLanguage(body.outputLanguage),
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
      automation?: Partial<ProjectAutomationConfig>;
      checks?: ProjectChecksConfig;
      github?: ProjectGitHubConfig | null;
      gitee?: ProjectGiteeConfig | null;
      worktree?: Partial<ProjectWorktreeConfig>;
    }>(req);
    const project = await updateProjectConfig(base, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.privacyMode !== undefined ? { privacyMode: body.privacyMode } : {}),
      ...(body.outputLanguage === null
        ? { outputLanguage: null }
        : body.outputLanguage !== undefined
          ? { outputLanguage: normalizeOutputLanguage(body.outputLanguage) }
          : {}),
      ...(body.automation !== undefined ? { automation: body.automation } : {}),
      ...(body.checks !== undefined ? { checks: body.checks } : {}),
      ...(body.github !== undefined ? { github: body.github } : {}),
      ...(body.gitee !== undefined ? { gitee: body.gitee } : {}),
      ...(body.worktree !== undefined ? { worktree: body.worktree } : {}),
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ project });
  }

  if (method === "GET" && pathname === "/api/skills") {
    return jsonResponse({ skills: discoverProjectSkills(base) });
  }

  if (method === "GET" && pathname === "/api/worktrees/overlaps") {
    const cached = overlapCache.get(base);
    const now = Date.now();
    if (cached && now - cached.at < OVERLAP_CACHE_TTL_MS) {
      return jsonResponse({ overlaps: cached.overlaps });
    }
    const overlaps = await detectWorktreeFileOverlaps(base);
    overlapCache.set(base, { at: now, overlaps });
    return jsonResponse({ overlaps });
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
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  return null;
}
