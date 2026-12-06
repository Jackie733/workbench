import { classifyWorkbenchFile, mergeUiFileChanges, type UiFileChanges } from "../core/ui_changes.ts";
import packageInfo from "../../package.json";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type { GiteeApiDeps } from "../core/gitee.ts";
import type { GitHubCommandDeps } from "../core/github.ts";
import { hubBindUrl } from "../core/net.ts";
import { WORKBENCH_DIR } from "../core/types.ts";
import { HubExecutor } from "../hub/executor.ts";
import { appendRunLedger, type RunLedgerEntry } from "../hub/ledger.ts";
import { PreviewManager } from "../hub/preview.ts";
import {
  findHubProjectByRoot,
  findHubProjectIdByRoot,
  isAutoRegistrableProjectRoot,
  readHubConfig,
  registerHubProject,
  removeDaemonInfo,
  resolveHubDir,
  syncHubProjectNameByRoot,
  writeDaemonInfo,
} from "../hub/registry.ts";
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
import { createHubApiHandler } from "./hub_api.ts";
import { createProjectApiHandler, httpStatusForError, jsonResponse, readBody } from "./project_api.ts";
import { removeServerDiscovery, writeServerDiscovery, type ServerRuntimeInfo } from "./runtime.ts";
import { createWebAssets } from "./web_assets.ts";

interface WsClientData {}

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
}): Promise<WorkbenchServerHandle> {
  const defaultRoot = canonicalRoot(options.root);
  const hubMode = options.hubMode === true;
  const hostname = options.hostname ?? "127.0.0.1";
  const hubDir = resolveHubDir();
  if (!isLoopbackBind(hostname)) ensureAuthCredentials(hubDir);
  const isAuthenticated = createSessionVerifier(hubDir);
  const webDir = options.webDir ?? path.resolve(import.meta.dir, "../web");
  const isDevWeb = process.env.WORKBENCH_DEV_WEB === "1";
  const enrichLedgerEntry = (entry: RunLedgerEntry): RunLedgerEntry => {
    const project = findHubProjectByRoot(entry.projectRoot);
    return { ...entry, ...(project ? { projectId: project.id, projectName: project.name } : {}) };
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
        appendRunLedger(enrichLedgerEntry(entry));
      },
    });

  if (hubMode && isAutoRegistrableProjectRoot(defaultRoot)) {
    registerHubProject(defaultRoot, { activate: false });
  }

  const recoveryRoots = hubMode
    ? [defaultRoot, ...readHubConfig().projects.map((p) => p.root)]
    : [defaultRoot];

  // Parallelize web asset bundling with orphan run recovery to cut cold startup latency.
  const [webAssets] = await Promise.all([
    createWebAssets(webDir, isDevWeb, (event) => broadcastUi(event)),
    executor.recoverOrphanedRuns(recoveryRoots).catch((err) => {
      console.error(`[workbench] orphan run recovery warning: ${err instanceof Error ? err.message : String(err)}`);
    }),
  ]);

  const uiSockets = new Set<ServerWebSocket<WsClientData>>();
  const watchers = new Map<string, fs.FSWatcher>();
  const watchDebounces = new Map<string, ReturnType<typeof setTimeout>>();

  const STREAM_BATCH_MS = 32;
  const pendingStreamEvents = new Map<string, Record<string, unknown>>();
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const sendPayloadToUi = (payload: string) => {
    for (const ws of uiSockets) {
      try {
        ws.send(payload);
      } catch {
        uiSockets.delete(ws);
      }
    }
  };

  const flushPendingStreamEvents = () => {
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    if (pendingStreamEvents.size === 0) return;
    if (uiSockets.size === 0) {
      pendingStreamEvents.clear();
      return;
    }
    for (const ev of pendingStreamEvents.values()) {
      sendPayloadToUi(JSON.stringify(ev));
    }
    pendingStreamEvents.clear();
  };

  const broadcastUi = (event: Record<string, unknown>) => {
    if (uiSockets.size === 0) return;
    const hasProjectId = typeof event.projectId === "string" && event.projectId.length > 0;
    const projectId = hasProjectId
      ? (event.projectId as string)
      : typeof event.root === "string" && hubMode
        ? findHubProjectIdByRoot(event.root)
        : undefined;
    const enriched = !hasProjectId && projectId ? { ...event, projectId } : event;

    const eventType = enriched.type;
    if (
      (eventType === "agent.run.delta" && typeof enriched.runId === "string" && typeof enriched.delta === "string") ||
      (eventType === "agent.run.output" && typeof enriched.runId === "string" && typeof enriched.chunk === "string")
    ) {
      const channel = typeof enriched.channel === "string" ? enriched.channel : "";
      const key = `${eventType}:${enriched.runId}:${channel}`;
      const existing = pendingStreamEvents.get(key);
      if (existing) {
        if (eventType === "agent.run.delta") {
          existing.delta = String(existing.delta ?? "") + enriched.delta;
        } else {
          existing.chunk = String(existing.chunk ?? "") + enriched.chunk;
        }
        existing.at = enriched.at;
      } else {
        pendingStreamEvents.set(key, { ...enriched });
      }
      if (!streamFlushTimer) {
        streamFlushTimer = setTimeout(flushPendingStreamEvents, STREAM_BATCH_MS);
      }
      return;
    }

    // Flush buffered stream deltas before lifecycle/other events to preserve event ordering.
    if (pendingStreamEvents.size > 0) {
      flushPendingStreamEvents();
    }
    sendPayloadToUi(JSON.stringify(enriched));
  };


  const { reloadWebBundle } = webAssets;

  const unsubExecutor = executor.subscribe((ev) => {
    if (uiSockets.size === 0) return;
    const projectId = hubMode && ev.root ? findHubProjectIdByRoot(ev.root) : undefined;
    const payload: Record<string, unknown> = {
      ...(ev as unknown as Record<string, unknown>),
      ...(projectId ? { projectId } : {}),
    };
    if (ev.approval && projectId) {
      payload.approval = { ...ev.approval, projectId };
    }
    broadcastUi(payload);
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
            broadcastUi({ type: "workbench.updated", reason: "fs", root: projectRoot, changes, at: Date.now() });
          }, 60),
        );
      });
      watchers.set(projectRoot, w);
    } catch {
      // Ignore watch errors on unsupported filesystems; API broadcasts still run.
    }
  };

  const closeWatcherFor = (projectRoot: string) => {
    const prevTimer = watchDebounces.get(projectRoot);
    if (prevTimer) clearTimeout(prevTimer);
    watchDebounces.delete(projectRoot);
    watchChanges.delete(projectRoot);
    const watcher = watchers.get(projectRoot);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
      watchers.delete(projectRoot);
    }
  };

  const syncAllWatchers = () => {
    if (hubMode) {
      const cfg = readHubConfig();
      for (const p of cfg.projects) {
        ensureWatcherFor(p.root);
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
    onProjectNameUpdated: hubMode
      ? (projectRoot, name) => {
          syncHubProjectNameByRoot(projectRoot, name);
        }
      : undefined,
    githubDeps: options.githubDeps,
    giteeDeps: options.giteeDeps,
  });

  const handleApi = createHubApiHandler({
    defaultRoot,
    hubMode,
    executor,
    reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews: (projectRoot) => {
      previewManager.stopProjectPreviews(projectRoot);
    },
    handleProjectApi,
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
      if (req.method === "POST" && /^\/api\/requirements\/REQ-\d{3,}\/archive$/.test(url.pathname)) {
        const origin = req.headers.get("origin");
        if ((origin !== null && origin !== url.origin) || req.headers.get("sec-fetch-site") === "cross-site") {
          return jsonResponse({ error: { code: "forbidden", message: "归档与恢复操作只接受同源浏览器请求" } }, 403);
        }
      }


      if (url.pathname === "/ws") {
        const role = url.searchParams.get("role");
        if (role !== null && role !== "ui") {
          return new Response("Unsupported WebSocket role", { status: 400 });
        }
        const upgraded = bunServer.upgrade(req, { data: {} });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname.startsWith("/api/")) {
        try {
          const response = await handleApi(req, url);
          // Thresholded gzip compression for JSON API payloads (>1 KB) when client accepts gzip.
          const acceptEncoding = req.headers.get("accept-encoding") ?? "";
          const contentType = response.headers.get("content-type") ?? "";
          if (
            response.status === 200 &&
            req.method !== "HEAD" &&
            /\bgzip\b/i.test(acceptEncoding) &&
            contentType.startsWith("application/json") &&
            !response.headers.has("content-encoding")
          ) {
            const rawBuf = new Uint8Array(await response.arrayBuffer());
            if (rawBuf.byteLength >= 1024) {
              const compressed = Bun.gzipSync(rawBuf);
              const headers = new Headers(response.headers);
              headers.set("Content-Encoding", "gzip");
              headers.set("Vary", "Accept-Encoding");
              headers.set("Content-Length", String(compressed.byteLength));
              return new Response(compressed, { status: response.status, headers });
            }
            return new Response(rawBuf, { status: response.status, headers: response.headers });
          }
          return response;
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
        uiSockets.add(ws);
      },
      message() {},
      close(ws) {
        uiSockets.delete(ws);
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
      for (const timer of watchDebounces.values()) clearTimeout(timer);
      watchDebounces.clear();
      if (streamFlushTimer) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      pendingStreamEvents.clear();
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
