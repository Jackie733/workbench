import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { WorkbenchError } from "../core/errors.ts";
import { isRecord, validateRequirementState } from "../core/validate.ts";
import { ManagementOperations, parseManagementReceipt, receiptMatches, validateManagementInput } from "../hub/management_operations.ts";
import type { RemoteNodeRegistry } from "../hub/node_bridge.ts";
import type { NodeRpcRequest, NodeRpcResponse } from "../hub/node_bridge/protocol.ts";
import { isLocalNodeId, isRemoteNodeId, readHubConfig, resolveEffectiveGiteeToken } from "../hub/registry.ts";
import type { ManagementOperation } from "../hub/types.ts";
import { DEFAULT_OUTPUT_LANGUAGE } from "../core/language.ts";
import { httpStatusForError, jsonResponse, readBody } from "./project_api.ts";
import type { ManagementReceipt } from "../core/types.ts";

export interface ManagementTarget { root: string; nodeId: string; projectId: string | null }
interface ManagementApiDeps {
  defaultRoot: string;
  hubMode: boolean;
  nodeRegistry: RemoteNodeRegistry;
  handleProjectApi: (req: Request, url: URL, root: string) => Promise<Response | null>;
  broadcastUi: (event: Record<string, unknown>) => void;
}
export interface ManagementApi {
  ledger: ManagementOperations;
  handleHub(req: Request, url: URL): Promise<Response | null>;
  handleProject(req: Request, url: URL, target: ManagementTarget): Promise<Response | null>;
  observeReceipt(nodeId: string, payload: Omit<NodeRpcRequest, "type" | "reqId">, response: NodeRpcResponse): void;
}
const pending = (operation: ManagementOperation) => operation.status === "unknown" || operation.status === "submitted";
const definiteRejection = (status: number, code: unknown) => typeof code === "string" && (
  ["invalid_path", "symlink_not_allowed", "not_initialized", "lock_timeout"].includes(code) ||
  (status >= 400 && status < 500 &&
    ["invalid_input", "not_found", "revision_conflict", "invalid_transition", "capability_unsupported", "node_paused", "payload_too_large"].includes(code)));

function acknowledgedReceipt(operation: ManagementOperation, body: unknown): ManagementReceipt | null {
  if (!isRecord(body)) return null;
  const receipt = parseManagementReceipt(body.receipt);
  if (!receipt || !receiptMatches(operation, receipt)) return null;
  if (operation.action === "archive" || operation.action === "restore") {
    if (!isRecord(body.detail) || typeof body.detail.specMarkdown !== "string" || typeof body.detail.designMarkdown !== "string" ||
        typeof body.detail.handoffMarkdown !== "string" || !isRecord(body.detail.validity)) return null;
    try {
      const state = validateRequirementState(body.detail.state, operation.requirementId);
      return state.revision >= receipt.appliedRevision ? receipt : null;
    } catch { return null; }
  }
  const admission = body.admission;
  const lastReceipt = isRecord(admission) ? parseManagementReceipt(admission.lastReceipt) : null;
  return isRecord(admission) && admission.paused === (operation.action === "pause") &&
    admission.revision === receipt.appliedRevision && admission.changedAt === receipt.appliedAt &&
    lastReceipt && receiptMatches(operation, lastReceipt) && lastReceipt.appliedAt === receipt.appliedAt ? receipt : null;
}

export function createManagementApi(deps: ManagementApiDeps): ManagementApi {
  const ledger = new ManagementOperations();
  const repositoryId = () => createHash("sha256").update(realpathSync(deps.defaultRoot)).digest("hex");
  // A corrupt ledger disables management writes only; never repair it by overwriting.
  try { ledger.recoverSubmitted(); } catch { /* Strict reads surface the failure on management routes. */ }

  const changed = (operation: ManagementOperation) => deps.broadcastUi({ type: "hub.updated", reason: "management.operation", nodeId: operation.nodeId,
    ...(operation.projectId ? { projectId: operation.projectId } : {}), ...(operation.requirementId ? { requirementId: operation.requirementId } : {}), at: Date.now() });

  const deliver = async (operation: ManagementOperation, send: () => Promise<Response>): Promise<Response> => {
    let response: Response;
    let body: unknown;
    try {
      response = await send();
      body = await response.json();
    } catch (error) {
      const code = error instanceof WorkbenchError ? error.code : "execution_failed";
      const status = error instanceof WorkbenchError ? httpStatusForError(code as WorkbenchError["code"]) : 500;
      const rejected = code === "node_offline" || code === "capability_unsupported" || definiteRejection(status, code);
      const finished = ledger.finish(operation.operationId, rejected ? "rejected" : "unknown", undefined, code);
      changed(finished);
      return rejected ? jsonResponse({ operation: finished, operationId: operation.operationId,
        error: error instanceof WorkbenchError ? error.toJSON() : { code } }, status) : jsonResponse({ operation: finished }, 202);
    }
    const receipt = acknowledgedReceipt(operation, body);
    const projectAction = operation.action === "archive" || operation.action === "restore";
    if (response.ok && receipt) {
      const finished = ledger.finish(operation.operationId, "succeeded", receipt);
      changed(finished);
      if (projectAction) deps.broadcastUi({ type: "workbench.updated", reason: "requirement.archive", nodeId: operation.nodeId,
        projectId: operation.projectId, requirementId: operation.requirementId, at: Date.now() });
      return jsonResponse({ operation: finished, receipt, ...(projectAction && isRecord(body) ? { detail: body.detail } : {}) });
    }
    const error = isRecord(body) && isRecord(body.error) ? body.error : null;
    const rejected = definiteRejection(response.status, error?.code);
    const finished = ledger.finish(operation.operationId, rejected ? "rejected" : "unknown", undefined,
      typeof error?.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "execution_failed");
    changed(finished);
    return rejected ? jsonResponse({ error, operation: finished, operationId: operation.operationId }, response.status) : jsonResponse({ operation: finished }, 202);
  };

  const forward = async (target: ManagementTarget, req: Request, url: URL): Promise<Response> => {
    if (isLocalNodeId(target.nodeId)) {
      return await deps.handleProjectApi(req, url, target.root) ?? jsonResponse({ error: { code: "not_found" } }, 404);
    }
    const cfg = readHubConfig();
    return deps.nodeRegistry.forwardProjectHttp(target.nodeId, target.root, req, url,
      cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE, resolveEffectiveGiteeToken(cfg), cfg.observability);
  };

  const diagnostics = async (nodeId: string) => {
    if (!deps.hubMode || !isRemoteNodeId(nodeId)) throw new WorkbenchError("invalid_input", "Management requires a remote Hub node");
    return deps.nodeRegistry.rpc(nodeId, { kind: "management_diagnostics" });
  };

  const reconcile = async (operation: ManagementOperation): Promise<ManagementOperation> => {
    if (!pending(operation) && operation.status !== "retired") return operation;
    let receipts: unknown[] = [];
    try {
      if (operation.action === "pause" || operation.action === "resume") {
        const response = await diagnostics(operation.nodeId);
        if (response.status >= 200 && response.status < 300 && isRecord(response.bodyJson) && isRecord(response.bodyJson.admission)) {
          receipts = [response.bodyJson.admission.lastReceipt];
        }
      } else {
        const project = operation.projectId === "default" && !deps.hubMode
          ? operation.nodeId === "local" && operation.repositoryId === repositoryId()
            ? { root: deps.defaultRoot, nodeId: "local", projectId: "default" } : null
          : (() => {
            const entry = readHubConfig().projects.find((p) => p.id === operation.projectId && (p.nodeId ?? "local") === operation.nodeId);
            return entry ? { root: entry.root, nodeId: entry.nodeId ?? "local", projectId: entry.id } : null;
          })();
        if (!project) return operation;
        const url = new URL(`http://workbench/api/requirements/${operation.requirementId}?project=${encodeURIComponent(operation.projectId!)}`);
        const response = await forward(project, new Request(url), url);
        const body: unknown = await response.json();
        if (response.ok && isRecord(body) && isRecord(body.detail) && isRecord(body.detail.state) &&
            body.detail.state.id === operation.requirementId && Array.isArray(body.detail.state.timeline)) {
          receipts = body.detail.state.timeline.map((event: unknown) => isRecord(event) ? event.managementReceipt : null);
        }
      }
    } catch { return operation; }
    for (const raw of receipts) {
      const receipt = parseManagementReceipt(raw);
      if (!receipt || !receiptMatches(operation, receipt)) continue;
      const finished = ledger.finish(operation.operationId, "succeeded", receipt);
      changed(finished);
      return finished;
    }
    return operation;
  };

  return {
    ledger,
    async handleHub(req: Request, url: URL): Promise<Response | null> {
      const node = /^\/api\/hub\/nodes\/([A-Za-z0-9._-]{1,64})\/(diagnostics|admission)$/.exec(url.pathname);
      if (node?.[2] === "diagnostics" && req.method === "GET") {
        const response = await diagnostics(node[1]!);
        return jsonResponse(response.bodyJson, response.status);
      }
      if (node?.[2] === "admission" && req.method === "POST") {
        const nodeId = node[1]!;
        if (!deps.hubMode || !isRemoteNodeId(nodeId)) throw new WorkbenchError("invalid_input", "Admission changes require a remote Hub node");
        const body = await readBody(req);
        validateManagementInput(body, "paused");
        const { operation, created } = ledger.submit({ operationId: body.operationId as string, nodeId,
          action: body.paused ? "pause" : "resume", expectedRevision: body.expectedRevision as number });
        if (!created) return jsonResponse({ operation, ...(operation.receipt ? { receipt: operation.receipt } : {}) }, pending(operation) ? 202 : 200);
        return deliver(operation, async () => {
          const response = await deps.nodeRegistry.rpc(nodeId, { kind: "management_admission", paused: body.paused as boolean,
            operationId: operation.operationId, expectedRevision: operation.expectedRevision });
          return jsonResponse(response.bodyJson, response.status);
        });
      }
      if (url.pathname === "/api/hub/management-operations" && req.method === "GET") {
        const nodeId = url.searchParams.get("node") ?? undefined;
        if (nodeId !== undefined && nodeId !== "local" && !isRemoteNodeId(nodeId)) throw new WorkbenchError("invalid_input", "Invalid node ID");
        return jsonResponse({ operations: ledger.list(nodeId) });
      }
      const reconcilePath = /^\/api\/hub\/management-operations\/([^/]+)\/reconcile$/.exec(url.pathname);
      if (reconcilePath && req.method === "POST") {
        return jsonResponse({ operation: await reconcile(ledger.get(decodeURIComponent(reconcilePath[1]!))) });
      }
      const retirePath = /^\/api\/hub\/management-operations\/([^/]+)\/retire$/.exec(url.pathname);
      if (retirePath && req.method === "POST") {
        const body = await readBody(req);
        if (!isRecord(body) || body.acknowledgeUnknown !== true || Object.keys(body).some((key) => key !== "acknowledgeUnknown")) {
          throw new WorkbenchError("invalid_input", "Retirement requires acknowledgeUnknown=true");
        }
        const operation = ledger.retire(decodeURIComponent(retirePath[1]!));
        changed(operation);
        return jsonResponse({ operation });
      }
      return null;
    },
    async handleProject(req: Request, url: URL, target: ManagementTarget): Promise<Response | null> {
      const archive = /^\/api\/requirements\/(REQ-\d{3,})\/archive$/.exec(url.pathname);
      const preview = req.method === "GET" && /^\/api\/requirements\/REQ-\d{3,}\/archive-preview$/.test(url.pathname);
      const archivedList = req.method === "GET" && url.pathname === "/api/requirements" && url.searchParams.get("scope") === "archived";
      if (!(archive && req.method === "POST") && !preview && !archivedList) return null;
      if (!url.searchParams.get("project")) throw new WorkbenchError("invalid_input", "Management requires an explicit project ID");
      if (!deps.hubMode && (url.searchParams.get("project") !== "default" || target.root !== deps.defaultRoot || !isLocalNodeId(target.nodeId))) {
        throw new WorkbenchError("invalid_input", "Single-project management requires project=default");
      }
      if (preview) {
        const response = await forward(target, req, url);
        if (!response.ok) return response;
        const body: unknown = await response.json();
        if (!isRecord(body)) throw new WorkbenchError("execution_failed", "Invalid archive preview");
        return jsonResponse({ ...body, nodeId: target.nodeId, projectId: target.projectId ?? "default" });
      }
      if (archivedList) return forward(target, req, url);
      const body = await readBody(req.clone());
      validateManagementInput(body, "archived");
      const { operation, created } = ledger.submit({ operationId: body.operationId as string, nodeId: target.nodeId,
        ...(!deps.hubMode ? { repositoryId: repositoryId() } : {}),
        projectId: target.projectId ?? "default", requirementId: archive![1]!, action: body.archived ? "archive" : "restore", expectedRevision: body.expectedRevision as number });
      if (!created) return jsonResponse({ operation, ...(operation.receipt ? { receipt: operation.receipt } : {}) }, pending(operation) ? 202 : 200);
      return deliver(operation, () => forward(target, req, url));
    },
    observeReceipt(nodeId: string, payload: Omit<NodeRpcRequest, "type" | "reqId">, response: NodeRpcResponse) {
      if (!Number.isInteger(response.status) || !(response.status >= 200 && response.status < 300)) return;
      const raw = response.bodyJson;
      const receipt = isRecord(raw) ? parseManagementReceipt(raw.receipt) : null;
      if (!receipt) return;
      try {
        const operation = ledger.get(receipt.operationId);
        if ((operation.status !== "unknown" && operation.status !== "retired") || operation.nodeId !== nodeId || !acknowledgedReceipt(operation, raw)) return;
        const projectAction = operation.action === "archive" || operation.action === "restore";
        if (projectAction) {
          const project = readHubConfig().projects.find((p) => p.id === operation.projectId && (p.nodeId ?? "local") === nodeId);
          if (!project || payload.kind !== "project_http" || payload.method !== "POST" || payload.projectRoot !== project.root ||
              payload.pathname !== `/api/requirements/${operation.requirementId}/archive` ||
              !isRecord(raw) || !isRecord(raw.detail) || !isRecord(raw.detail.state) || raw.detail.state.id !== operation.requirementId) return;
          const input: unknown = JSON.parse(payload.bodyText ?? "null");
          if (!isRecord(input) || input.operationId !== operation.operationId || input.expectedRevision !== operation.expectedRevision ||
              input.archived !== (operation.action === "archive")) return;
        } else if (payload.kind !== "management_admission" || payload.operationId !== operation.operationId ||
            payload.expectedRevision !== operation.expectedRevision || payload.paused !== (operation.action === "pause")) return;
        changed(ledger.finish(operation.operationId, "succeeded", receipt));
      } catch { /* A corrupt/missing ledger cannot be reconstructed from an unsolicited reply. */ }
    },
  };
}
