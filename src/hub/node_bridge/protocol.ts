import { createHash } from "node:crypto";
import { WorkbenchError } from "../../core/errors.ts";
import type { GiteeApiDeps } from "../../core/gitee.ts";
import type { GitHubCommandDeps } from "../../core/github.ts";
import type { OutputLanguage, PrivacyMode } from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import type { HubExecutor, CustomCommandBuilder, TelemetryOutcomeInput } from "../executor.ts";
import type { RunLedgerEntry } from "../ledger.ts";
import type { NodeUpdateReport } from "../../cli/node_update.ts";
import type { HarnessInfo, HubObservabilityConfig, NodeCapability } from "../types.ts";

export function ledgerPayloadDigest(entry: RunLedgerEntry): string {
  const serialized = JSON.stringify(entry, (_key, value: unknown) =>
    isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return createHash("sha256").update(serialized).digest("hex");
}

export { NODE_CAPABILITIES, filterNodeCapabilities } from "../types.ts";

export function requiredNodeCapability(payload: Omit<NodeRpcRequest, "type" | "reqId">): NodeCapability | null {
  if (payload.kind === "management_diagnostics") return "node.diagnostics.v1";
  if (payload.kind === "management_admission") return "node.admission.v1";
  if (payload.kind !== "project_http") return null;
  if (/^\/api\/requirements\/[^/]+\/(?:archive|archive-preview)$/.test(payload.pathname ?? "") ||
      ((payload.pathname ?? "") === "/api/requirements" && new URLSearchParams(payload.search).get("scope") === "archived")) {
    return "requirement.archive.v1";
  }
  return null;
}

export interface NodeRpcRequest {
  type: "node.rpc.request";
  reqId: string;
  kind: "browse" | "register_probe" | "projects_snapshot" | "refresh_harnesses" | "upload_stage" | "project_http" | "update_start" | "update_status" | "management_diagnostics" | "management_admission";
  updateId?: string;
  revision?: string;
  paused?: boolean;
  expectedRevision?: number;
  operationId?: string;
  path?: string;
  root?: string;
  name?: string;
  initPrivacy?: PrivacyMode;
  roots?: string[];
  files?: Array<{ name: string; bytesBase64: string }>;
  method?: string;
  pathname?: string;
  search?: string;
  bodyText?: string;
  projectRoot?: string;
  outputLanguage?: OutputLanguage;
  giteeAccessToken?: string | null;
  observability?: HubObservabilityConfig;
}

export interface NodeRpcResponse {
  type: "node.rpc.response";
  reqId: string;
  status: number;
  headers?: Record<string, string>;
  bodyJson?: unknown;
  bodyBase64?: string;
}

export interface RemoteNodeCallbacks {
  onTelemetry: (nodeId: string, outcome: TelemetryOutcomeInput) => void;
  /** Resolves only after the Hub has durably and idempotently stored the entry. */
  onLedgerEntry?: (nodeId: string, nodeName: string, entry: RunLedgerEntry) => void | Promise<void>;
  onEvent: (nodeId: string, event: Record<string, unknown>) => void;
  onStatusChanged: () => void;
}

export interface NodeClientOptions {
  hubUrl: string;
  token?: string;
  nodeId: string;
  nodeName: string;
  executor?: HubExecutor;
  initialHarnesses?: HarnessInfo[];
  commandBuilder?: CustomCommandBuilder;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
  reconnectBaseMs?: number;
  onConnected?: () => void;
  onDisconnected?: (reason?: string) => void;
  onConnectionFailed?: (reason: string) => void;
  updates?: {
    read(): NodeUpdateReport | undefined;
    blocksWork(revision: string | undefined): boolean;
    start(id: string, target: string, running: string): Promise<void>;
    reconcile?(runningRevision: string | undefined): void;
  };
}

export interface NodeClientHandle {
  nodeId: string;
  nodeName: string;
  isConnected(): boolean;
  waitUntilConnected(timeoutMs?: number): Promise<void>;
  stop(): void;
}

/** Normalizes an HTTP(S) or WS(S) Hub URL into the `/ws?role=node...` WebSocket URL. */
export function buildNodeWebSocketUrl(
  hubUrl: string,
  meta: { nodeId: string; nodeName: string; hostname: string; platform: string; version: string },
): string {
  const trimmed = hubUrl.trim();
  const parsed = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new WorkbenchError("invalid_input", `不支持的 Hub 地址协议: ${parsed.protocol}`);
  }
  parsed.pathname = "/ws";
  parsed.search = "";
  parsed.searchParams.set("role", "node");
  parsed.searchParams.set("nodeId", meta.nodeId);
  parsed.searchParams.set("name", meta.nodeName);
  parsed.searchParams.set("hostname", meta.hostname);
  parsed.searchParams.set("platform", meta.platform);
  parsed.searchParams.set("version", meta.version);
  return parsed.toString();
}
