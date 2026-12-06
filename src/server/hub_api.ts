import * as fs from "node:fs";
import * as path from "node:path";
import { stageUpload } from "../core/attachments.ts";
import { getProjectStatus, initProject, pruneProjectTraces, updateProjectConfig } from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import { isProjectInitialized } from "../core/store.ts";
import {
  AGENT_ACTIONS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  WORKBENCH_DIR,
  type AgentAction,
  type AgentRunRecord,
  type PrivacyMode,
  type RunBillingMode,
} from "../core/types.ts";
import { isRecord } from "../core/validate.ts";
import type { HubExecutor } from "../hub/executor.ts";
import { queryHubInsights, type InsightsQueryFilter } from "../hub/ledger.ts";
import { enrichAgentRunRecord, QUOTA_POOL_LABELS } from "../hub/pricing.ts";
import {
  browseDirectory,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  setActiveHubProject,
  updateHubObservability,
  updateHubPreferences,
  updateHubProject,
  updateHubProjectMeta,
} from "../hub/registry.ts";
import { buildInitialProjectRouting, normalizeRoutingConfig } from "../hub/routing.ts";
import { clearModelCooldown, readModelTelemetry, summarizeTelemetry } from "../hub/telemetry.ts";
import {
  type HubConfig,
  type HubObservabilityConfig,
  type ModelPriceOverride,
  type RoutingConfig,
} from "../hub/types.ts";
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
      if (byId) {
        return { root: byId.root, projectId: byId.id };
      }
      if (!hubMode && param === "default") {
        return { root: defaultRoot, projectId: null };
      }
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", `未找到目标项目: ${param}`);
    }
    if (hubMode) {
      const cfg = readHubConfig();
      const active = cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0];
      if (active) {
        return { root: active.root, projectId: active.id };
      }
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", "当前 Hub 尚未纳管任何项目，请先添加本地项目");
    }
    return { root: defaultRoot, projectId: null };
  };

  const projectSnapshotCache = new Map<string, CachedProjectSnapshot>();
  let statsRefresh: Promise<void> | null = null;
  let statsRefreshCooldownUntil = 0;
  let statsSignature = "";
  let statsRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let statsRefreshRequested = false;
  let stopped = false;

  const buildHubProjectsFast = (cfg: HubConfig) => {
    if (!hubMode) return [];
    const localRunCounts = new Map<string, number>();
    for (const run of executor.getActiveRuns()) {
      if (!run.root) continue;
      localRunCounts.set(run.root, (localRunCounts.get(run.root) ?? 0) + 1);
    }
    return cfg.projects.map((entry) => {
      const cached = projectSnapshotCache.get(entry.root)?.snapshot;
      let initialized = false;
      let routing: RoutingConfig | null = cached?.routing ?? null;
      let projectError: { code: string; message: string } | undefined;
      try {
        const status = getProjectStatus(entry.root);
        initialized = status.initialized;
        routing = status.project?.routing ? normalizeRoutingConfig(status.project.routing) : (cached?.routing ?? null);
      } catch (error) {
        try {
          initialized = isProjectInitialized(entry.root);
        } catch {
          initialized = false;
        }
        projectError = {
          code: error instanceof WorkbenchError ? error.code : "execution_failed",
          message: error instanceof Error ? error.message : String(error),
        };
        console.warn(`[workbench] 读取项目状态失败 ${entry.root}: ${projectError.message}`);
      }
      return {
        ...entry,
        initialized,
        isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
        activeCount: cached?.activeCount ?? 0,
        decisionCount: cached?.decisionCount ?? 0,
        runningCount: localRunCounts.get(entry.root) ?? 0,
        waitingApprovalCount: executor.getWaitingApprovalCountByRoot(entry.root),
        routing,
        ...(projectError ? { projectError } : {}),
        ...(cached ? {} : { statsPending: true }),
      };
    });
  };

  const projectStatsSignature = (projects: Array<{
    id: string;
    initialized: boolean;
    isGitRepo: boolean;
    activeCount: number;
    decisionCount: number;
    routing?: unknown;
    projectError?: { code: string; message: string };
  }>) =>
    JSON.stringify(
      projects.map((p) => [
        p.id,
        p.initialized,
        p.isGitRepo,
        p.activeCount,
        p.decisionCount,
        p.routing ?? null,
        p.projectError ?? null,
      ]),
    );

  const buildHubProjectsSnapshot = async (opts: { stats: boolean }) => {
    const cfg = readHubConfig();
    if (!hubMode) {
      return { cfg, projects: [] };
    }
    if (!opts.stats) {
      return { cfg, projects: buildHubProjectsFast(cfg) };
    }

    // 刷新请求代表磁盘数据可能已变化：必须重建全部项目，不能按缓存年龄跳过，
    // 否则时间上仍“新鲜”但内容已过期的快照会继续返回旧计数。
    await Promise.all(
      cfg.projects.map(async (entry) => {
        try {
          const snapshot = await buildLocalProjectSnapshot(entry.root, executor);
          projectSnapshotCache.set(entry.root, { snapshot, at: Date.now() });
        } catch (error) {
          console.warn(
            `[workbench] 项目统计刷新失败 ${entry.root}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
    return { cfg, projects: buildHubProjectsFast(cfg) };
  };

  /** Refreshes display-only project counts after the fast Hub response, then notifies clients. */
  const scheduleProjectStatsRefresh = (): void => {
    if (stopped || !hubMode || !statsRefreshRequested || statsRefresh) return;
    const cfg = readHubConfig();
    let refreshAt = Infinity;
    for (const entry of cfg.projects) {
      const cached = projectSnapshotCache.get(entry.root);
      refreshAt = Math.min(refreshAt, cached ? cached.at + PROJECT_SNAPSHOT_TTL_MS + 1 : 0);
    }
    clearTimeout(statsRefreshTimer);
    statsRefreshTimer = undefined;
    if (refreshAt === Infinity) {
      statsRefreshRequested = false;
      return;
    }
    const delay = Math.max(refreshAt, statsRefreshCooldownUntil) - Date.now();
    if (delay > 0) {
      statsRefreshTimer = setTimeout(() => {
        statsRefreshTimer = undefined;
        scheduleProjectStatsRefresh();
      }, delay);
      statsRefreshTimer.unref();
      return;
    }
    statsRefreshRequested = false;
    statsRefresh = (async () => {
      try {
        const { projects } = await buildHubProjectsSnapshot({ stats: true });
        const signature = projectStatsSignature(projects);
        if (!stopped && signature !== statsSignature) {
          statsSignature = signature;
          broadcastUi({ type: "hub.updated", reason: "projects.stats", at: Date.now() });
        }
      } catch (error) {
        statsRefreshCooldownUntil = Date.now() + 10_000;
        console.warn(
          `[workbench] 后台项目统计刷新失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        statsRefreshCooldownUntil = Math.max(statsRefreshCooldownUntil, Date.now() + 2_000);
        statsRefresh = null;
        scheduleProjectStatsRefresh();
      }
    })();
  };

  const requestProjectStatsRefresh = (): void => {
    statsRefreshRequested = true;
    scheduleProjectStatsRefresh();
  };


  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/health") {
      return jsonResponse({ ok: true, root: defaultRoot, serverPid: process.pid, hubMode });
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
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        throw new WorkbenchError("invalid_input", "无法解析上传内容");
      }
      const rawFiles = form.getAll("files");
      const files = rawFiles.filter((v): v is File => typeof v !== "string");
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

    // --- Hub & Global Discovery/Routing Routes ---
    if (method === "GET" && pathname === "/api/hub/state") {
      const wantsStats = url.searchParams.get("stats") !== "0";
      const [{ cfg, projects }, localHarnesses] = await Promise.all([
        buildHubProjectsSnapshot({ stats: wantsStats }),
        executor.getHarnesses(false, false),
      ]);
      if (wantsStats) {
        statsSignature = projectStatsSignature(projects);
      } else {
        requestProjectStatsRefresh();
      }
      const telemetry = summarizeTelemetry();
      const activeId = hubMode ? (cfg.activeProjectId ?? projects[0]?.id ?? null) : null;
      const activeProj = activeId ? projects.find((p) => p.id === activeId) : undefined;
      const activeRuns = executor.getActiveRuns().map((run) => ({
        ...enrichAgentRunRecord(run, undefined, { harnesses: localHarnesses, observability: cfg.observability }),
        projectId: run.root ? findProjectId(cfg, run.root) : undefined,
      }));
      let activeRouting: RoutingConfig | null = null;
      if (hubMode) {
        activeRouting = activeProj?.routing ?? null;
      } else {
        try {
          const localStatus = getProjectStatus(defaultRoot);
          if (localStatus.initialized && localStatus.project?.routing) {
            activeRouting = normalizeRoutingConfig(localStatus.project.routing);
          }
        } catch {
          activeRouting = null;
        }
      }

      return jsonResponse({
        hubMode,
        activeProjectId: activeId,
        projects: hubMode ? projects : [],
        harnesses: localHarnesses,
        routing: activeRouting,
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        activeRuns,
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
      return jsonResponse({
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
      });
    }

    if (method === "POST" && pathname === "/api/hub/projects") {
      const body = await readBody(req);
      const rawRoot = typeof body.root === "string" ? body.root : "";
      const initPrivacy = body.initPrivacy === "local" || body.initPrivacy === "tracked" ? (body.initPrivacy as PrivacyMode) : undefined;

      const { project } = registerHubProject(rawRoot, {
        name: typeof body.name === "string" ? body.name : undefined,
        activate: body.activate !== false,
      });
      if (initPrivacy && !getProjectStatus(project.root).initialized) {
        const harnesses = await executor.getHarnesses(false);
        await initProject(project.root, {
          name: project.name,
          privacyMode: initPrivacy,
          routing: buildInitialProjectRouting(harnesses),
        });
      }
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.added", projectId: project.id, at: Date.now() });
      const { cfg, projects } = await buildHubProjectsSnapshot({ stats: false });
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects }, 201);
    }

    const hubActivateMatch = /^\/api\/hub\/projects\/([^/]+)\/activate$/.exec(pathname);
    if (method === "POST" && hubActivateMatch) {
      const projectId = decodeURIComponent(hubActivateMatch[1]!);
      const { project } = setActiveHubProject(projectId);
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: project.id, at: project.lastOpenedAt });
      if (url.searchParams.get("summary") === "0") {
        return jsonResponse({ project, activeProjectId: project.id });
      }
      const { cfg, projects } = await buildHubProjectsSnapshot({ stats: false });
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "POST" && pathname === "/api/hub/projects/meta") {
      const body = await readBody(req);
      const id = typeof body.projectId === "string" ? body.projectId.trim() : "";
      if (!id) throw new WorkbenchError("invalid_input", "projectId 不能为空");
      if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
        throw new WorkbenchError("invalid_input", "pinned 必须是布尔值");
      }
      if (body.pinned === undefined) {
        throw new WorkbenchError("invalid_input", "请提供 pinned 字段");
      }
      const pinned = body.pinned as boolean;
      updateHubProjectMeta(id, { pinned });
      broadcastUi({ type: "hub.updated", reason: "project.meta", projectId: id, at: Date.now() });
      return jsonResponse({ ok: true });
    }

    const hubProjectMatch = /^\/api\/hub\/projects\/([^/]+)$/.exec(pathname);
    if (method === "PATCH" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const body = await readBody(req);
      const hasName = body.name !== undefined;
      const hasRoot = body.root !== undefined;
      const hasPinned = body.pinned !== undefined;
      if (!hasName && !hasRoot && !hasPinned) {
        throw new WorkbenchError("invalid_input", "请提供要修改的项目字段（name、root 或 pinned）");
      }
      if (hasName && typeof body.name !== "string") {
        throw new WorkbenchError("invalid_input", "项目名称必须是字符串");
      }
      if (hasRoot && typeof body.root !== "string") {
        throw new WorkbenchError("invalid_input", "项目目录路径必须是字符串");
      }
      if (hasPinned && typeof body.pinned !== "boolean") {
        throw new WorkbenchError("invalid_input", "pinned 必须是布尔值");
      }

      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) {
        throw new WorkbenchError("not_found", `未找到已注册的项目: ${projectId}`);
      }

      if (typeof body.root === "string") {
        const candidateRoot = canonicalRoot(body.root.trim());
        if (candidateRoot !== existing.root && executor.getActiveRuns(existing.root).length > 0) {
          throw new WorkbenchError("invalid_transition", "该项目当前有正在执行的 Agent 任务，请先停止后再修改目录路径", {
            messageKey: "projectManage.errRunningCannotChangePath",
          });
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

      broadcastUi({
        type: "hub.updated",
        reason: "project.updated",
        projectId: project.id,
        rootChanged,
        at: Date.now(),
      });
      const { cfg, projects } = await buildHubProjectsSnapshot({ stats: false });
      return jsonResponse({ project, rootChanged, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "DELETE" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) {
        throw new WorkbenchError("not_found", `未找到已注册的项目: ${projectId}`);
      }
      if (executor.getActiveRuns(existing.root).length > 0) {
        throw new WorkbenchError("invalid_transition", "该项目当前有正在执行的 Agent 任务，请先停止后再移除项目", {
          messageKey: "projectManage.errRunningCannotRemove",
        });
      }
      stopProjectPreviews?.(existing.root);
      closeWatcherFor?.(existing.root);
      projectSnapshotCache.delete(existing.root);
      const cfg = removeHubProject(projectId);
      broadcastUi({ type: "hub.updated", reason: "project.removed", projectId, at: Date.now() });
      return jsonResponse({ activeProjectId: cfg.activeProjectId, projects: (await buildHubProjectsSnapshot({ stats: false })).projects });
    }

    if (method === "GET" && pathname === "/api/fs/browse") {
      return jsonResponse(browseDirectory(url.searchParams.get("path") ?? undefined));
    }

    if (method === "GET" && pathname === "/api/hub/harnesses") {
      const harnesses = await executor.getHarnesses(false);
      return jsonResponse({ harnesses });
    }

    if (method === "POST" && pathname === "/api/hub/harnesses/refresh") {
      const harnesses = await executor.getHarnesses(true);
      return jsonResponse({ harnesses });
    }

    if (method === "POST" && pathname === "/api/hub/telemetry/clear-cooldown") {
      const body = await readBody(req);
      const harness = typeof body.harness === "string" ? body.harness : undefined;
      const model = typeof body.model === "string" ? body.model : undefined;
      clearModelCooldown(harness, model);
      broadcastUi({ type: "hub.updated", reason: "telemetry.cleared", at: Date.now() });
      return jsonResponse({ telemetry: summarizeTelemetry() });
    }

    if (method === "GET" && pathname === "/api/hub/insights") {
      const daysRaw = url.searchParams.get("days");
      const parsedDays = daysRaw !== null ? Number(daysRaw) : 7;
      const days = parsedDays === 0 ? 0 : parsedDays === 30 ? 30 : 7;
      const projectIdParam = url.searchParams.get("projectId")?.trim() || undefined;
      const quotaPoolParam = url.searchParams.get("quotaPool")?.trim() || undefined;
      const harnessParam = url.searchParams.get("harness")?.trim() || undefined;
      const actionRaw = url.searchParams.get("action")?.trim() || undefined;
      const actionParam =
        actionRaw && (AGENT_ACTIONS as readonly string[]).includes(actionRaw)
          ? (actionRaw as AgentAction)
          : undefined;
      const billingRaw = url.searchParams.get("billingMode")?.trim() || undefined;
      const billingModeParam =
        billingRaw === "subscription" || billingRaw === "api" || billingRaw === "free"
          ? (billingRaw as RunBillingMode)
          : undefined;
      const statusRaw = url.searchParams.get("status")?.trim() || undefined;
      const statusParam =
        statusRaw === "running" || statusRaw === "succeeded" || statusRaw === "failed" || statusRaw === "cancelled"
          ? (statusRaw as AgentRunRecord["status"])
          : undefined;

      const filter: InsightsQueryFilter = {
        days,
        ...(projectIdParam ? { projectId: projectIdParam } : {}),
        ...(quotaPoolParam ? { quotaPool: quotaPoolParam } : {}),
        ...(harnessParam ? { harness: harnessParam } : {}),
        ...(actionParam ? { action: actionParam } : {}),
        ...(billingModeParam ? { billingMode: billingModeParam } : {}),
        ...(statusParam ? { status: statusParam } : {}),
      };
      const cfg = readHubConfig();
      const telemetry = readModelTelemetry();
      return jsonResponse(
        queryHubInsights(filter, {
          cooldowns: telemetry.cooldowns,
          projects: cfg.projects,
        }),
      );
    }

    if (method === "GET" && pathname === "/api/hub/insights/pricing") {
      const cfg = readHubConfig();
      return jsonResponse({
        observability: cfg.observability ?? {},
        quotaPoolLabels: QUOTA_POOL_LABELS,
      });
    }

    if (method === "PUT" && pathname === "/api/hub/insights/pricing") {
      const body = await readBody(req);
      const patch: HubObservabilityConfig = {};
      if (typeof body.traceRetentionDays === "number" && Number.isFinite(body.traceRetentionDays)) {
        patch.traceRetentionDays = body.traceRetentionDays;
      }
      if (body.billingOverrides && isRecord(body.billingOverrides)) {
        patch.billingOverrides = body.billingOverrides as Record<string, RunBillingMode>;
      }
      if (body.pricingOverrides && isRecord(body.pricingOverrides)) {
        patch.pricingOverrides = body.pricingOverrides as Record<string, ModelPriceOverride>;
      }
      const cfg = updateHubObservability(patch);
      broadcastUi({ type: "hub.updated", reason: "observability.updated", at: Date.now() });
      return jsonResponse({ observability: cfg.observability ?? {} });
    }

    if (method === "POST" && pathname === "/api/hub/insights/prune") {
      const body = await readBody(req);
      const cfg = readHubConfig();
      const retentionDays =
        typeof body.retentionDays === "number" && Number.isFinite(body.retentionDays)
          ? Math.max(0, Math.floor(body.retentionDays))
          : (cfg.observability?.traceRetentionDays ?? 30);
      const roots = new Set<string>();
      for (const p of cfg.projects) {
        roots.add(p.root);
      }
      if (!hubMode && fs.existsSync(path.join(defaultRoot, WORKBENCH_DIR))) {
        roots.add(defaultRoot);
      }
      let deletedFiles = 0;
      let freedBytes = 0;
      let scannedRuns = 0;
      let projectsPruned = 0;
      for (const r of roots) {
        if (!fs.existsSync(path.join(r, WORKBENCH_DIR))) continue;
        const activeRunIds = new Set(executor.getActiveRuns(r).map((run) => run.id));
        const res = pruneProjectTraces(r, retentionDays, activeRunIds);
        deletedFiles += res.deletedFiles;
        freedBytes += res.freedBytes;
        scannedRuns += res.scannedRuns;
        projectsPruned += 1;
      }
      broadcastUi({ type: "hub.updated", reason: "observability.pruned", at: Date.now() });
      return jsonResponse({ deletedFiles, freedBytes, scannedRuns, projectsPruned, retentionDays });
    }

    if (method === "POST" && pathname === "/api/hub/reload-web") {
      const res = await reloadWebBundle({ manual: true });
      return jsonResponse({ ok: true, ...res });
    }

    if (method === "GET" && pathname === "/api/runs/approvals") {
      const explicitProject = url.searchParams.get("project") ?? req.headers.get("x-workbench-project");
      const scope = url.searchParams.get("scope");
      if (scope === "all" || (hubMode && !explicitProject)) {
        const runId = url.searchParams.get("runId")?.trim() || undefined;
        const cfg = hubMode ? readHubConfig() : null;
        const approvals = executor
          .listPendingApprovals({ ...(runId ? { runId } : {}) })
          .map((item) => {
            const pid = cfg ? findProjectId(cfg, item.root) : undefined;
            return pid ? { ...item, projectId: pid } : item;
          });
        return jsonResponse({ approvals });
      }
    }

    // --- Project-Scoped Routes (?project=<id> or default) ---
    const target = resolveRequestTarget(req, url)!;
    const handled = await handleProjectApi(req, url, target.root);
    if (handled) return handled;

    return jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${pathname}` } }, 404);
  };

  return Object.assign(handleApi, {
    stop() {
      stopped = true;
      statsRefreshRequested = false;
      clearTimeout(statsRefreshTimer);
      statsRefreshTimer = undefined;
    },
  });
}
