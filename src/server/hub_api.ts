import packageInfo from "../../package.json";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stageUpload } from "../core/attachments.ts";
import { getProjectStatus, initProject, pruneProjectTraces } from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import {
  AGENT_ACTIONS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  WORKBENCH_DIR,
  type AgentAction,
  type AgentRunRecord,
  type PrivacyMode,
  type RequirementDetail,
  type RunBillingMode,
} from "../core/types.ts";
import { isRecord } from "../core/validate.ts";
import type { HubExecutor } from "../hub/executor.ts";
import { queryHubInsights, type InsightsQueryFilter } from "../hub/ledger.ts";
import type { RemoteNodeRegistry } from "../hub/node_bridge.ts";
import type { NodeUpdates } from "../hub/node_updates.ts";
import { enrichAgentRunRecord, QUOTA_POOL_LABELS } from "../hub/pricing.ts";
import {
  browseDirectory,
  isLocalNodeId,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  maskAccessToken,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  resolveEffectiveGiteeToken,
  setActiveHubProject,
  updateHubObservability,
  updateHubPreferences,
  updateHubProjectMeta,
} from "../hub/registry.ts";
import { buildInitialProjectRouting, normalizeRoutingConfig } from "../hub/routing.ts";
import { isSourceRevisionPublished } from "../core/revision.ts";
import { clearModelCooldown, readModelTelemetry, summarizeTelemetry } from "../hub/telemetry.ts";
import {
  type HarnessInfo,
  type HubConfig,
  type HubObservabilityConfig,
  type ModelPriceOverride,
  type RemoteNodeInfo,
  type RoutingConfig,
} from "../hub/types.ts";
import { buildLocalProjectSnapshot, jsonResponse, readBody, type LocalProjectSnapshot } from "./project_api.ts";
import { createManagementApi } from "./management_api.ts";

export const findProjectId = (cfg: HubConfig, nodeId: string, root: string): string | undefined => {
  const targetNode = isLocalNodeId(nodeId) ? LOCAL_NODE_ID : nodeId;
  return cfg.projects.find((p) => (p.nodeId ?? LOCAL_NODE_ID) === targetNode && p.root === root)?.id;
};

interface HubApiContext {
  defaultRoot: string;
  hubMode: boolean;
  executor: HubExecutor;
  nodeRegistry: RemoteNodeRegistry;
  nodeUpdates: NodeUpdates;
  serverStartedAt: number;
  revision: string | undefined;
  reloadWebBundle: (opts?: { manual?: boolean; broadcast?: boolean }) => Promise<{ reloaded: boolean }>;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  handleProjectApi: (req: Request, url: URL, root: string) => Promise<Response | null>;
  options: { isRevisionPublished?: (revision: string) => boolean | undefined };
}

interface CachedProjectSnapshot {
  snapshot: LocalProjectSnapshot;
  at: number;
}

const PROJECT_SNAPSHOT_TTL_MS = 3_000;
const snapshotCacheKey = (nodeId: string, root: string) => `${nodeId}::${root}`;

export function createHubApiHandler(context: HubApiContext) {
  const {
    defaultRoot, hubMode, executor, nodeRegistry, nodeUpdates, serverStartedAt,
    revision, reloadWebBundle, broadcastUi, ensureWatcherFor, handleProjectApi, options,
  } = context;
  const management = createManagementApi({ defaultRoot, hubMode, nodeRegistry, handleProjectApi, broadcastUi });
  const unsubscribeManagementReceipts = nodeRegistry.addRpcResponseObserver((nodeId, payload, response) => {
    management.observeReceipt(nodeId, payload, response);
  });

  const resolveRequestTarget = (
    req: Request,
    url: URL,
    allowEmpty = false,
  ): { root: string; nodeId: string; projectId: string | null } | null => {
    const param = url.searchParams.get("project") ?? req.headers.get("x-workbench-project");
    if (param) {
      const cfg = readHubConfig();
      const byId = cfg.projects.find((p) => p.id === param);
      if (byId) {
        return { root: byId.root, nodeId: byId.nodeId ?? LOCAL_NODE_ID, projectId: byId.id };
      }
      if (!hubMode && param === "default") {
        return { root: defaultRoot, nodeId: LOCAL_NODE_ID, projectId: null };
      }
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", `未找到目标项目: ${param}`);
    }
    if (hubMode) {
      const cfg = readHubConfig();
      const active = cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0];
      if (active) {
        return { root: active.root, nodeId: active.nodeId ?? LOCAL_NODE_ID, projectId: active.id };
      }
      if (allowEmpty) return null;
      throw new WorkbenchError("not_found", "当前 Hub 尚未纳管任何项目，请先添加本地项目");
    }
    return { root: defaultRoot, nodeId: LOCAL_NODE_ID, projectId: null };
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
      const nodeId = isLocalNodeId(entry.nodeId) ? LOCAL_NODE_ID : entry.nodeId!;
      const cached = projectSnapshotCache.get(snapshotCacheKey(nodeId, entry.root))?.snapshot;
      if (isLocalNodeId(entry.nodeId)) {
        const status = getProjectStatus(entry.root);
        return {
          ...entry,
          nodeId: LOCAL_NODE_ID,
          nodeOnline: true,
          initialized: status.initialized,
          isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
          activeCount: cached?.activeCount ?? 0,
          decisionCount: cached?.decisionCount ?? 0,
          runningCount: localRunCounts.get(entry.root) ?? 0,
          routing: status.project?.routing ? normalizeRoutingConfig(status.project.routing) : (cached?.routing ?? null),
          ...(cached ? {} : { statsPending: true }),
        };
      }
      const node = nodeRegistry.getNode(nodeId);
      return {
        ...entry,
        nodeId,
        nodeName: node?.name ?? entry.nodeName ?? nodeId,
        nodeOnline: nodeRegistry.isConnected(nodeId),
        initialized: cached?.initialized ?? false,
        isGitRepo: cached?.isGitRepo ?? false,
        activeCount: cached?.activeCount ?? 0,
        decisionCount: cached?.decisionCount ?? 0,
        runningCount: node?.activeRuns.filter((run) => run.root === entry.root).length ?? cached?.runningCount ?? 0,
        routing: cached?.routing ?? null,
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
  }>) =>
    JSON.stringify(
      projects.map((p) => [p.id, p.initialized, p.isGitRepo, p.activeCount, p.decisionCount, p.routing ?? null]),
    );

  const buildHubProjectsSnapshot = async (opts: { stats: boolean; onlyStale?: boolean }) => {
    const cfg = readHubConfig();
    if (!hubMode) {
      return { cfg, projects: [] };
    }
    if (!opts.stats) {
      return { cfg, projects: buildHubProjectsFast(cfg) };
    }

    const isStale = (nodeId: string, root: string): boolean => {
      if (!opts.onlyStale) return true;
      const cached = projectSnapshotCache.get(snapshotCacheKey(nodeId, root));
      return !cached || Date.now() - cached.at > PROJECT_SNAPSHOT_TTL_MS;
    };

    const remoteGroups = new Map<string, string[]>();
    for (const p of cfg.projects) {
      if (isLocalNodeId(p.nodeId)) continue;
      const nid = p.nodeId!;
      if (opts.onlyStale && !nodeRegistry.isConnected(nid)) continue;
      if (!isStale(nid, p.root)) continue;
      const list = remoteGroups.get(nid) ?? [];
      list.push(p.root);
      remoteGroups.set(nid, list);
    }

    const remoteTask = Promise.all(
      Array.from(remoteGroups.entries()).map(async ([nid, roots]) => {
        if (!nodeRegistry.isConnected(nid)) return;
        try {
          const res = await nodeRegistry.rpc(nid, { kind: "projects_snapshot", roots }, 8_000);
          const body = res.bodyJson as { snapshots?: Record<string, LocalProjectSnapshot> } | undefined;
          if (body?.snapshots) {
            for (const [root, snapshot] of Object.entries(body.snapshots)) {
              projectSnapshotCache.set(snapshotCacheKey(nid, root), { snapshot, at: Date.now() });
            }
          }
        } catch {
          // Remote node timed out or disconnected mid-snapshot; keep the last cached stats.
        }
      }),
    );

    // Local stats must not wait for a slow remote node.
    const localTask = Promise.all(
      cfg.projects
        .filter((entry) => isLocalNodeId(entry.nodeId))
        .filter((entry) => isStale(LOCAL_NODE_ID, entry.root))
        .map(async (entry) => {
          try {
            const snapshot = await buildLocalProjectSnapshot(entry.root, executor);
            projectSnapshotCache.set(snapshotCacheKey(LOCAL_NODE_ID, entry.root), { snapshot, at: Date.now() });
          } catch (error) {
            console.warn(
              `[workbench] 项目统计刷新失败 ${entry.root}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }),
    );

    await Promise.all([remoteTask, localTask]);
    return { cfg, projects: buildHubProjectsFast(cfg) };
  };

  /** Refreshes display-only project counts after the fast Hub response, then notifies clients. */
  const scheduleProjectStatsRefresh = (): void => {
    if (stopped || !hubMode || !statsRefreshRequested || statsRefresh) return;
    const cfg = readHubConfig();
    let refreshAt = Infinity;
    for (const entry of cfg.projects) {
      if (!isLocalNodeId(entry.nodeId) && !nodeRegistry.isConnected(entry.nodeId!)) continue;
      const nodeId = isLocalNodeId(entry.nodeId) ? LOCAL_NODE_ID : entry.nodeId!;
      const cached = projectSnapshotCache.get(snapshotCacheKey(nodeId, entry.root));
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
        const { projects } = await buildHubProjectsSnapshot({ stats: true, onlyStale: true });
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

  const buildAllNodesList = (cfg: HubConfig, localHarnesses: HarnessInfo[]): RemoteNodeInfo[] => {
    const enrichRuns = (
      runs: Array<AgentRunRecord & { requirementId: string; root?: string; projectId?: string }>,
      nid: string,
      harnesses: HarnessInfo[],
    ) =>
      runs.map((r) => ({
        ...enrichAgentRunRecord(r, undefined, { harnesses, observability: cfg.observability }),
        projectId: r.projectId ?? (r.root ? findProjectId(cfg, nid, r.root) : undefined),
      }));

    const localNode: RemoteNodeInfo = {
      nodeId: LOCAL_NODE_ID,
      name: "本机",
      isLocal: true,
      hostname: os.hostname(),
      platform: process.platform,
      connected: true,
      connectedAt: serverStartedAt,
      lastSeenAt: Date.now(),
      harnesses: localHarnesses,
      activeRuns: enrichRuns(executor.getActiveRuns(), LOCAL_NODE_ID, localHarnesses),
      workbenchVersion: packageInfo.version,
      revision,
    };

    const connected = nodeRegistry.listKnownNodes().map((n) => ({
      ...n,
      activeRuns: enrichRuns(n.activeRuns, n.nodeId, n.harnesses),
      update: nodeUpdates.get(n.nodeId),
    }));
    const seenIds = new Set<string>([LOCAL_NODE_ID, ...connected.map((n) => n.nodeId)]);

    const offlineNodes: RemoteNodeInfo[] = [];
    for (const node of nodeUpdates.offlineNodes()) {
      if (seenIds.has(node.nodeId)) continue;
      seenIds.add(node.nodeId);
      offlineNodes.push({ ...node, update: nodeUpdates.get(node.nodeId) });
    }
    for (const proj of cfg.projects) {
      if (isLocalNodeId(proj.nodeId) || seenIds.has(proj.nodeId!)) continue;
      seenIds.add(proj.nodeId!);
      offlineNodes.push({
        nodeId: proj.nodeId!,
        name: proj.nodeName ?? proj.nodeId!,
        isLocal: false,
        hostname: proj.nodeName ?? proj.nodeId!,
        platform: "linux",
        connected: false,
        connectedAt: null,
        lastSeenAt: null,
        harnesses: [],
        activeRuns: [],
      });
    }

    return [localNode, ...connected, ...offlineNodes];
  };

  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    const managed = await management.handleHub(req, url);
    if (managed) return managed;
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

      if (url.searchParams.get("scope") !== "hub") {
        const target = resolveRequestTarget(req, url, true);
        if (target && !isLocalNodeId(target.nodeId)) {
          const encoded = await Promise.all(
            files.map(async (file) => ({
              name: file.name,
              bytesBase64: Buffer.from(await file.arrayBuffer()).toString("base64"),
            })),
          );
          const res = await nodeRegistry.rpc(target.nodeId, { kind: "upload_stage", files: encoded }, 45_000);
          return jsonResponse(res.bodyJson, res.status);
        }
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
    const updateNode = pathname.match(/^\/api\/hub\/nodes\/([A-Za-z0-9._-]{1,64})\/update$/);
    if (method === "POST" && updateNode) {
      if (!hubMode || !revision || !isRemoteNodeId(updateNode[1])) {
        throw new WorkbenchError("invalid_input", "Node update requires a Hub running a Git commit and a remote node");
      }
      const body = await readBody(req);
      if (body.revision !== revision) throw new WorkbenchError("revision_conflict", "Hub revision changed; reload before updating the node");
      if ((options.isRevisionPublished ?? isSourceRevisionPublished)(revision) === false) {
        throw new WorkbenchError(
          "revision_conflict",
          `Hub commit ${revision.slice(0, 7)} has not been pushed to origin yet; run git push first`,
        );
      }
      return jsonResponse(await nodeUpdates.start(updateNode[1], revision), 202);
    }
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
      const nodes = buildAllNodesList(cfg, localHarnesses);
      const activeId = hubMode ? (cfg.activeProjectId ?? projects[0]?.id ?? null) : null;
      const activeProj = activeId ? projects.find((p) => p.id === activeId) : undefined;
      const activeNodeId = activeProj?.nodeId ?? LOCAL_NODE_ID;
      const activeNode = nodes.find((n) => n.nodeId === activeNodeId);
      const effectiveHarnesses =
        !isLocalNodeId(activeNodeId) && activeNode
          ? activeNode.harnesses
          : localHarnesses;
      const activeRuns = nodes.flatMap((n) => n.activeRuns);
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

      const effectiveGiteeToken = resolveEffectiveGiteeToken(cfg);
      return jsonResponse({
        hubMode,
        activeProjectId: activeId,
        activeNodeId,
        projects: hubMode ? projects : [],
        nodes,
        managementWarnings: nodeRegistry.managementWarnings(),
        harnesses: effectiveHarnesses,
        routing: activeRouting,
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        giteeTokenConfigured: Boolean(effectiveGiteeToken),
        giteeTokenMasked: maskAccessToken(effectiveGiteeToken),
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
      const giteeAccessToken =
        body.giteeAccessToken === null
          ? null
          : typeof body.giteeAccessToken === "string"
            ? body.giteeAccessToken
            : undefined;
      const cfg = updateHubPreferences({ outputLanguage, giteeAccessToken });
      const effectiveToken = resolveEffectiveGiteeToken(cfg);
      nodeRegistry.broadcastConfigSync(cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE, effectiveToken, cfg.observability);
      broadcastUi({ type: "hub.updated", reason: "preferences.updated", at: Date.now() });
      return jsonResponse({
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        giteeTokenConfigured: Boolean(effectiveToken),
        giteeTokenMasked: maskAccessToken(effectiveToken),
      });
    }

    if (method === "POST" && pathname === "/api/hub/projects") {
      const body = await readBody(req);
      const rawRoot = typeof body.root === "string" ? body.root : "";
      const rawNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
      const initPrivacy = body.initPrivacy === "local" || body.initPrivacy === "tracked" ? (body.initPrivacy as PrivacyMode) : undefined;

      if (rawNodeId && !isLocalNodeId(rawNodeId)) {
        const node = nodeRegistry.getNode(rawNodeId);
        if (!node) {
          throw new WorkbenchError("execution_failed", `远程节点 ${rawNodeId} 当前不在线，无法添加项目`);
        }
        const probeRes = await nodeRegistry.rpc(rawNodeId, {
          kind: "register_probe",
          root: rawRoot,
          name: typeof body.name === "string" ? body.name : undefined,
          initPrivacy,
        });
        if (probeRes.status >= 400) {
          return jsonResponse(probeRes.bodyJson, probeRes.status);
        }
        const probe = probeRes.bodyJson as { root: string; name?: string };
        const { project } = registerHubProject(probe.root, {
          name: typeof body.name === "string" && body.name.trim() ? body.name : probe.name,
          activate: body.activate !== false,
          nodeId: rawNodeId,
          nodeName: node.name,
        });
        broadcastUi({ type: "hub.updated", reason: "project.added", projectId: project.id, at: Date.now() });
        const { cfg, projects } = await buildHubProjectsSnapshot({ stats: false });
        return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects }, 201);
      }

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
      if (isLocalNodeId(project.nodeId)) {
        ensureWatcherFor(project.root);
      }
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

    const hubDeleteMatch = /^\/api\/hub\/projects\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && hubDeleteMatch) {
      const projectId = decodeURIComponent(hubDeleteMatch[1]!);
      const cfg = removeHubProject(projectId);
      broadcastUi({ type: "hub.updated", reason: "project.removed", projectId, at: Date.now() });
      return jsonResponse({ activeProjectId: cfg.activeProjectId, projects: (await buildHubProjectsSnapshot({ stats: false })).projects });
    }

    if (method === "GET" && pathname === "/api/fs/browse") {
      const nodeParam = url.searchParams.get("node");
      const target = url.searchParams.get("path") ?? undefined;
      if (nodeParam && !isLocalNodeId(nodeParam)) {
        const rpcRes = await nodeRegistry.rpc(nodeParam, { kind: "browse", path: target });
        return jsonResponse(rpcRes.bodyJson, rpcRes.status);
      }
      return jsonResponse(browseDirectory(target));
    }

    if (method === "GET" && pathname === "/api/hub/harnesses") {
      const nodeParam = url.searchParams.get("node");
      if (nodeParam && !isLocalNodeId(nodeParam)) {
        const node = nodeRegistry.getNode(nodeParam);
        return jsonResponse({ harnesses: node?.harnesses ?? [] });
      }
      const harnesses = await executor.getHarnesses(false);
      return jsonResponse({ harnesses });
    }

    if (method === "POST" && pathname === "/api/hub/harnesses/refresh") {
      const nodeParam = url.searchParams.get("node");
      if (nodeParam && !isLocalNodeId(nodeParam)) {
        const rpcRes = await nodeRegistry.rpc(nodeParam, { kind: "refresh_harnesses" }, 45_000);
        return jsonResponse(rpcRes.bodyJson, rpcRes.status);
      }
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
      const nodeIdParam = url.searchParams.get("nodeId")?.trim() || undefined;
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
        ...(nodeIdParam ? { nodeId: nodeIdParam } : {}),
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
      nodeRegistry.broadcastConfigSync(
        cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        resolveEffectiveGiteeToken(cfg),
        cfg.observability,
      );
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
        if (isLocalNodeId(p.nodeId)) roots.add(p.root);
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

    // --- Project-Scoped Routes (?project=<id> or default) ---
    const target = resolveRequestTarget(req, url)!;
    const managedProject = await management.handleProject(req, url, target);
    if (managedProject) return managedProject;
    if (!isLocalNodeId(target.nodeId)) {
      const cfg = readHubConfig();
      const giteeToken = resolveEffectiveGiteeToken(cfg);
      const outputLanguage = cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE;
      const res = await nodeRegistry.forwardProjectHttp(
        target.nodeId,
        target.root,
        req,
        url,
        outputLanguage,
        giteeToken,
        cfg.observability,
      );
      if (method !== "GET") return res;

      const reqMatch = /^\/api\/requirements\/(REQ-\d{3,})(?:\/(.*))?$/.exec(pathname);
      if (!reqMatch) return res;
      const reqId = reqMatch[1]!;
      const sub = reqMatch[2] ?? "";
      const remoteNode = nodeRegistry.listConnectedNodes().find((n) => n.nodeId === target.nodeId);
      const remoteHarnesses = remoteNode?.harnesses ?? [];
      const activeForReq = (remoteNode?.activeRuns ?? []).filter(
        (r) => r.requirementId === reqId && (!r.root || r.root === target.root),
      );

      const fetchRemoteJson = async (remotePath: string): Promise<Record<string, unknown> | null> => {
        try {
          const rpcRes = await nodeRegistry.rpc(
            target.nodeId,
            {
              kind: "project_http",
              method: "GET",
              pathname: remotePath,
              search: "",
              projectRoot: target.root,
              outputLanguage,
              ...(giteeToken !== undefined ? { giteeAccessToken: giteeToken } : {}),
              ...(cfg.observability !== undefined ? { observability: cfg.observability } : {}),
            },
            15_000,
          );
          if (rpcRes.status >= 200 && rpcRes.status < 300 && isRecord(rpcRes.bodyJson)) {
            return rpcRes.bodyJson as Record<string, unknown>;
          }
        } catch {
          // Best-effort remote fallback for older nodes.
        }
        return null;
      };

      const enrichRemoteRuns = async (runs: AgentRunRecord[]): Promise<AgentRunRecord[]> => {
        const mergedMap = new Map<string, AgentRunRecord>();
        for (const r of runs) mergedMap.set(r.id, r);
        for (const active of activeForReq) {
          const existing = mergedMap.get(active.id);
          mergedMap.set(active.id, existing ? { ...existing, ...active } : active);
        }
        const merged = Array.from(mergedMap.values()).sort(
          (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
        );
        // Fetch raw logs only for the most recent runs missing structured usage (running first, up to 8 runs).
        const needLog = merged
          .filter((r) => !r.usage)
          .sort((a, b) => (a.status === "running" ? -1 : 1) - (b.status === "running" ? -1 : 1) || b.startedAt - a.startedAt)
          .slice(0, 8);
        const logMap = new Map<string, string>();
        await Promise.all(
          needLog.map(async (r) => {
            const detail = await fetchRemoteJson(`/api/requirements/${reqId}/runs/${encodeURIComponent(r.id)}`);
            if (detail && typeof detail.log === "string") {
              logMap.set(r.id, detail.log);
            }
          }),
        );
        return merged.map((r) =>
          enrichAgentRunRecord(r, logMap.get(r.id), {
            harnesses: remoteHarnesses,
            observability: cfg.observability,
          }),
        );
      };

      if (sub === "" && res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body && isRecord(body.detail) && isRecord((body.detail as { state?: unknown }).state)) {
          const detailObj = body.detail as unknown as RequirementDetail;
          const enrichedRuns = await enrichRemoteRuns(detailObj.state.agentRuns ?? []);
          return jsonResponse({
            ...body,
            detail: {
              ...detailObj,
              state: {
                ...detailObj.state,
                agentRuns: enrichedRuns,
              },
            },
          });
        }
        return jsonResponse(body ?? {});
      }

      if (sub === "runs") {
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as { runs?: AgentRunRecord[] } | null;
          const runs = Array.isArray(body?.runs) ? body.runs : [];
          return jsonResponse({ runs: await enrichRemoteRuns(runs) });
        }
        if (res.status === 404) {
          const detailBody = await fetchRemoteJson(`/api/requirements/${reqId}`);
          const detailObj =
            detailBody && isRecord(detailBody.detail) ? (detailBody.detail as unknown as RequirementDetail) : null;
          const baseRuns = Array.isArray(detailObj?.state?.agentRuns) ? detailObj.state.agentRuns : [];
          return jsonResponse({ runs: await enrichRemoteRuns(baseRuns) });
        }
      }

      const traceMatch = /^runs\/([^/]+)\/trace$/.exec(sub);
      if (traceMatch) {
        const runId = decodeURIComponent(traceMatch[1]!);
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          if (body && isRecord(body.record)) {
            const rec = body.record as unknown as AgentRunRecord;
            const log = !rec.usage
              ? ((await fetchRemoteJson(`/api/requirements/${reqId}/runs/${encodeURIComponent(runId)}`))?.log as
                  | string
                  | undefined)
              : undefined;
            return jsonResponse({
              ...body,
              record: enrichAgentRunRecord(rec, log, { harnesses: remoteHarnesses, observability: cfg.observability }),
            });
          }
          return jsonResponse(body ?? {});
        }
        if (res.status === 404) {
          const detailBody = await fetchRemoteJson(`/api/requirements/${reqId}`);
          const detailObj =
            detailBody && isRecord(detailBody.detail) ? (detailBody.detail as unknown as RequirementDetail) : null;
          const baseRun =
            detailObj?.state?.agentRuns?.find((r) => r.id === runId) ??
            activeForReq.find((r) => r.id === runId) ??
            null;
          const runDetail = await fetchRemoteJson(`/api/requirements/${reqId}/runs/${encodeURIComponent(runId)}`);
          const log = typeof runDetail?.log === "string" ? runDetail.log : undefined;
          const rawRecord = (baseRun ?? (isRecord(runDetail?.record) ? (runDetail.record as unknown as AgentRunRecord) : null));
          const record = rawRecord
            ? enrichAgentRunRecord(rawRecord, log, { harnesses: remoteHarnesses, observability: cfg.observability })
            : null;
          return jsonResponse({
            runId,
            live: record?.status === "running",
            hasTrace: false,
            record,
            events: [],
            nextSeq: 0,
            totalEvents: 0,
            hasMore: false,
          });
        }
      }

      const contextMatch = /^runs\/([^/]+)\/context$/.exec(sub);
      if (contextMatch && res.status === 404) {
        const runId = decodeURIComponent(contextMatch[1]!);
        return jsonResponse({ runId, hasContext: false, context: null });
      }

      const runDetailMatch = /^runs\/([^/]+)$/.exec(sub);
      if (runDetailMatch && res.ok) {
        const body = (await res.json().catch(() => null)) as { record?: AgentRunRecord; log?: string } | null;
        if (body && isRecord(body.record)) {
          return jsonResponse({
            record: enrichAgentRunRecord(body.record, body.record.usage ? undefined : body.log, {
              harnesses: remoteHarnesses,
              observability: cfg.observability,
            }),
            log: body.log ?? "",
          });
        }
        return jsonResponse(body ?? {});
      }

      return res;
    }

    const handled = await handleProjectApi(req, url, target.root);
    if (handled) return handled;

    return jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${pathname}` } }, 404);
  };

  return Object.assign(handleApi, {
    stop() {
      unsubscribeManagementReceipts();
      stopped = true;
      statsRefreshRequested = false;
      clearTimeout(statsRefreshTimer);
      statsRefreshTimer = undefined;
    },
  });
}
