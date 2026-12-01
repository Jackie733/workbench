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
import { classifyWorkbenchWatchPath, mergeWorkbenchWatchPaths } from "../core/watch_events.ts";
import { HubExecutor } from "../hub/executor.ts";
import { appendRunLedger, type RunLedgerEntry } from "../hub/ledger.ts";
import { RemoteNodeRegistry } from "../hub/node_bridge.ts";
import { NodeUpdates } from "../hub/node_updates.ts";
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
  const watchPending = new Map<string, Set<string>>();
  const localProjectIds = new Map<string, string>();
  const projectIdsByNodeRoot = new Map<string, string>();

  const refreshProjectIdIndex = () => {
    if (!hubMode) return;
    const cfg = readHubConfig();
    localProjectIds.clear();
    projectIdsByNodeRoot.clear();
    for (const project of cfg.projects) {
      const nodeId = isLocalNodeId(project.nodeId) ? LOCAL_NODE_ID : project.nodeId!;
      projectIdsByNodeRoot.set(`${nodeId}::${project.root}`, project.id);
      if (nodeId === LOCAL_NODE_ID) localProjectIds.set(project.root, project.id);
    }
  };
  refreshProjectIdIndex();

  const broadcastUi = (event: Record<string, unknown>) => {
    const payload = JSON.stringify(event);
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
    const projectId = localProjectIds.get(ev.root);
    broadcastUi({
      ...(ev as unknown as Record<string, unknown>),
      nodeId: LOCAL_NODE_ID,
      ...(projectId ? { projectId } : {}),
    });
  });

  const ensureWatcherFor = (projectRoot: string) => {
    if (hubMode && !localProjectIds.has(projectRoot)) refreshProjectIdIndex();
    if (watchers.has(projectRoot)) return;
    const wbDir = path.join(projectRoot, WORKBENCH_DIR);
    if (!fs.existsSync(wbDir)) return;
    try {
      const w = fs.watch(wbDir, { recursive: true }, (_eventType, filename) => {
        const relativePath = typeof filename === "string" ? filename : "*";
        // Ignore live run artifacts before touching the debounce timer so a busy
        // run cannot keep postponing requirement-level refreshes.
        if (!classifyWorkbenchWatchPath(relativePath)) return;
        let pending = watchPending.get(projectRoot);
        if (!pending) {
          pending = new Set();
          watchPending.set(projectRoot, pending);
        }
        pending.add(relativePath);
        clearTimeout(watchDebounces.get(projectRoot));
        watchDebounces.set(
          projectRoot,
          setTimeout(() => {
            watchDebounces.delete(projectRoot);
            const paths = watchPending.get(projectRoot);
            watchPending.delete(projectRoot);
            if (!paths) return;
            const change = mergeWorkbenchWatchPaths(paths);
            if (!change) return;
            const projectId = localProjectIds.get(projectRoot);
            broadcastUi({
              type: "workbench.updated",
              reason: "fs",
              root: projectRoot,
              nodeId: LOCAL_NODE_ID,
              ...(change.kind === "project"
                ? { scope: "project" }
                : { scope: "requirements", requirementIds: change.requirementIds }),
              ...(projectId ? { projectId } : {}),
              at: Date.now(),
            });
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

  const handleProjectApi = createProjectApiHandler({
    executor,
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
    refreshProjectIndex: refreshProjectIdIndex,
    handleProjectApi,
    options,
  });

  const server = Bun.serve<WsClientData>({
    hostname,
    port: options.port ?? 0,
    async fetch(req, bunServer) {
      const url = new URL(req.url);
      const remoteAddress = bunServer.requestIP(req)?.address ?? null;
      const local = isLocalRequest(remoteAddress, req.headers.get("host"), hostname);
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
      if (req.method === "POST" && /^\/api\/hub\/nodes\/[^/]+\/update$/.test(url.pathname)) {
        const cookie = req.headers.get("cookie");
        // A node bearer credential is not a browser session, and cross-origin forms cannot trigger updates.
        if (req.headers.get("origin") !== url.origin ||
            (!local && (!cookie || !isAuthenticated(new Request(url, { headers: { cookie } }))))) {
          return jsonResponse({ error: { code: "unauthorized", message: "Node updates require a same-origin Hub browser session" } }, 403);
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
              const rootStr = typeof evt.root === "string" ? evt.root : "";
              const projectId = rootStr ? projectIdsByNodeRoot.get(`${nid}::${rootStr}`) : undefined;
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
      nodeUpdates.stop();
      nodeRegistry.stopAll();
      for (const timer of watchDebounces.values()) clearTimeout(timer);
      watchDebounces.clear();
      watchPending.clear();
      localProjectIds.clear();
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
