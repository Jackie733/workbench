import { classifyWorkbenchFile, mergeUiFileChanges, type UiFileChanges } from "../core/ui_changes.ts";
import packageInfo from "../../package.json";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type { GiteeApiDeps } from "../core/gitee.ts";
import type { GitHubCommandDeps } from "../core/github.ts";
import { DEFAULT_OUTPUT_LANGUAGE } from "../core/language.ts";
import { hubBindUrl } from "../core/net.ts";
import { readSourceRevision } from "../core/revision.ts";
import { WORKBENCH_DIR } from "../core/types.ts";
import { HubExecutor } from "../hub/executor.ts";
import { appendRunLedger, type RunLedgerEntry } from "../hub/ledger.ts";
import { RemoteNodeRegistry } from "../hub/node_bridge.ts";
import { NodeUpdates } from "../hub/node_updates.ts";
import { PreviewManager } from "../hub/preview.ts";
import {
  isAutoRegistrableProjectRoot,
  isLocalNodeId,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  readHubConfig,
  registerHubProject,
  removeDaemonInfo,
  resolveEffectiveGiteeToken,
  resolveHubDir,
  writeDaemonInfo,
} from "../hub/registry.ts";
import { recordModelRunOutcome } from "../hub/telemetry.ts";
import {
  clearLoginFailures,
  createSessionVerifier,
  ensureAuthCredentials,
  expiredSessionCookieHeader,
  isLocalRequest,
  isLoopbackBind,
  issueSessionToken,
  loginLockRemainingMs,
  recordLoginFailure,
  sessionCookieHeader,
  verifyLoginPassword,
} from "./auth.ts";
import { createHubApiHandler, findProjectId } from "./hub_api.ts";
import { createProjectApiHandler, httpStatusForError, jsonResponse, readBody } from "./project_api.ts";
import { removeServerDiscovery, writeServerDiscovery, type ServerRuntimeInfo } from "./runtime.ts";
import { createWebAssets } from "./web_assets.ts";

interface WsClientData {
  role: "ui" | "node";
  id: string;
  nodeId?: string;
  nodeMeta?: {
    name: string;
    hostname: string;
    platform: string;
    workbenchVersion?: string;
  };
}

export interface WorkbenchServerHandle {
  port: number;
  url: string;
  root: string;
  stop(): void;
}


export async function startWorkbenchServer(options: {
  root: string;
  port?: number;
  hostname?: string;
  writeDiscovery?: boolean;
  hubMode?: boolean;
  webDir?: string;
  executor?: HubExecutor;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
  /** Test hook to override Git remote publication checks for isolated worktrees. */
  isRevisionPublished?: (revision: string) => boolean | undefined;
}): Promise<WorkbenchServerHandle> {
  const defaultRoot = canonicalRoot(options.root);
  const hubMode = options.hubMode === true;
  const hostname = options.hostname ?? "127.0.0.1";
  const hubDir = resolveHubDir();
  if (!isLoopbackBind(hostname)) ensureAuthCredentials(hubDir);
  const isAuthenticated = createSessionVerifier(hubDir);
  const webDir = options.webDir ?? path.resolve(import.meta.dir, "../web");
  const isDevWeb = process.env.WORKBENCH_DEV_WEB === "1";
  const webAssets = await createWebAssets(webDir, isDevWeb, (event) => broadcastUi(event));
  const nodeRegistry = new RemoteNodeRegistry();
  const enrichLedgerEntry = (
    entry: RunLedgerEntry,
    nid: string,
    nodeNameHint?: string,
  ): RunLedgerEntry => {
    const targetNode = isLocalNodeId(nid) ? LOCAL_NODE_ID : nid;
    try {
      const cfg = readHubConfig();
      const proj = cfg.projects.find(
        (p) => (p.nodeId ?? LOCAL_NODE_ID) === targetNode && p.root === entry.projectRoot,
      );
      return {
        ...entry,
        nodeId: targetNode,
        nodeName:
          nodeNameHint ??
          (isLocalNodeId(targetNode)
            ? os.hostname()
            : nodeRegistry.getNode(targetNode)?.name ?? proj?.nodeName ?? targetNode),
        ...(proj ? { projectId: proj.id, projectName: proj.name } : {}),
      };
    } catch {
      // Authenticated socket identity must survive metadata lookup failures.
      return { ...entry, nodeId: targetNode, ...(nodeNameHint ? { nodeName: nodeNameHint } : {}) };
    }
  };
  const executor =
    options.executor ??
    new HubExecutor({
      getHubPreferences: () => {
        const cfg = readHubConfig();
        return {
          outputLanguage: cfg.outputLanguage,
          observability: cfg.observability,
        };
      },
      onLedgerEntry: (entry) => {
        appendRunLedger(enrichLedgerEntry(entry, LOCAL_NODE_ID, os.hostname()));
      },
    });
  const serverStartedAt = Date.now();
  const revision = readSourceRevision();

  if (hubMode && isAutoRegistrableProjectRoot(defaultRoot)) {
    registerHubProject(defaultRoot, { activate: false });
  }

  const recoveryRoots = hubMode
    ? [defaultRoot, ...readHubConfig().projects.filter((p) => isLocalNodeId(p.nodeId)).map((p) => p.root)]
    : [defaultRoot];
  await executor.recoverOrphanedRuns(recoveryRoots).catch((err) => {
    console.error(`[workbench] orphan run recovery warning: ${err instanceof Error ? err.message : String(err)}`);
  });

  const uiSockets = new Set<ServerWebSocket<WsClientData>>();
  const watchers = new Map<string, fs.FSWatcher>();
  const watchDebounces = new Map<string, ReturnType<typeof setTimeout>>();

  const broadcastUi = (event: Record<string, unknown>) => {
    const nodeId = typeof event.nodeId === "string" ? event.nodeId : LOCAL_NODE_ID;
    const projectId = typeof event.root === "string" && hubMode ? findProjectId(readHubConfig(), nodeId, event.root) : undefined;
    const payload = JSON.stringify({ ...event, nodeId, ...(projectId ? { projectId } : {}) });
    for (const ws of uiSockets) {
      try {
        ws.send(payload);
      } catch {
        uiSockets.delete(ws);
      }
    }
  };

  const nodeUpdates = new NodeUpdates(nodeRegistry, () => {
    broadcastUi({ type: "hub.updated", reason: "node.update", at: Date.now() });
  });

  const { reloadWebBundle } = webAssets;

  const unsubExecutor = executor.subscribe((ev) => {
    const cfg = hubMode ? readHubConfig() : null;
    const projectId = cfg ? findProjectId(cfg, LOCAL_NODE_ID, ev.root) : undefined;
    broadcastUi({
      ...(ev as unknown as Record<string, unknown>),
      nodeId: LOCAL_NODE_ID,
      ...(projectId ? { projectId } : {}),
    });
  });

  const watchChanges = new Map<string, UiFileChanges>();

  const ensureWatcherFor = (projectRoot: string) => {
    if (watchers.has(projectRoot)) return;
    const wbDir = path.join(projectRoot, WORKBENCH_DIR);
    if (!fs.existsSync(wbDir)) return;
    try {
      const w = fs.watch(wbDir, { recursive: true }, (eventType, filename) => {
        const change = classifyWorkbenchFile(typeof filename === "string" ? filename : null, eventType);
        if (!change) return;
        watchChanges.set(projectRoot, mergeUiFileChanges(watchChanges.get(projectRoot), change));
        const prevTimer = watchDebounces.get(projectRoot);
        if (prevTimer) clearTimeout(prevTimer);
        watchDebounces.set(
          projectRoot,
          setTimeout(() => {
            const changes = watchChanges.get(projectRoot);
            watchChanges.delete(projectRoot);
            watchDebounces.delete(projectRoot);
            broadcastUi({ type: "workbench.updated", reason: "fs", root: projectRoot, nodeId: LOCAL_NODE_ID, changes, at: Date.now() });
          }, 60),
        );
      });
      watchers.set(projectRoot, w);
    } catch {
      // Ignore watch errors on unsupported filesystems; API broadcasts still run.
    }
  };

  const syncAllWatchers = () => {
    if (hubMode) {
      const cfg = readHubConfig();
      for (const p of cfg.projects) {
        if (isLocalNodeId(p.nodeId)) {
          ensureWatcherFor(p.root);
        }
      }
      return;
    }
    ensureWatcherFor(defaultRoot);
  };

  syncAllWatchers();

  const previewManager = new PreviewManager({
    onChange: (info) => {
      broadcastUi({
        type: "workbench.updated",
        reason: "preview.updated",
        root: info.projectRoot,
        id: info.requirementId,
        at: Date.now(),
      });
    },
  });

  const localRequests = new WeakMap<Request, boolean>();

  const handleProjectApi = createProjectApiHandler({
    executor,
    previewManager,
    isLocalClient: (req) => localRequests.get(req) ?? true,
    broadcastUi,
    ensureWatcherFor,
    reloadWebBundle,
    getHubOutputLanguage: () => readHubConfig().outputLanguage,
    getGiteeAccessToken: () => resolveEffectiveGiteeToken(readHubConfig()),
    githubDeps: options.githubDeps,
    giteeDeps: options.giteeDeps,
  });

  const handleApi = createHubApiHandler({
    defaultRoot,
    hubMode,
    executor,
    nodeRegistry,
    nodeUpdates,
    serverStartedAt,
    revision,
    reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    handleProjectApi,
    options,
  });

  const server = Bun.serve<WsClientData>({
    hostname,
    port: options.port ?? 0,
    // 批准、Worktree 初始化（最长 5 分钟）与首次实施交接都可能超过 Bun 默认的 10 秒请求超时；
    // 超时会截断响应，使浏览器误以为操作失败。放宽到 Bun 允许的上限，避免批准成功后拿不到响应。
    idleTimeout: 255,
    async fetch(req, bunServer) {
      const url = new URL(req.url);
      const remoteAddress = bunServer.requestIP(req)?.address ?? null;
      const local = isLocalRequest(remoteAddress, req.headers.get("host"), hostname);
      localRequests.set(req, local);
      const authed = local || isAuthenticated(req);

      if (url.pathname === "/api/auth/status" && req.method === "GET") {
        return jsonResponse({ required: !local, authenticated: authed });
      }
      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        const lockedMs = loginLockRemainingMs(remoteAddress);
        if (lockedMs > 0) {
          return jsonResponse(
            { error: { code: "rate_limited", message: `登录尝试过于频繁，请 ${Math.ceil(lockedMs / 1000)} 秒后再试` } },
            429,
          );
        }
        let body: Record<string, unknown>;
        try {
          body = await readBody(req);
        } catch (error) {
          return jsonResponse(
            { error: { code: "invalid_input", message: error instanceof Error ? error.message : String(error) } },
            400,
          );
        }
        const password = typeof body.password === "string" ? body.password : "";
        if (!verifyLoginPassword(password, hubDir)) {
          recordLoginFailure(remoteAddress);
          return jsonResponse({ error: { code: "unauthorized", message: "密码错误" } }, 401);
        }
        clearLoginFailures(remoteAddress);
        return new Response(JSON.stringify({ authenticated: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": sessionCookieHeader(issueSessionToken(hubDir)),
          },
        });
      }
      if (url.pathname === "/api/auth/logout" && req.method === "POST") {
        return new Response(JSON.stringify({ authenticated: false }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": expiredSessionCookieHeader(),
          },
        });
      }

      if (!authed) {
        if (url.pathname.startsWith("/api/")) {
          return jsonResponse({ error: { code: "unauthorized", message: "需要登录；请在登录页输入访问密码" } }, 401);
        }
        if (url.pathname === "/ws") {
          return new Response("Unauthorized", { status: 401 });
        }
        // Static assets stay public so the login view itself can load.
      }
      const managementWrite = req.method === "POST" && (
        /^\/api\/hub\/nodes\/[^/]+\/(?:update|admission)$/.test(url.pathname) ||
        /^\/api\/requirements\/[^/]+\/archive$/.test(url.pathname) ||
        /^\/api\/hub\/management-operations\/[^/]+\/(?:reconcile|retire)$/.test(url.pathname));
      const managementRead = req.method === "GET" && (
        /^\/api\/hub\/nodes\/[^/]+\/diagnostics$/.test(url.pathname) ||
        url.pathname === "/api/hub/management-operations");
      if (managementWrite || managementRead) {
        const cookie = req.headers.get("cookie");
        const browserSession = local || (!!cookie && isAuthenticated(new Request(url, { headers: { cookie } })));
        if (!browserSession || (managementWrite && req.headers.get("origin") !== url.origin)) {
          return jsonResponse({ error: { code: "unauthorized", message: "Management requires a same-origin Hub browser session" } }, 403);
        }
      }

      if (url.pathname === "/ws") {
        const roleParam = url.searchParams.get("role");
        const role = roleParam === "node" ? "node" : "ui";
        let nodeId: string | undefined;
        let nodeMeta: WsClientData["nodeMeta"];
        if (role === "node") {
          const rawNodeId = (url.searchParams.get("nodeId") ?? "").trim();
          if (!isRemoteNodeId(rawNodeId)) {
            return new Response("Invalid nodeId", { status: 400 });
          }
          nodeId = rawNodeId;
          const cleanParam = (key: string, max: number) =>
            (url.searchParams.get(key) ?? "").replace(/[\0\r\n]/g, "").trim().slice(0, max);
          const version = cleanParam("version", 32);
          nodeMeta = {
            name: cleanParam("name", 120) || rawNodeId,
            hostname: cleanParam("hostname", 120) || rawNodeId,
            platform: cleanParam("platform", 32) || "linux",
            ...(version ? { workbenchVersion: version } : {}),
          };
        }
        const upgraded = bunServer.upgrade(req, {
          data: { role, id: randomUUID(), ...(nodeId ? { nodeId, nodeMeta } : {}) },
        });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname.startsWith("/api/")) {
        try {
          return await handleApi(req, url);
        } catch (error) {
          if (error instanceof WorkbenchError) {
            return jsonResponse({ error: error.toJSON() }, httpStatusForError(error.code));
          }
          return jsonResponse(
            {
              error: {
                code: "execution_failed",
                message: error instanceof Error ? error.message : String(error),
              },
            },
            500,
          );
        }
      }

      return webAssets.fetch(req, url);
    },
    websocket: {
      open(ws) {
        if (ws.data.role === "ui") {
          uiSockets.add(ws);
        } else if (ws.data.role === "node" && ws.data.nodeId) {
          const cfg = readHubConfig();
          nodeRegistry.registerSocket(ws, {
            nodeId: ws.data.nodeId,
            name: ws.data.nodeMeta?.name ?? ws.data.nodeId,
            hostname: ws.data.nodeMeta?.hostname ?? ws.data.nodeId,
            platform: ws.data.nodeMeta?.platform ?? "linux",
            workbenchVersion: ws.data.nodeMeta?.workbenchVersion,
            outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
            giteeAccessToken: resolveEffectiveGiteeToken(cfg),
            observability: cfg.observability,
            projectRoots: cfg.projects.filter((project) => project.nodeId === ws.data.nodeId).map((project) => project.root),
          });
          broadcastUi({ type: "hub.updated", reason: "node.connected", nodeId: ws.data.nodeId, at: Date.now() });
        }
      },
      message(ws, message) {
        if (ws.data.role === "node" && ws.data.nodeId) {
          nodeRegistry.handleMessage(ws, ws.data.nodeId, Buffer.isBuffer(message) ? message : String(message), {
            onTelemetry: (_nid, outcome) => {
              recordModelRunOutcome(outcome);
              broadcastUi({ type: "hub.updated", reason: "telemetry.updated", at: Date.now() });
            },
            onLedgerEntry: (nid, nodeName, entry) => {
              appendRunLedger(enrichLedgerEntry(entry, nid, nodeName));
            },
            onEvent: (nid, evt) => {
              const cfg = readHubConfig();
              const rootStr = typeof evt.root === "string" ? evt.root : "";
              const projectId = rootStr ? findProjectId(cfg, nid, rootStr) : undefined;
              broadcastUi({
                ...evt,
                nodeId: nid,
                ...(projectId ? { projectId } : {}),
              });
            },
            onStatusChanged: () => {
              broadcastUi({ type: "hub.updated", reason: "node.updated", nodeId: ws.data.nodeId, at: Date.now() });
            },
          });
        }
      },
      close(ws) {
        if (ws.data.role === "ui") {
          uiSockets.delete(ws);
        } else if (ws.data.role === "node" && ws.data.nodeId) {
          nodeRegistry.handleClose(ws, ws.data.nodeId, {
            onStatusChanged: () => {
              broadcastUi({ type: "hub.updated", reason: "node.disconnected", nodeId: ws.data.nodeId, at: Date.now() });
            },
          });
        }
      },
    },
  });

  const actualPort = server.port ?? 0;
  const serverUrl = hubBindUrl(hostname, actualPort);
  const info: ServerRuntimeInfo = {
    pid: process.pid,
    port: actualPort,
    url: serverUrl,
    root: defaultRoot,
    startedAt: Date.now(),
  };
  if (options.writeDiscovery !== false) {
    writeServerDiscovery(info);
  }
  if (hubMode) {
    const managedService = Boolean(process.env.INVOCATION_ID || process.env.XPC_SERVICE_NAME);
    writeDaemonInfo({
      pid: process.pid,
      port: actualPort,
      hostname,
      url: serverUrl,
      startedAt: info.startedAt,
      version: packageInfo.version,
      ...(managedService ? { managedService: true } : {}),
    });
  }

  return {
    port: actualPort,
    url: serverUrl,
    root: defaultRoot,
    stop() {
      handleApi.stop();
      unsubExecutor();
      executor.stopAllRuns();
      previewManager.stopAll();
      nodeUpdates.stop();
      nodeRegistry.stopAll();
      for (const timer of watchDebounces.values()) clearTimeout(timer);
      watchDebounces.clear();
      for (const w of watchers.values()) w.close();
      watchers.clear();
      if (options.writeDiscovery !== false) {
        removeServerDiscovery(defaultRoot, process.pid);
      }
      if (hubMode) {
        removeDaemonInfo(process.pid);
      }
      void server.stop(true);
    },
  };
}
