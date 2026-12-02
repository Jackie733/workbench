import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { WorkbenchError } from "../../core/errors.ts";
import { isGitRevision } from "../../core/revision.ts";
import type { AgentAction, AgentRunRecord, OutputLanguage } from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import type { TelemetryOutcomeInput } from "../executor.ts";
import type { RunLedgerEntry } from "../ledger.ts";
import { enrichAgentRunRecord } from "../pricing.ts";
import { formatNodeLabel, readHubConfig } from "../registry.ts";
import type { HarnessInfo, HubObservabilityConfig, RemoteNodeInfo } from "../types.ts";
import { ledgerPayloadDigest, type NodeRpcRequest, type NodeRpcResponse, type RemoteNodeCallbacks } from "./protocol.ts";
import { filterNodeCapabilities, requiredNodeCapability } from "./protocol.ts";
import { NodeInventory, isValidNodeHello } from "../node_inventory.ts";

interface PendingRpc {
  resolve: (res: NodeRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedNode {
  ws: ServerWebSocket<any>;
  info: RemoteNodeInfo;
  pendingRpcs: Map<string, PendingRpc>;
  managementRequests: Map<string, Omit<NodeRpcRequest, "type" | "reqId">>;
}

/**
 * Hub-side registry of outbound-connected remote Workbench nodes (e.g. Windows WSL2).
 * Routes project API calls, filesystem browsing, and attachment staging over the active WebSocket.
 */
export class RemoteNodeRegistry {
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly pingTimer: ReturnType<typeof setInterval>;
  private readonly inventory = new NodeInventory();
  private readonly rpcResponseObservers = new Set<(nodeId: string, payload: Omit<NodeRpcRequest, "type" | "reqId">, response: NodeRpcResponse) => void>();

  constructor() {
    this.pingTimer = setInterval(() => {
      const now = Date.now();
      for (const entry of this.nodes.values()) {
        try {
          entry.ws.send(JSON.stringify({ type: "node.ping", ts: now }));
        } catch {
          // Close handler will clean up unreachable sockets.
        }
      }
    }, 15_000);
    this.pingTimer.unref?.();
  }

  addRpcResponseObserver(observer: (nodeId: string, payload: Omit<NodeRpcRequest, "type" | "reqId">, response: NodeRpcResponse) => void): () => void {
    this.rpcResponseObservers.add(observer);
    return () => this.rpcResponseObservers.delete(observer);
  }

  managementWarnings(): string[] { return this.inventory.warnings(); }

  listKnownNodes(): RemoteNodeInfo[] {
    const nodes = new Map(this.inventory.list().map((node) => [node.nodeId, node]));
    for (const node of this.listConnectedNodes()) nodes.set(node.nodeId, node);
    return [...nodes.values()];
  }

  registerSocket(
    ws: ServerWebSocket<any>,
    meta: {
      nodeId: string;
      name: string;
      hostname: string;
      platform: string;
      workbenchVersion?: string;
      outputLanguage: OutputLanguage;
      giteeAccessToken?: string | null;
      observability?: HubObservabilityConfig;
      projectRoots?: string[];
    },
  ): void {
    const prev = this.nodes.get(meta.nodeId);
    if (prev && prev.ws !== ws) {
      this.inventory.observe(prev.info, true);
      this.rejectPending(prev, `远程节点 ${meta.name} 已建立新连接`);
      try {
        prev.ws.close(1000, "replaced_by_newer_node");
      } catch {
        // Ignore close errors.
      }
    }
    const now = Date.now();
    this.nodes.set(meta.nodeId, {
      ws,
      info: {
        nodeId: meta.nodeId,
        name: formatNodeLabel(meta.name || meta.nodeId),
        isLocal: false,
        hostname: meta.hostname || meta.nodeId,
        platform: meta.platform || "linux",
        connected: true,
        connectedAt: now,
        lastSeenAt: now,
        harnesses: prev?.info.harnesses ?? [],
        activeRuns: [],
        workbenchVersion: meta.workbenchVersion,
        capabilities: [],
        managementReady: false,
      },
      pendingRpcs: new Map(),
      managementRequests: new Map(),
    });
    try {
      ws.send(
        JSON.stringify({
          type: "node.welcome",
          nodeId: meta.nodeId,
          outputLanguage: meta.outputLanguage,
          giteeAccessToken: meta.giteeAccessToken ?? null,
          ...(meta.observability ? { observability: meta.observability } : {}),
          projectRoots: meta.projectRoots ?? [],
        }),
      );
    } catch {
      // Ignore send failure on closing socket.
    }
  }

  handleMessage(ws: ServerWebSocket<any>, nodeId: string, message: string | Buffer, cb: RemoteNodeCallbacks): void {
    const entry = this.nodes.get(nodeId);
    if (!entry || entry.ws !== ws) return;

    let parsed: Record<string, unknown>;
    try {
      const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
      const raw = JSON.parse(text) as unknown;
      if (!isRecord(raw)) return;
      parsed = raw;
    } catch {
      return;
    }

    entry.info.lastSeenAt = Date.now();

    if (parsed.type === "node.pong") {
      return;
    }

    if (parsed.type === "node.hello") {
      if (!isValidNodeHello({ ...entry.info, ...parsed })) return;
      if (typeof parsed.name === "string" && parsed.name.trim()) entry.info.name = formatNodeLabel(parsed.name.trim());
      if (typeof parsed.hostname === "string" && parsed.hostname.trim()) entry.info.hostname = parsed.hostname.trim();
      if (typeof parsed.platform === "string" && parsed.platform.trim()) entry.info.platform = parsed.platform.trim();
      if (typeof parsed.workbenchVersion === "string") entry.info.workbenchVersion = parsed.workbenchVersion;
      if (isGitRevision(parsed.revision)) entry.info.revision = parsed.revision.toLowerCase();
      else delete entry.info.revision;
      entry.info.updateEnabled = parsed.updateEnabled === true;
      entry.info.capabilities = filterNodeCapabilities(parsed.capabilities);
      entry.info.managementReady = true;
      this.inventory.observe(entry.info);
      if (Array.isArray(parsed.harnesses)) entry.info.harnesses = parsed.harnesses as HarnessInfo[];
      if (Array.isArray(parsed.activeRuns)) {
        const obs = readHubConfig().observability;
        entry.info.activeRuns = (parsed.activeRuns as RemoteNodeInfo["activeRuns"]).map((r) =>
          enrichAgentRunRecord(r, undefined, { harnesses: entry.info.harnesses, observability: obs }),
        );
      }
      cb.onStatusChanged();
      return;
    }

    if (parsed.type === "node.harnesses" && Array.isArray(parsed.harnesses)) {
      entry.info.harnesses = parsed.harnesses as HarnessInfo[];
      cb.onStatusChanged();
      return;
    }

    if (parsed.type === "node.rpc.response" && typeof parsed.reqId === "string") {
      const response: NodeRpcResponse = {
        type: "node.rpc.response", reqId: parsed.reqId,
        status: typeof parsed.status === "number" ? parsed.status : 500,
        headers: isRecord(parsed.headers) ? (parsed.headers as Record<string, string>) : undefined,
        bodyJson: parsed.bodyJson,
        bodyBase64: typeof parsed.bodyBase64 === "string" ? parsed.bodyBase64 : undefined,
      };
      const payload = entry.managementRequests.get(parsed.reqId);
      if (payload) {
        entry.managementRequests.delete(parsed.reqId);
        for (const observer of this.rpcResponseObservers) {
          try { observer(nodeId, payload, response); } catch (error) { console.error("Management response observer failed:", error); }
        }
      }
      const pending = entry.pendingRpcs.get(parsed.reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      entry.pendingRpcs.delete(parsed.reqId);
      pending.resolve(response);
      return;
    }

    if (parsed.type === "node.event" && isRecord(parsed.event)) {
      const evt = parsed.event;
      this.syncActiveRunsFromEvent(entry, evt);
      cb.onEvent(nodeId, evt);
      return;
    }

    if (parsed.type === "node.telemetry" && isRecord(parsed.outcome)) {
      cb.onTelemetry(nodeId, parsed.outcome as unknown as TelemetryOutcomeInput);
    }

    if (parsed.type === "node.run_ledger" && isRecord(parsed.entry) &&
        typeof parsed.entry.runId === "string" && parsed.entry.runId && cb.onLedgerEntry) {
      const ledgerEntry = parsed.entry as unknown as RunLedgerEntry;
      const payloadDigest = ledgerPayloadDigest(ledgerEntry);
      void (async () => {
        await cb.onLedgerEntry!(nodeId, entry.info.name, ledgerEntry);
        // A replacement connection must replay its own in-flight entry.
        if (this.nodes.get(nodeId)?.ws !== ws) return;
        ws.send(JSON.stringify({
          type: "node.run_ledger.ack", runId: ledgerEntry.runId, payloadDigest,
        }));
      })().catch((error) => {
        // No ack on persistence failure: the node keeps its disk-backed entry and retries.
        console.error("Remote run ledger receipt failed:", error);
      });
    }
  }

  handleClose(ws: ServerWebSocket<any>, nodeId: string, cb: Pick<RemoteNodeCallbacks, "onStatusChanged">): void {
    const entry = this.nodes.get(nodeId);
    if (!entry || entry.ws !== ws) return;
    this.inventory.observe(entry.info, true);
    this.rejectPending(entry, `远程节点 ${entry.info.name} 已断开连接`);
    this.nodes.delete(nodeId);
    cb.onStatusChanged();
  }

  broadcastConfigSync(
    outputLanguage: OutputLanguage,
    giteeAccessToken?: string | null,
    observability?: HubObservabilityConfig,
  ): void {
    const payload = JSON.stringify({
      type: "node.config.sync",
      outputLanguage,
      ...(giteeAccessToken !== undefined ? { giteeAccessToken } : {}),
      ...(observability !== undefined ? { observability } : {}),
    });
    for (const entry of this.nodes.values()) {
      try {
        entry.ws.send(payload);
      } catch {
        // Ignore send errors on closing sockets.
      }
    }
  }

  listConnectedNodes(): RemoteNodeInfo[] {
    return Array.from(this.nodes.values()).map((e) => ({
      ...e.info,
      harnesses: [...e.info.harnesses],
      activeRuns: [...e.info.activeRuns],
      capabilities: [...(e.info.capabilities ?? [])],
    }));
  }

  getNode(nodeId: string): RemoteNodeInfo | null {
    const entry = this.nodes.get(nodeId);
    if (!entry) return null;
    return {
      ...entry.info,
      harnesses: [...entry.info.harnesses],
      activeRuns: [...entry.info.activeRuns],
      capabilities: [...(entry.info.capabilities ?? [])],
    };
  }

  isConnected(nodeId: string): boolean {
    return this.nodes.has(nodeId);
  }

  async rpc(
    nodeId: string,
    payload: Omit<NodeRpcRequest, "type" | "reqId">,
    timeoutMs = 35_000,
  ): Promise<NodeRpcResponse> {
    const entry = this.nodes.get(nodeId);
    const capability = requiredNodeCapability(payload);
    if (!entry) {
      throw new WorkbenchError(
        capability ? "node_offline" : "execution_failed",
        `远程节点 ${nodeId} 当前不在线，请确认该机器已运行 wb node start 或 wb node install`,
      );
    }
    if (capability && (!entry.info.managementReady || !entry.info.capabilities?.includes(capability))) {
      throw new WorkbenchError("capability_unsupported", `Node does not advertise ${capability}`);
    }
    const reqId = randomUUID();
    const request: NodeRpcRequest = { type: "node.rpc.request", reqId, ...payload };

    return new Promise<NodeRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pendingRpcs.delete(reqId);
        reject(new WorkbenchError("execution_failed", `远程节点 ${entry.info.name} 响应超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      entry.pendingRpcs.set(reqId, { resolve, reject, timer });
      if (capability) {
        if (entry.managementRequests.size >= 500) entry.managementRequests.delete(entry.managementRequests.keys().next().value!);
        entry.managementRequests.set(reqId, payload);
      }
      try {
        entry.ws.send(JSON.stringify(request));
      } catch (err) {
        clearTimeout(timer);
        entry.pendingRpcs.delete(reqId);
        entry.managementRequests.delete(reqId);
        reject(
          new WorkbenchError(
            "execution_failed",
            `向远程节点 ${entry.info.name} 发送请求失败: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  async forwardProjectHttp(
    nodeId: string,
    projectRoot: string,
    req: Request,
    url: URL,
    outputLanguage: OutputLanguage,
    giteeAccessToken?: string | null,
    observability?: HubObservabilityConfig,
  ): Promise<Response> {
    const method = req.method.toUpperCase();
    const pathname = url.pathname;
    const bodyText = method !== "GET" && method !== "HEAD" ? await req.text() : undefined;
    const timeoutMs =
      pathname.endsWith("/verify") || pathname.endsWith("/screenshots/capture")
        ? 320_000
        : pathname.endsWith("/deliver") || pathname.includes("/github/") || pathname.includes("/gitee/")
          ? 90_000
          : 35_000;

    const rpcRes = await this.rpc(
      nodeId,
      {
        kind: "project_http",
        method,
        pathname,
        search: url.search,
        ...(bodyText ? { bodyText } : {}),
        projectRoot,
        outputLanguage,
        ...(giteeAccessToken !== undefined ? { giteeAccessToken } : {}),
        ...(observability !== undefined ? { observability } : {}),
      },
      timeoutMs,
    );

    const headers = new Headers(rpcRes.headers ?? {});
    if (rpcRes.bodyBase64 !== undefined) {
      const bytes = Buffer.from(rpcRes.bodyBase64, "base64");
      return new Response(new Uint8Array(bytes), { status: rpcRes.status, headers });
    }
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json; charset=utf-8");
    }
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "no-store");
    }
    return new Response(JSON.stringify(rpcRes.bodyJson ?? {}), { status: rpcRes.status, headers });
  }

  stopAll(): void {
    clearInterval(this.pingTimer);
    for (const entry of this.nodes.values()) {
      this.inventory.observe(entry.info, true);
      this.rejectPending(entry, "Hub 服务已停止");
      try {
        entry.ws.close(1001, "hub_stopped");
      } catch {
        // Ignore close errors.
      }
    }
    this.nodes.clear();
  }

  private rejectPending(entry: ConnectedNode, reason: string): void {
    entry.managementRequests.clear();
    for (const [reqId, pending] of entry.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new WorkbenchError("execution_failed", reason));
      entry.pendingRpcs.delete(reqId);
    }
  }

  private syncActiveRunsFromEvent(entry: ConnectedNode, evt: Record<string, unknown>): void {
    const type = evt.type;
    const runId = typeof evt.runId === "string" ? evt.runId : "";
    if (!runId) return;
    if (type === "agent.run.started") {
      const obs = readHubConfig().observability;
      const metricsPatch = isRecord(evt.metrics) ? (evt.metrics as Partial<AgentRunRecord>) : {};
      const rec = enrichAgentRunRecord(
        {
          id: runId,
          requirementId: typeof evt.requirementId === "string" ? evt.requirementId : "",
          ...(typeof evt.threadId === "string" ? { threadId: evt.threadId } : {}),
          ...(typeof evt.root === "string" ? { root: evt.root } : {}),
          action: (evt.action as AgentAction) ?? "design",
          harness: String(evt.harness ?? ""),
          model: String(evt.model ?? ""),
          ...(typeof evt.reasoningEffort === "string" ? { reasoningEffort: evt.reasoningEffort } : {}),
          ...(typeof evt.quotaPool === "string" ? { quotaPool: evt.quotaPool } : {}),
          ...(typeof evt.billingMode === "string" ? { billingMode: evt.billingMode as AgentRunRecord["billingMode"] } : {}),
          ...(typeof evt.dispatchReason === "string"
            ? { dispatchReason: evt.dispatchReason as AgentRunRecord["dispatchReason"] }
            : {}),
          ...(typeof evt.handoffMode === "string"
            ? { handoffMode: evt.handoffMode as AgentRunRecord["handoffMode"] }
            : {}),
          ...(typeof evt.parentRunId === "string" ? { parentRunId: evt.parentRunId } : {}),
          ...(typeof evt.contextWindow === "number" ? { contextWindow: evt.contextWindow } : {}),
          ...(typeof evt.tracePath === "string" ? { tracePath: evt.tracePath } : {}),
          ...(typeof evt.contextPath === "string" ? { contextPath: evt.contextPath } : {}),
          ...metricsPatch,
          status: "running",
          startedAt: typeof evt.at === "number" ? evt.at : Date.now(),
          endedAt: null,
          exitCode: null,
          durationMs: typeof metricsPatch.durationMs === "number" ? metricsPatch.durationMs : 0,
          logPath:
            typeof evt.threadId === "string"
              ? `threads/${evt.threadId}/runs/run-${runId}.log`
              : `runs/run-${runId}.log`,
        },
        undefined,
        { harnesses: entry.info.harnesses, observability: obs },
      );
      entry.info.activeRuns = [...entry.info.activeRuns.filter((r) => r.id !== runId), rec];
    } else if (type === "agent.run.metrics") {
      const metricsPatch = isRecord(evt.metrics) ? (evt.metrics as Partial<AgentRunRecord>) : null;
      if (!metricsPatch) return;
      entry.info.activeRuns = entry.info.activeRuns.map((r) =>
        r.id === runId ? { ...r, ...metricsPatch, durationMs: Math.max(r.durationMs, Date.now() - r.startedAt) } : r,
      );
    } else if (type === "agent.run.finished") {
      entry.info.activeRuns = entry.info.activeRuns.filter((r) => r.id !== runId);
    }
  }
}
