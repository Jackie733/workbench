import { classifyWorkbenchFile, mergeUiFileChanges, type UiFileChanges } from "../../core/ui_changes.ts";
import packageInfo from "../../../package.json";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stageUpload } from "../../core/attachments.ts";
import { getProjectStatus, initProject } from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { atomicWriteJson, canonicalRoot } from "../../core/fs.ts";
import { DEFAULT_OUTPUT_LANGUAGE } from "../../core/language.ts";
import { isGitRevision, readSourceRevision } from "../../core/revision.ts";
import { WORKBENCH_DIR, type OutputLanguage } from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import {
  buildLocalProjectSnapshot, createProjectApiHandler, httpStatusForError, jsonResponse, type LocalProjectSnapshot,
} from "../../server/project_api.ts";
import { HubExecutor } from "../executor.ts";
import { scanProjectRunLedgerEntries, type RunLedgerEntry } from "../ledger.ts";
import { browseDirectory, resolveHubDir } from "../registry.ts";
import { buildInitialProjectRouting } from "../routing.ts";
import type { HubObservabilityConfig } from "../types.ts";
import { buildNodeWebSocketUrl, ledgerPayloadDigest, type NodeClientHandle, type NodeClientOptions, type NodeRpcRequest, type NodeRpcResponse } from "./protocol.ts";
import { NODE_CAPABILITIES } from "../types.ts";
import { NodeAdmissionStore, projectNodeDiagnostics, requiresNodeAdmission, validateNodeAdmissionInput } from "../node_management.ts";
import { requiredNodeCapability } from "./protocol.ts";

/**
 * Starts the lightweight outbound Workbench Node client (designed for Windows WSL2).
 * Serves no HTTP port, compiles no Web bundle, and runs no RSI sandboxes.
 */
export function startWorkbenchNodeClient(options: NodeClientOptions): NodeClientHandle {
  const nodeId = options.nodeId.trim();
  const nodeName = options.nodeName.trim() || nodeId;
  const hostname = os.hostname();
  const platform = process.platform;
  const version = packageInfo.version;
  const revision = readSourceRevision();
  try {
    options.updates?.reconcile?.(revision);
  } catch (error) {
    console.error("Node update reconciliation failed:", error);
  }
  const wsUrl = buildNodeWebSocketUrl(options.hubUrl, { nodeId, nodeName, hostname, platform, version });

  let syncedPrefs: {
    outputLanguage: OutputLanguage;
    giteeAccessToken: string | null;
    observability?: HubObservabilityConfig;
  } = {
    outputLanguage: DEFAULT_OUTPUT_LANGUAGE,
    giteeAccessToken: null,
    observability: undefined,
  };

  let ws: WebSocket | null = null;
  let connected = false;
  let stopped = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const connectedWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  // Scope delivery state to this Hub and node identity, not the transient socket.
  const ledgerScope = createHash("sha256").update(`${new URL(wsUrl).origin}\n${nodeId}`).digest("hex");
  const pendingLedgerDir = path.join(resolveHubDir(), "telemetry", "node-pending", ledgerScope);
  fs.mkdirSync(pendingLedgerDir, { recursive: true, mode: 0o700 });
  const acknowledgedLedgerDir = path.join(pendingLedgerDir, "acknowledged");
  fs.mkdirSync(acknowledgedLedgerDir, { recursive: true, mode: 0o700 });
  const ledgerKey = (runId: string) => createHash("sha256").update(runId).digest("hex");
  const receiptPath = (runId: string) => path.join(acknowledgedLedgerDir, `${ledgerKey(runId)}.ack`);
  const hasReceipt = (runId: string, payloadDigest: string): boolean => {
    const filePath = receiptPath(runId);
    if (!fs.existsSync(filePath)) return false;
    const receipt: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isRecord(receipt) && receipt.payloadDigest === payloadDigest;
  };
  const rootsPath = path.join(pendingLedgerDir, "projects");
  const knownProjectRoots = new Set<string>();
  const scannedProjectRoots = new Set<string>();
  if (fs.existsSync(rootsPath)) {
    try {
      const roots: unknown = JSON.parse(fs.readFileSync(rootsPath, "utf8"));
      if (Array.isArray(roots)) for (const root of roots) {
        if (typeof root === "string" && root) knownProjectRoots.add(root);
      }
    } catch (error) {
      console.error("Pending ledger project discovery failed:", error);
    }
  }
  let ledgerFlight: { socket: WebSocket; runId: string; payloadDigest: string; filePath: string; sentAt: number } | null = null;

  const flushLedger = (): void => {
    if (stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (ledgerFlight && ledgerFlight.socket === ws && Date.now() - ledgerFlight.sentAt < 5_000) return;
    ledgerFlight = null;
    // Stream directory entries instead of building an unbounded in-memory backlog.
    const dir = fs.opendirSync(pendingLedgerDir);
    try {
      let file: fs.Dirent | null;
      while ((file = dir.readSync())) {
        if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
        const filePath = path.join(pendingLedgerDir, file.name);
        const entry = JSON.parse(fs.readFileSync(filePath, "utf8")) as RunLedgerEntry;
        const payloadDigest = ledgerPayloadDigest(entry);
        if (hasReceipt(entry.runId, payloadDigest)) {
          // A crash between receipt persistence and pending deletion is harmless.
          fs.unlinkSync(filePath);
          continue;
        }
        ledgerFlight = { socket: ws, runId: entry.runId, payloadDigest, filePath, sentAt: Date.now() };
        try {
          ws.send(JSON.stringify({ type: "node.run_ledger", entry }));
        } catch {
          ledgerFlight = null;
        }
        return;
      }
    } finally {
      dir.closeSync();
    }
  };

  const retryLedger = (): void => {
    try {
      flushLedger();
    } catch (error) {
      console.error("Pending run ledger replay failed:", error);
    }
  };
  const ledgerRetryTimer = setInterval(retryLedger, 5_000);
  ledgerRetryTimer.unref?.();

  const queueLedger = (entry: RunLedgerEntry): void => {
    const payloadDigest = ledgerPayloadDigest(entry);
    if (hasReceipt(entry.runId, payloadDigest)) return;
    const filePath = path.join(pendingLedgerDir, `${ledgerKey(entry.runId)}.json`);
    if (!fs.existsSync(filePath) ||
        ledgerPayloadDigest(JSON.parse(fs.readFileSync(filePath, "utf8")) as RunLedgerEntry) !== payloadDigest) {
      // Keep the latest revision on disk even while an older revision is awaiting its ack.
      atomicWriteJson(filePath, entry, 0o600);
    }
    retryLedger();
  };

  const recoverProjectLedger = (projectRoot: string): void => {
    if (scannedProjectRoots.has(projectRoot)) return;
    scanProjectRunLedgerEntries([{ root: projectRoot }], nodeId, (entry) => {
      // Historical reconstruction lacks some live-only fields: never downgrade known deliveries.
      if (fs.existsSync(receiptPath(entry.runId)) ||
          fs.existsSync(path.join(pendingLedgerDir, `${ledgerKey(entry.runId)}.json`))) return;
      queueLedger(entry);
    });
    scannedProjectRoots.add(projectRoot);
  };

  const rememberProjectRoot = (projectRoot: string): void => {
    if (!knownProjectRoots.has(projectRoot)) {
      knownProjectRoots.add(projectRoot);
      atomicWriteJson(rootsPath, [...knownProjectRoots], 0o600);
    }
    recoverProjectLedger(projectRoot);
  };

  const sendEnvelope = (payload: Record<string, unknown>): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing socket.
    }
  };

  const executor =
    options.executor ??
    new HubExecutor({
      nodeId,
      initialHarnesses: options.initialHarnesses,
      commandBuilder: options.commandBuilder,
      getHubPreferences: () => syncedPrefs,
      onTelemetryOutcome: (outcome) => {
        sendEnvelope({ type: "node.telemetry", outcome });
      },
      onLedgerEntry: queueLedger,
    });

  const watchers = new Map<string, fs.FSWatcher>();
  const watchDebounces = new Map<string, ReturnType<typeof setTimeout>>();

  const watchChanges = new Map<string, UiFileChanges>();

  const ensureWatcherFor = (projectRoot: string) => {
    rememberProjectRoot(projectRoot);
    if (watchers.has(projectRoot)) return;
    const wbDir = path.join(projectRoot, WORKBENCH_DIR);
    if (!fs.existsSync(wbDir)) return;
    try {
      const watcher = fs.watch(wbDir, { recursive: true }, (eventType, filename) => {
        const change = classifyWorkbenchFile(typeof filename === "string" ? filename : null, eventType);
        if (!change) return;
        watchChanges.set(projectRoot, mergeUiFileChanges(watchChanges.get(projectRoot), change));
        const prev = watchDebounces.get(projectRoot);
        if (prev) clearTimeout(prev);
        watchDebounces.set(
          projectRoot,
          setTimeout(() => {
            const changes = watchChanges.get(projectRoot);
            watchChanges.delete(projectRoot);
            watchDebounces.delete(projectRoot);
            sendEnvelope({
              type: "node.event",
              event: { type: "workbench.updated", reason: "fs", root: projectRoot, nodeId, changes, at: Date.now() },
            });
          }, 60),
        );
      });
      watchers.set(projectRoot, watcher);
    } catch {
      // Ignore unsupported watch filesystems.
    }
  };

  const unsubExecutor = executor.subscribe((ev) => {
    sendEnvelope({
      type: "node.event",
      event: ev as unknown as Record<string, unknown>,
    });
  });

  const handleProjectApi = createProjectApiHandler({
    executor,
    broadcastUi: (event) => {
      sendEnvelope({ type: "node.event", event });
    },
    ensureWatcherFor,
    reloadWebBundle: async () => ({ reloaded: false }),
    getHubOutputLanguage: () => syncedPrefs.outputLanguage,
    getGiteeAccessToken: () => syncedPrefs.giteeAccessToken ?? process.env.GITEE_ACCESS_TOKEN ?? null,
    githubDeps: options.githubDeps,
    giteeDeps: options.giteeDeps,
  });

  let inFlight = 0;
  let inFlightProjectRequests = 0;
  let queued: { id: string; until: number } | undefined;
  const admissionStore = new NodeAdmissionStore(resolveHubDir(), ledgerScope);
  const updateBlocksWork = (): boolean => {
    if (queued && (queued.until <= Date.now() || options.updates?.read()?.id === queued.id)) queued = undefined;
    return Boolean(queued || options.updates?.blocksWork(revision));
  };
  const removeAdmissionGuard = executor.addRunAdmissionGuard(() => {
    admissionStore.assertWorkAllowed();
    if (updateBlocksWork()) {
      throw new WorkbenchError("node_paused", "Node update in progress or requires repair", { messageKey: "error.nodeUpdating" });
    }
  });

  const handleRpc = async (req: NodeRpcRequest, work: boolean): Promise<NodeRpcResponse> => {
    try {
      const capability = requiredNodeCapability(req);
      if (capability && !NODE_CAPABILITIES.includes(capability)) {
        throw new WorkbenchError("capability_unsupported", "Unsupported node management capability");
      }
      if (req.kind === "management_diagnostics" || req.kind === "management_admission") {
        const allowed = req.kind === "management_diagnostics"
          ? ["type", "reqId", "kind"] : ["type", "reqId", "kind", "paused", "expectedRevision", "operationId"];
        if (Object.keys(req).some((key) => !allowed.includes(key))) {
          throw new WorkbenchError("invalid_input", "Unexpected node management options");
        }
        if (req.kind === "management_diagnostics") {
          return { type: "node.rpc.response", reqId: req.reqId, status: 200,
            bodyJson: projectNodeDiagnostics(admissionStore, { sourceRevision: revision,
              activeRunCount: executor.getActiveRuns().length, inFlightProjectRequests,
              updatePhase: options.updates?.read()?.phase ?? null, updateBlocksWork: updateBlocksWork() }) };
        }
        validateNodeAdmissionInput(req);
        if (updateBlocksWork()) throw new WorkbenchError("node_paused", "Node update blocks admission changes", { messageKey: "error.nodeUpdating" });
        const result = admissionStore.set(req);
        sendEnvelope({ type: "node.event", event: { type: "hub.updated", reason: "node.admission", nodeId, at: Date.now() } });
        return { type: "node.rpc.response", reqId: req.reqId, status: 200, bodyJson: result };
      }
      if (req.kind === "update_status" && options.updates) {
        return { type: "node.rpc.response", reqId: req.reqId, status: 200, bodyJson: options.updates.read() ?? null };
      }
      if (req.kind === "update_start" && options.updates) {
        if (!revision || !isGitRevision(req.revision) || !req.updateId || req.revision === revision) {
          throw new WorkbenchError("invalid_input", "Invalid or already running node revision");
        }
        const report = options.updates.read();
        const launching = queued && queued.until > Date.now() && queued.id !== report?.id;
        const preparing = report?.phase === "preparing" && options.updates.blocksWork(revision);
        if (launching || preparing || inFlight || executor.getPendingRunCount() || executor.getActiveRuns().length) {
          throw new WorkbenchError("revision_conflict", "The node is busy; wait for current requests, tasks or updates to finish");
        }
        queued = { id: req.updateId, until: Date.now() + 20_000 };
        try {
          await options.updates.start(req.updateId, req.revision, revision);
        } catch (error) {
          queued = undefined;
          throw error;
        }
        return { type: "node.rpc.response", reqId: req.reqId, status: 202 };
      }
      if (work && updateBlocksWork()) {
        throw new WorkbenchError("revision_conflict", "Node update in progress or requires repair; work is paused");
      }
      if (requiresNodeAdmission(req)) admissionStore.assertWorkAllowed();
      if (req.kind === "browse") {
        const result = browseDirectory(req.path);
        return { type: "node.rpc.response", reqId: req.reqId, status: 200, bodyJson: result };
      }

      if (req.kind === "register_probe") {
        const base = canonicalRoot(req.root ?? "");
        if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
          throw new WorkbenchError("invalid_path", `目录不存在或不可访问: ${req.root ?? ""}`);
        }
        const statusBefore = getProjectStatus(base);
        let projectName = req.name?.trim() || statusBefore.project?.name;
        if ((req.initPrivacy === "local" || req.initPrivacy === "tracked") && !statusBefore.initialized) {
          const nodeHarnesses = await executor.getHarnesses(false, true);
          const meta = await initProject(base, {
            name: projectName,
            privacyMode: req.initPrivacy,
            routing: buildInitialProjectRouting(nodeHarnesses),
          });
          projectName = meta.name;
        }
        ensureWatcherFor(base);
        const statusAfter = getProjectStatus(base);
        return {
          type: "node.rpc.response",
          reqId: req.reqId,
          status: 200,
          bodyJson: {
            root: base,
            name: projectName || path.basename(base) || "project",
            initialized: statusAfter.initialized,
            isGitRepo: fs.existsSync(path.join(base, ".git")),
          },
        };
      }

      if (req.kind === "projects_snapshot") {
        const roots = Array.isArray(req.roots) ? req.roots : [];
        const snapshots: Record<string, LocalProjectSnapshot> = {};
        await Promise.all(
          roots.map(async (r) => {
            try {
              const base = canonicalRoot(r);
              ensureWatcherFor(base);
              snapshots[r] = await buildLocalProjectSnapshot(base, executor);
            } catch {
              snapshots[r] = {
                initialized: false,
                isGitRepo: false,
                activeCount: 0,
                decisionCount: 0,
                runningCount: 0,
              };
            }
          }),
        );
        return { type: "node.rpc.response", reqId: req.reqId, status: 200, bodyJson: { snapshots } };
      }

      if (req.kind === "refresh_harnesses") {
        const harnesses = await executor.getHarnesses(true);
        sendEnvelope({ type: "node.harnesses", harnesses });
        return { type: "node.rpc.response", reqId: req.reqId, status: 200, bodyJson: { harnesses } };
      }

      if (req.kind === "upload_stage") {
        const files = (req.files ?? []).map((f) => ({
          name: f.name,
          bytes: Buffer.from(f.bytesBase64, "base64"),
        }));
        const attachments = stageUpload(files);
        return { type: "node.rpc.response", reqId: req.reqId, status: 201, bodyJson: { attachments } };
      }

      if (req.kind === "project_http") {
        if (req.outputLanguage || req.giteeAccessToken !== undefined || req.observability !== undefined) {
          syncedPrefs = {
            outputLanguage: req.outputLanguage ?? syncedPrefs.outputLanguage,
            giteeAccessToken:
              req.giteeAccessToken !== undefined ? req.giteeAccessToken : syncedPrefs.giteeAccessToken,
            observability: req.observability !== undefined ? req.observability : syncedPrefs.observability,
          };
        }
        const base = canonicalRoot(req.projectRoot ?? "");
        ensureWatcherFor(base);
        const method = (req.method ?? "GET").toUpperCase();
        const url = new URL(`${req.pathname ?? "/"}${req.search ?? ""}`, "http://workbench.node");
        const webReq = new Request(url.toString(), {
          method,
          headers: { "Content-Type": "application/json" },
          ...(method !== "GET" && method !== "HEAD" && req.bodyText !== undefined ? { body: req.bodyText } : {}),
        });
        const resp = (await handleProjectApi(webReq, url, base)) ??
          jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${url.pathname}` } }, 404);
        const headers: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          headers[k] = v;
        });
        const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/json")) {
          const text = await resp.text();
          let bodyJson: unknown = {};
          try {
            bodyJson = text ? JSON.parse(text) : {};
          } catch {
            bodyJson = { raw: text };
          }
          return {
            type: "node.rpc.response",
            reqId: req.reqId,
            status: resp.status,
            headers,
            bodyJson,
          };
        }
        const bytes = Buffer.from(await resp.arrayBuffer());
        return {
          type: "node.rpc.response",
          reqId: req.reqId,
          status: resp.status,
          headers,
          bodyBase64: bytes.toString("base64"),
        };
      }

      throw new WorkbenchError("invalid_input", `未知远程节点请求类型: ${String((req as { kind?: unknown }).kind)}`);
    } catch (error) {
      if (error instanceof WorkbenchError) {
        return {
          type: "node.rpc.response",
          reqId: req.reqId,
          status: httpStatusForError(error.code),
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          bodyJson: { error: error.toJSON() },
        };
      }
      return {
        type: "node.rpc.response",
        reqId: req.reqId,
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        bodyJson: {
          error: {
            code: "execution_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        },
      };
    }
  };

  const connect = () => {
    if (stopped) return;
    const headers: Record<string, string> = {};
    if (options.token?.trim()) {
      headers.Authorization = `Bearer ${options.token.trim()}`;
    }
    // Bun's WebSocket constructor accepts `{ headers }` at runtime even though DOM typings only list protocols.
    const socket =
      Object.keys(headers).length > 0
        ? new WebSocket(wsUrl, { headers } as unknown as string[])
        : new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener("open", () => {
      if (stopped || ws !== socket) return;
      ledgerFlight = null;
      retryLedger();
      void (async () => {
        const quick = await executor.getHarnesses(false, true);
        if (ws !== socket || stopped || socket.readyState !== WebSocket.OPEN) return;
        sendEnvelope({
          type: "node.hello",
          nodeId,
          name: nodeName,
          hostname,
          platform,
          workbenchVersion: version,
          revision,
          updateEnabled: Boolean(options.updates && revision),
          capabilities: [...NODE_CAPABILITIES],
          harnesses: quick,
          activeRuns: executor.getActiveRuns(),
        });
        connected = true;
        reconnectAttempt = 0;
        options.onConnected?.();
        while (connectedWaiters.length > 0) {
          const w = connectedWaiters.shift()!;
          clearTimeout(w.timer);
          w.resolve();
        }
        // Refresh full CLI models in the background and push updated catalog.
        const full = await executor.getHarnesses(true);
        if (ws === socket && !stopped && socket.readyState === WebSocket.OPEN) {
          sendEnvelope({ type: "node.harnesses", harnesses: full });
        }
      })().catch(() => {});
    });

    socket.addEventListener("message", (ev) => {
      if (stopped || ws !== socket) return;
      let parsed: Record<string, unknown>;
      try {
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const raw = JSON.parse(text) as unknown;
        if (!isRecord(raw)) return;
        parsed = raw;
      } catch {
        return;
      }

      if (parsed.type === "node.ping") {
        sendEnvelope({ type: "node.pong", ts: parsed.ts ?? Date.now() });
        return;
      }

      if (parsed.type === "node.run_ledger.ack" && typeof parsed.runId === "string") {
        if (ledgerFlight?.socket !== socket || ledgerFlight.runId !== parsed.runId ||
            ledgerFlight.payloadDigest !== parsed.payloadDigest) return;
        try {
          atomicWriteJson(receiptPath(ledgerFlight.runId),
            { runId: ledgerFlight.runId, payloadDigest: ledgerFlight.payloadDigest }, 0o600);
          const pending = JSON.parse(fs.readFileSync(ledgerFlight.filePath, "utf8")) as RunLedgerEntry;
          // An older in-flight ack must never discard a newer corrected payload.
          if (ledgerPayloadDigest(pending) === ledgerFlight.payloadDigest) fs.unlinkSync(ledgerFlight.filePath);
          ledgerFlight = null;
          retryLedger();
        } catch (error) {
          // Preserve the in-flight state on deletion failure; replay is idempotent.
          console.error("Pending run ledger acknowledgement failed:", error);
        }
        return;
      }

      if (parsed.type === "node.welcome" || parsed.type === "node.config.sync") {
        if (
          typeof parsed.outputLanguage === "string" ||
          parsed.giteeAccessToken !== undefined ||
          (parsed.observability && isRecord(parsed.observability))
        ) {
          syncedPrefs = {
            outputLanguage: (typeof parsed.outputLanguage === "string"
              ? parsed.outputLanguage
              : syncedPrefs.outputLanguage) as OutputLanguage,
            giteeAccessToken:
              parsed.giteeAccessToken !== undefined
                ? typeof parsed.giteeAccessToken === "string" && parsed.giteeAccessToken.trim()
                  ? parsed.giteeAccessToken.trim()
                  : null
                : syncedPrefs.giteeAccessToken,
            observability:
              parsed.observability && isRecord(parsed.observability)
                ? (parsed.observability as unknown as HubObservabilityConfig)
                : syncedPrefs.observability,
          };
        }
        if (parsed.type === "node.welcome" && Array.isArray(parsed.projectRoots)) {
          for (const root of parsed.projectRoots) {
            if (typeof root !== "string" || !root) continue;
            try {
              ensureWatcherFor(canonicalRoot(root));
            } catch (error) {
              console.error("Remote historical ledger recovery failed:", error);
            }
          }
        }
        return;
      }

      if (parsed.type === "node.rpc.request" && typeof parsed.reqId === "string") {
        const request = parsed as unknown as NodeRpcRequest;
        const work = request.kind === "project_http" || request.kind === "register_probe" || request.kind === "upload_stage";
        if (work) inFlight++;
        if (request.kind === "project_http") inFlightProjectRequests++;
        void handleRpc(request, work).then((resp) => {
          if (ws === socket && !stopped) sendEnvelope(resp as unknown as Record<string, unknown>);
        }).finally(() => {
          if (work) inFlight--;
          if (request.kind === "project_http") inFlightProjectRequests--;
        });
      }
    });

    socket.addEventListener("close", (ev) => {
      if (ws !== socket) return;
      const wasConnected = connected;
      connected = false;
      ledgerFlight = null;
      ws = null;
      if (wasConnected) {
        options.onDisconnected?.(ev.reason || `code ${ev.code}`);
      } else if (!stopped) {
        options.onConnectionFailed?.(`WebSocket 握手失败（${ev.reason || `code ${ev.code}`}）`);
      }
      if (!stopped) {
        const base = options.reconnectBaseMs ?? 1000;
        const delayMs = Math.min(15_000, base * Math.pow(2, Math.min(reconnectAttempt, 4)));
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connect, delayMs);
        reconnectTimer.unref?.();
      }
    });

    socket.addEventListener("error", () => {
      // Close event handles cleanup & reconnect scheduling.
    });
  };

  // Recover authoritative state before opening the socket; replay remains disk-backed.
  for (const root of knownProjectRoots) {
    try {
      recoverProjectLedger(root);
    } catch (error) {
      console.error("Remote historical ledger recovery failed:", error);
    }
  }

  connect();

  return {
    nodeId,
    nodeName,
    isConnected: () => connected,
    waitUntilConnected(timeoutMs = 10_000): Promise<void> {
      if (connected) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = connectedWaiters.indexOf(entry);
            if (idx >= 0) connectedWaiters.splice(idx, 1);
            reject(new WorkbenchError("execution_failed", `连接 Hub 超时: ${options.hubUrl}`));
          }, timeoutMs),
        };
        connectedWaiters.push(entry);
      });
    },
    stop() {
      stopped = true;
      clearInterval(ledgerRetryTimer);
      ledgerFlight = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      while (connectedWaiters.length > 0) {
        const w = connectedWaiters.shift()!;
        clearTimeout(w.timer);
        w.reject(new WorkbenchError("execution_failed", "远程节点已停止"));
      }
      unsubExecutor();
      removeAdmissionGuard();
      executor.stopAllRuns();
      for (const t of watchDebounces.values()) clearTimeout(t);
      watchDebounces.clear();
      for (const w of watchers.values()) w.close();
      watchers.clear();
      try {
        ws?.close(1000, "node_stopped");
      } catch {
        // Ignore close errors.
      }
      ws = null;
      connected = false;
    },
  };
}
