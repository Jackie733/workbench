import * as fs from "node:fs";
import * as path from "node:path";
import { stageUpload } from "../core/attachments.ts";
import { getProjectStatus, initProject, isProjectInitialized, updateProjectConfig } from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import { MAX_ATTACHMENT_TOTAL_BYTES, type PrivacyMode } from "../core/types.ts";
import type { HubExecutor } from "../hub/executor.ts";
import {
  browseDirectory,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  setActiveHubProject,
  updateHubPreferences,
  updateHubProject,
  updateHubProjectMeta,
} from "../hub/registry.ts";
import { buildInitialProjectRouting, normalizeRoutingConfig } from "../hub/routing.ts";
import { clearModelCooldown, summarizeTelemetry } from "../hub/telemetry.ts";
import { type HubConfig, type RoutingConfig } from "../hub/types.ts";
import { buildLocalProjectSnapshot, jsonResponse, readBody, type LocalProjectSnapshot } from "./project_api.ts";

export const findProjectId = (cfg: HubConfig, root: string): string | undefined =>
  cfg.projects.find((project) => project.root === root)?.id;

interface HubApiContext {
  defaultRoot: string;
  hubMode: boolean;
  executor: HubExecutor;
  reloadWebBundle: (opts?: { manual?: boolean; broadcast?: boolean }) => Promise<{ reloaded: boolean }>;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  closeWatcherFor?: (projectRoot: string) => void;
  stopProjectPreviews?: (projectRoot: string) => void;
  handleProjectApi: (req: Request, url: URL, root: string) => Promise<Response | null>;
}

interface CachedProjectSnapshot {
  snapshot: LocalProjectSnapshot;
  at: number;
}

const PROJECT_SNAPSHOT_TTL_MS = 3_000;

export function createHubApiHandler(context: HubApiContext) {
  const {
    defaultRoot,
    hubMode,
    executor,
    reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews,
    handleProjectApi,
  } = context;

  const resolveRequestTarget = (
    req: Request,
    url: URL,
    allowEmpty = false,
  ): { root: string; projectId: string | null } | null => {
    const param = url.searchParams.get("project") ?? req.headers.get("x-workbench-project");
    if (param) {
      const cfg = readHubConfig();
      const byId = cfg.projects.find((p) => p.id === param);
      if (byId) return { root: byId.root, projectId: byId.id };
      if (!hubMode && param === "default") return { root: defaultRoot, projectId: null };
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", `未找到目标项目: ${param}`);
    }
    if (hubMode) {
      const cfg = readHubConfig();
      const active = cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0];
      if (active) return { root: active.root, projectId: active.id };
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", "当前 Hub 尚未纳管任何项目，请先添加本地项目");
    }
    return { root: defaultRoot, projectId: null };
  };

  const projectSnapshotCache = new Map<string, CachedProjectSnapshot>();
  let statsRefresh: Promise<void> | null = null;
  let statsRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const buildHubProjectsFast = (cfg: HubConfig) => {
    if (!hubMode) return [];
    const activeRuns = executor.listActiveRuns();
    const localRunCounts = new Map<string, number>();
    for (const run of activeRuns) {
      localRunCounts.set(run.root, (localRunCounts.get(run.root) ?? 0) + 1);
    }
    const approvals = executor.listPendingApprovals();
    const approvalCounts = new Map<string, number>();
    for (const item of approvals) {
      approvalCounts.set(item.root, (approvalCounts.get(item.root) ?? 0) + 1);
    }
    return cfg.projects.map((entry) => {
      const snap = projectSnapshotCache.get(entry.root)?.snapshot ?? buildLocalProjectSnapshot(entry.root, executor);
      projectSnapshotCache.set(entry.root, { snapshot: snap, at: Date.now() });
      return {
        ...entry,
        initialized: snap.initialized,
        isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
        openCount: snap.openCount,
        attentionCount: snap.attentionCount,
        runningCount: localRunCounts.get(entry.root) ?? 0,
        waitingApprovalCount: approvalCounts.get(entry.root) ?? 0,
        routing: snap.routing,
      };
    });
  };

  const buildHubProjectsSnapshot = (opts: { forceRefresh?: boolean } = {}) => {
    const cfg = readHubConfig();
    if (!hubMode) return { cfg, projects: [] };
    if (opts.forceRefresh) {
      for (const entry of cfg.projects) {
        try {
          projectSnapshotCache.set(entry.root, {
            snapshot: buildLocalProjectSnapshot(entry.root, executor),
            at: Date.now(),
          });
        } catch {
          // Ignore individual project refresh error.
        }
      }
    } else {
      const now = Date.now();
      for (const entry of cfg.projects) {
        const cached = projectSnapshotCache.get(entry.root);
        if (!cached || now - cached.at > PROJECT_SNAPSHOT_TTL_MS) {
          try {
            projectSnapshotCache.set(entry.root, {
              snapshot: buildLocalProjectSnapshot(entry.root, executor),
              at: now,
            });
          } catch {
            // Ignore.
          }
        }
      }
    }
    return { cfg, projects: buildHubProjectsFast(cfg) };
  };

  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/health") {
      return jsonResponse({ ok: true, root: defaultRoot, serverPid: process.pid, hubMode, schemaVersion: 7 });
    }

    if (method === "POST" && pathname === "/api/uploads") {
      const contentLength = Number(req.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new WorkbenchError(
          "payload_too_large",
          `附件上传内容超过 ${Math.round(MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024))} MB 上限`,
        );
      }
      const contentType = req.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("multipart/form-data")) {
        throw new WorkbenchError("invalid_input", "附件上传必须使用 multipart/form-data");
      }
      const form = await req.formData();
      const files = form.getAll("files").filter((v): v is File => typeof v !== "string");
      if (files.length === 0) {
        throw new WorkbenchError("invalid_input", "请选择至少一个附件文件");
      }
      const inputs = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          bytes: Buffer.from(await file.arrayBuffer()),
        })),
      );
      const attachments = stageUpload(inputs);
      return jsonResponse({ attachments }, 201);
    }

    if (method === "GET" && pathname === "/api/hub/state") {
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: url.searchParams.get("stats") === "1" });
      const harnesses = await executor.getHarnesses(false);
      const telemetry = summarizeTelemetry();
      const activeId = hubMode ? (cfg.activeProjectId ?? projects[0]?.id ?? null) : null;
      const activeProj = activeId ? projects.find((p) => p.id === activeId) : undefined;
      const activeRuns = executor.listActiveRuns().map((run) => ({
        ...run,
        projectId: findProjectId(cfg, run.root),
      }));
      let activeRouting: RoutingConfig | null = null;
      if (hubMode) {
        activeRouting = activeProj?.routing ?? null;
      } else {
        const localStatus = getProjectStatus(defaultRoot);
        if (localStatus.initialized && localStatus.project?.routing) {
          activeRouting = normalizeRoutingConfig(localStatus.project.routing);
        }
      }

      return jsonResponse({
        hubMode,
        activeProjectId: activeId,
        projects: hubMode ? projects : [],
        harnesses,
        routing: activeRouting,
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        activeRuns,
        pendingApprovals: executor.listPendingApprovals().map((item) => ({
          ...item,
          projectId: findProjectId(cfg, item.root),
        })),
        pendingElicitations: executor.listPendingElicitations().map((item) => ({
          ...item,
          projectId: findProjectId(cfg, item.root),
        })),
        cooldownCount: telemetry.activeCooldowns.length,
      });
    }

    if (method === "PUT" && pathname === "/api/hub/preferences") {
      const body = await readBody(req);
      const outputLanguage = body.outputLanguage !== undefined ? normalizeOutputLanguage(body.outputLanguage) : undefined;
      if (body.outputLanguage !== undefined && !outputLanguage) {
        throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
      }
      const cfg = updateHubPreferences({ outputLanguage });
      broadcastUi({ type: "hub.updated", reason: "preferences.updated", at: Date.now() });
      return jsonResponse({ outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE });
    }

    if (method === "POST" && pathname === "/api/hub/projects") {
      const body = await readBody(req);
      const rawRoot = typeof body.root === "string" ? body.root : "";
      const initPrivacy = body.initPrivacy === "local" || body.initPrivacy === "tracked" ? (body.initPrivacy as PrivacyMode) : "local";

      const { project } = registerHubProject(rawRoot, {
        name: typeof body.name === "string" ? body.name : undefined,
        activate: body.activate !== false,
      });
      if (!getProjectStatus(project.root).initialized) {
        const harnesses = await executor.getHarnesses(false);
        await initProject(project.root, {
          name: project.name,
          privacyMode: initPrivacy,
          routing: buildInitialProjectRouting(harnesses),
        });
      }
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.added", projectId: project.id, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects }, 201);
    }

    const hubActivateMatch = /^\/api\/hub\/projects\/([^/]+)\/activate$/.exec(pathname);
    if (method === "POST" && hubActivateMatch) {
      const projectId = decodeURIComponent(hubActivateMatch[1]!);
      const { project } = setActiveHubProject(projectId);
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: project.id, at: project.lastOpenedAt });
      const { cfg, projects } = buildHubProjectsSnapshot();
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "POST" && pathname === "/api/hub/projects/meta") {
      const body = await readBody(req);
      const id = typeof body.projectId === "string" ? body.projectId.trim() : "";
      if (!id || typeof body.pinned !== "boolean") {
        throw new WorkbenchError("invalid_input", "请提供 projectId 与 pinned 字段");
      }
      updateHubProjectMeta(id, { pinned: body.pinned });
      broadcastUi({ type: "hub.updated", reason: "project.meta", projectId: id, at: Date.now() });
      return jsonResponse({ ok: true });
    }

    const hubProjectMatch = /^\/api\/hub\/projects\/([^/]+)$/.exec(pathname);
    if (method === "PATCH" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const body = await readBody(req);
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new WorkbenchError("not_found", `未找到已注册的项目: ${projectId}`);
      if (typeof body.root === "string") {
        const candidateRoot = canonicalRoot(body.root.trim());
        if (candidateRoot !== existing.root && executor.listActiveRuns(existing.root).length > 0) {
          throw new WorkbenchError("invalid_transition", "该项目有正在运行的任务，请先停止后再修改目录路径");
        }
      }
      const { project, previousRoot } = updateHubProject(projectId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.root === "string" ? { root: body.root } : {}),
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      });
      const rootChanged = project.root !== previousRoot;
      if (rootChanged) {
        stopProjectPreviews?.(previousRoot);
        closeWatcherFor?.(previousRoot);
        projectSnapshotCache.delete(previousRoot);
        projectSnapshotCache.delete(project.root);
        ensureWatcherFor(project.root);
      }
      if (typeof body.name === "string" && isProjectInitialized(project.root)) {
        await updateProjectConfig(project.root, { name: project.name });
      }
      broadcastUi({ type: "hub.updated", reason: "project.updated", projectId: project.id, rootChanged, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, rootChanged, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "DELETE" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new WorkbenchError("not_found", `未找到已注册的项目: ${projectId}`);
      if (executor.listActiveRuns(existing.root).length > 0) {
        throw new WorkbenchError("invalid_transition", "该项目有正在运行的任务，请先停止后再移除");
      }
      stopProjectPreviews?.(existing.root);
      closeWatcherFor?.(existing.root);
      projectSnapshotCache.delete(existing.root);
      const cfg = removeHubProject(projectId);
      broadcastUi({ type: "hub.updated", reason: "project.removed", projectId, at: Date.now() });
      return jsonResponse({ activeProjectId: cfg.activeProjectId, projects: buildHubProjectsSnapshot().projects });
    }

    if (method === "GET" && pathname === "/api/fs/browse") {
      return jsonResponse(browseDirectory(url.searchParams.get("path") ?? undefined));
    }

    if (method === "GET" && pathname === "/api/hub/harnesses") {
      return jsonResponse({ harnesses: await executor.getHarnesses(false) });
    }

    if (method === "POST" && pathname === "/api/hub/harnesses/refresh") {
      return jsonResponse({ harnesses: await executor.getHarnesses(true) });
    }

    if (method === "POST" && pathname === "/api/hub/telemetry/clear-cooldown") {
      const body = await readBody(req);
      clearModelCooldown(
        typeof body.harness === "string" ? body.harness : undefined,
        typeof body.model === "string" ? body.model : undefined,
      );
      broadcastUi({ type: "hub.updated", reason: "telemetry.cleared", at: Date.now() });
      return jsonResponse({ telemetry: summarizeTelemetry() });
    }

    if (method === "POST" && pathname === "/api/hub/reload-web") {
      const res = await reloadWebBundle({ manual: true });
      return jsonResponse({ ok: true, ...res });
    }

    if (method === "GET" && pathname === "/api/runs/approvals") {
      const cfg = hubMode ? readHubConfig() : null;
      const approvals = executor.listPendingApprovals().map((item) => ({
        ...item,
        ...(cfg ? { projectId: findProjectId(cfg, item.root) } : {}),
      }));
      return jsonResponse({ approvals });
    }

    if (method === "GET" && pathname === "/api/runs/elicitations") {
      const cfg = hubMode ? readHubConfig() : null;
      const elicitations = executor.listPendingElicitations().map((item) => ({
        ...item,
        ...(cfg ? { projectId: findProjectId(cfg, item.root) } : {}),
      }));
      return jsonResponse({ elicitations });
    }

    // Project-scoped routes (?project=<id> or default)
    const target = resolveRequestTarget(req, url)!;
    const handled = await handleProjectApi(req, url, target.root);
    if (handled) return handled;

    return jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${pathname}` } }, 404);
  };

  return Object.assign(handleApi, {
    stop() {
      stopped = true;
      void statsRefresh;
      clearTimeout(statsRefreshTimer);
      statsRefreshTimer = undefined;
    },
  });
}
