import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket, Subprocess } from "bun";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cancelRequirement, createRequirement, getRequirement, getRequirementArchivePreview,
  initProject, propose, setRequirementArchived,
} from "../../src/core/engine.ts";
import { WorkbenchError } from "../../src/core/errors.ts";
import type { ManagementReceipt } from "../../src/core/types.ts";
import { RemoteNodeRegistry } from "../../src/hub/node_bridge.ts";
import type { NodeRpcRequest, NodeRpcResponse, RemoteNodeCallbacks } from "../../src/hub/node_bridge/protocol.ts";
import { registerHubProject, removeHubProject } from "../../src/hub/registry.ts";
import { NODE_CAPABILITIES, type ManagementOperation } from "../../src/hub/types.ts";
import { resetAuthPassword } from "../../src/server/auth.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { createManagementApi, type ManagementApi, type ManagementTarget } from "../../src/server/management_api.ts";

type Payload = Omit<NodeRpcRequest, "type" | "reqId">;
interface OperationResult { operation: ManagementOperation; receipt?: ManagementReceipt; error?: { code: string } }

const callbacks: RemoteNodeCallbacks = { onTelemetry() {}, onEvent() {}, onStatusChanged() {} };
const nodeId = "management-api-node";
const meta = { nodeId, name: "Management fixture", hostname: "fixture", platform: "linux", outputLanguage: "en" as const };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const receiptFor = (input: { operationId: string; expectedRevision: number }, action: ManagementReceipt["action"]): ManagementReceipt => ({
  operationId: input.operationId, action, expectedRevision: input.expectedRevision,
  appliedRevision: input.expectedRevision + 1, appliedAt: Date.now(),
});

// Exercise real routing, capability checks, pending RPCs and socket ownership. Only
// the transport boundary is injected; no node shares an environment with the Hub.
class DeadlineRegistry extends RemoteNodeRegistry {
  override rpc(id: string, payload: Payload, timeoutMs = 35_000): Promise<NodeRpcResponse> {
    return super.rpc(id, payload, Math.min(timeoutMs, 100));
  }
}

function connect(registry: RemoteNodeRegistry, capabilities: readonly string[] = NODE_CAPABILITIES) {
  const requests: NodeRpcRequest[] = [];
  const waiting: Array<(request: NodeRpcRequest) => void> = [];
  const queued: NodeRpcRequest[] = [];
  const socket = {
    send(text: string) {
      const message = JSON.parse(text) as NodeRpcRequest;
      if (message.type !== "node.rpc.request") return;
      requests.push(message);
      const receive = waiting.shift();
      if (receive) receive(message);
      else queued.push(message);
    },
    close() {},
  } as unknown as ServerWebSocket<unknown>;
  registry.registerSocket(socket, meta);
  registry.handleMessage(socket, nodeId, JSON.stringify({ type: "node.hello", ...meta, capabilities, harnesses: [], activeRuns: [] }), callbacks);
  return {
    socket, requests,
    next(): Promise<NodeRpcRequest> {
      const request = queued.shift();
      if (request) return Promise.resolve(request);
      const deferred = Promise.withResolvers<NodeRpcRequest>();
      waiting.push(deferred.resolve);
      return deferred.promise;
    },
    reply(request: NodeRpcRequest, bodyJson: unknown, status = 200) {
      registry.handleMessage(socket, nodeId, JSON.stringify({ type: "node.rpc.response", reqId: request.reqId, status, bodyJson }), callbacks);
    },
  };
}

function hubRequest(api: ManagementApi, pathname: string, body?: unknown) {
  const url = new URL(pathname, "http://workbench");
  return api.handleHub(new Request(url, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), url).then((response) => {
    if (!response) throw new Error(`Unmatched management route: ${pathname}`);
    return response;
  });
}

function admission(api: ManagementApi, input: { paused: boolean; operationId: string; expectedRevision: number }, id = nodeId) {
  return hubRequest(api, `/api/hub/nodes/${id}/admission`, input);
}

function archive(api: ManagementApi, target: ManagementTarget, input: unknown, project = target.projectId ?? "default") {
  const url = new URL(`http://workbench/api/requirements/REQ-001/archive?project=${encodeURIComponent(project)}`);
  return api.handleProject(new Request(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }), url, target).then((response) => {
    if (!response) throw new Error("Unmatched archive route");
    return response;
  });
}

async function operation(response: Response): Promise<OperationResult> {
  return await response.json() as OperationResult;
}

function reconcile(api: ManagementApi, id: string) {
  return hubRequest(api, `/api/hub/management-operations/${id}/reconcile`, {});
}

// Nested hooks keep this imported module isolated from the persistence cases in
// node_management.test.ts, including its caller's WORKBENCH_HUB_DIR.
describe("management API consumer contracts", () => {
  let previousHubDir: string | undefined;
  let hubDir: string;
  const dirs: string[] = [];
  const registries: RemoteNodeRegistry[] = [];
  const servers: WorkbenchServerHandle[] = [];

  const temporary = () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wb-management-api-")));
    dirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    previousHubDir = process.env.WORKBENCH_HUB_DIR;
    hubDir = temporary();
    process.env.WORKBENCH_HUB_DIR = hubDir;
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
    for (const registry of registries.splice(0)) registry.stopAll();
    if (previousHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
    else process.env.WORKBENCH_HUB_DIR = previousHubDir;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const registry = () => {
    const value = new DeadlineRegistry();
    registries.push(value);
    return value;
  };

  async function cancelledProject(git = false) {
    const root = temporary();
    if (git) execFileSync("git", ["init", "--quiet", root]);
    await initProject(root, { name: "Management project", privacyMode: "tracked" });
    await createRequirement(root, { goal: "Temporary archive routing record" });
    const detail = await cancelRequirement(root, "REQ-001", { reason: "Archive fixture" });
    return { root, detail };
  }

  function makeApi(options: {
    root?: string; hubMode?: boolean; nodeRegistry?: RemoteNodeRegistry;
    handler?: (req: Request, url: URL, root: string) => Promise<Response | null>;
  } = {}) {
    const events: Record<string, unknown>[] = [];
    let deliveries = 0;
    const api = createManagementApi({
      defaultRoot: options.root ?? hubDir,
      hubMode: options.hubMode ?? true,
      nodeRegistry: options.nodeRegistry ?? registry(),
      broadcastUi: (event) => { events.push(event); },
      async handleProjectApi(req, url, root) {
        deliveries++;
        if (options.handler) return options.handler(req, url, root);
        if (req.method === "POST" && url.pathname.endsWith("/archive")) {
          return json(await setRequirementArchived(root, "REQ-001", await req.json()));
        }
        if (url.pathname.endsWith("/archive-preview")) return json(getRequirementArchivePreview(root, "REQ-001"));
        return json({ detail: getRequirement(root, "REQ-001") });
      },
    });
    return { api, events, deliveries: () => deliveries };
  }

  test("standalone default operations bind canonical repositories across API restarts", async () => {
    const first = await cancelledProject();
    const second = await cancelledProject();
    const input = { archived: true, expectedRevision: first.detail.state.revision, operationId: randomUUID() };
    const original = makeApi({ root: first.root, hubMode: false, handler: async (req, _url, root) => {
      await setRequirementArchived(root, "REQ-001", await req.json());
      throw new WorkbenchError("execution_failed", "Lost response");
    } });
    const target = { root: first.root, nodeId: "local", projectId: null };
    const submitted = await operation(await archive(original.api, target, input));
    expect(submitted.operation).toMatchObject({ status: "unknown", projectId: "default",
      repositoryId: createHash("sha256").update(fs.realpathSync(first.root)).digest("hex") });
    expect(fs.readFileSync(path.join(hubDir, "management-operations.json"), "utf8")).not.toContain(first.root);
    const restarted = makeApi({ root: second.root, hubMode: false });
    await expect(archive(restarted.api, { ...target, root: second.root }, input)).rejects.toMatchObject({ code: "revision_conflict" });
    expect((await operation(await reconcile(restarted.api, input.operationId))).operation.status).toBe("unknown");
    expect(restarted.deliveries()).toBe(0);
    expect(getRequirement(second.root, "REQ-001").state.archivedAt).toBeUndefined();
    await hubRequest(original.api, `/api/hub/management-operations/${input.operationId}/retire`, { acknowledgeUnknown: true });
    await expect(archive(restarted.api, { ...target, root: second.root }, input)).rejects.toMatchObject({ code: "revision_conflict" });
    expect((await operation(await reconcile(restarted.api, input.operationId))).operation.status).toBe("retired");
    expect(restarted.deliveries()).toBe(0);
    const alias = path.join(temporary(), "repository");
    fs.symlinkSync(first.root, alias);
    const restored = makeApi({ root: alias, hubMode: false });
    expect((await operation(await reconcile(restored.api, input.operationId))).operation.status).toBe("succeeded");
    await expect(archive(restarted.api, { ...target, root: second.root }, input)).rejects.toMatchObject({ code: "revision_conflict" });
    expect(restarted.deliveries()).toBe(0);

    const legacyId = randomUUID();
    restored.api.ledger.submit({ operationId: legacyId, nodeId: "local", projectId: "default",
      requirementId: "REQ-001", action: "archive", expectedRevision: input.expectedRevision });
    restored.api.ledger.finish(legacyId, "unknown");
    const legacy = makeApi({ root: first.root, hubMode: false });
    expect((await operation(await reconcile(legacy.api, legacyId))).operation.status).toBe("unknown");
    await expect(archive(legacy.api, target, { ...input, operationId: legacyId })).rejects.toMatchObject({ code: "revision_conflict" });
    expect(legacy.deliveries()).toBe(0);
  });

  test("pre-write management failures are rejected for thrown errors and HTTP bodies", async () => {
    for (const code of ["invalid_path", "symlink_not_allowed", "not_initialized", "lock_timeout"] as const) {
      for (const thrown of [true, false]) {
        const fixture = makeApi({ hubMode: false, handler: async () => {
          if (thrown) throw new WorkbenchError(code, "Before mutation");
          return json({ error: { code } }, code === "lock_timeout" ? 500 : 400);
        } });
        const result = await archive(fixture.api, { root: hubDir, nodeId: "local", projectId: null },
          { archived: true, expectedRevision: 0, operationId: randomUUID() });
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(await operation(result)).toMatchObject({ error: { code }, operation: { status: "rejected", errorCode: code } });
      }
    }
  });

  test("retirement requires acknowledgment, never retries, and accepts only proven late receipts", async () => {
    const fixture = makeApi();
    const input = { operationId: randomUUID(), expectedRevision: 0, paused: true };
    fixture.api.ledger.submit({ operationId: input.operationId, nodeId, action: "pause", expectedRevision: 0 });
    const route = `/api/hub/management-operations/${input.operationId}/retire`;
    await expect(hubRequest(fixture.api, route, { acknowledgeUnknown: true })).rejects.toMatchObject({ code: "invalid_transition" });
    fixture.api.ledger.finish(input.operationId, "unknown");
    for (const body of [{}, { acknowledgeUnknown: false }, { acknowledgeUnknown: true, extra: true }]) {
      await expect(hubRequest(fixture.api, route, body)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (let i = 0; i < 2; i++) {
      expect((await operation(await hubRequest(fixture.api, route, { acknowledgeUnknown: true }))).operation.status).toBe("retired");
    }
    expect(fixture.events).toContainEqual(expect.objectContaining({ reason: "management.operation" }));
    expect((await operation(await admission(fixture.api, input))).operation.status).toBe("retired");
    expect((await operation(await reconcile(fixture.api, input.operationId))).operation.status).toBe("retired");
    const receipt = receiptFor(input, "pause");
    const payload: Payload = { kind: "management_admission", ...input };
    fixture.api.observeReceipt(nodeId, payload, { type: "node.rpc.response", reqId: randomUUID(), status: 200, bodyJson: { receipt } });
    expect(fixture.api.ledger.get(input.operationId).status).toBe("retired");
    fixture.api.observeReceipt(nodeId, payload, { type: "node.rpc.response", reqId: randomUUID(), status: 200,
      bodyJson: { receipt, admission: { paused: true, revision: 1, changedAt: receipt.appliedAt, lastReceipt: receipt } } });
    expect(fixture.api.ledger.get(input.operationId).status).toBe("succeeded");
    await expect(hubRequest(fixture.api, route, { acknowledgeUnknown: true })).rejects.toMatchObject({ code: "invalid_transition" });
    expect(fixture.deliveries()).toBe(0);
  });

  test("persists submitted before delivery, deduplicates pending and finished UUIDs, and binds every parameter", async () => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
    const first = admission(api, input);
    const request = await peer.next();
    const disk = JSON.parse(fs.readFileSync(path.join(hubDir, "management-operations.json"), "utf8"));
    expect(disk.operations).toHaveLength(1);
    expect(disk.operations[0]).toMatchObject({ operationId: input.operationId, expectedRevision: 0, action: "pause", status: "submitted", nodeId });
    const pending = await admission(api, input);
    expect(pending.status).toBe(202);
    expect((await operation(pending)).operation.status).toBe("submitted");
    expect(peer.requests).toHaveLength(1);
    for (const changed of [{ ...input, paused: false }, { ...input, expectedRevision: 1 }]) {
      await expect(admission(api, changed)).rejects.toMatchObject({ code: "revision_conflict" });
    }
    await expect(admission(api, input, "another-node")).rejects.toMatchObject({ code: "revision_conflict" });
    const receipt = receiptFor(input, "pause");
    peer.reply(request, { receipt, admission: { paused: true, revision: 1, changedAt: receipt.appliedAt, lastReceipt: receipt } });
    const completed = await first;
    expect(completed.status).toBe(200);
    expect((await operation(completed)).operation).toMatchObject({ status: "succeeded", receipt });
    const replay = await admission(api, input);
    expect(replay.status).toBe(200);
    expect((await operation(replay)).receipt).toEqual(receipt);
    expect(peer.requests).toHaveLength(1);
  });

  test("forwards the original archive body once and returns real Core detail only after a durable receipt", async () => {
    const { root, detail } = await cancelledProject();
    const { project } = registerHubProject(root);
    const target = { root, projectId: project.id, nodeId: "local" };
    const fixture = makeApi({ root });
    const input = { archived: true, expectedRevision: detail.state.revision, operationId: randomUUID() };
    const response = await archive(fixture.api, target, input);
    expect(response.status).toBe(200);
    const result = await operation(response);
    expect(result.operation).toMatchObject({ status: "succeeded", projectId: project.id, requirementId: "REQ-001", action: "archive" });
    expect(getRequirement(root, "REQ-001").state).toMatchObject({ revision: input.expectedRevision + 1, archivedAt: result.receipt!.appliedAt });
    expect(fixture.api.ledger.get(input.operationId).receipt).toEqual(result.receipt);
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: "workbench.updated", nodeId: "local", projectId: project.id, requirementId: "REQ-001" }));
    expect((await archive(fixture.api, target, input)).status).toBe(200);
    expect(fixture.deliveries()).toBe(1);
    await expect(archive(fixture.api, target, { ...input, archived: false })).rejects.toMatchObject({ code: "revision_conflict" });
    const other = await cancelledProject();
    const otherProject = registerHubProject(other.root).project;
    await expect(archive(fixture.api, { root: other.root, nodeId: "local", projectId: otherProject.id }, input)).rejects.toMatchObject({ code: "revision_conflict" });
    expect(getRequirement(other.root, "REQ-001").state.archivedAt).toBeUndefined();
  });

  test.each(["offline", "legacy"] as const)("records %s management rejection without sending a command", async (mode) => {
    const remote = registry();
    const peer = mode === "legacy" ? connect(remote, []) : undefined;
    const { api } = makeApi({ nodeRegistry: remote });
    const response = await admission(api, { paused: true, expectedRevision: 0, operationId: randomUUID() });
    expect(response.status).toBe(mode === "offline" ? 503 : 409);
    const result = await operation(response);
    expect(result.operation).toMatchObject({ status: "rejected", errorCode: mode === "offline" ? "node_offline" : "capability_unsupported" });
    expect(peer?.requests ?? []).toHaveLength(0);
  });

  test.each(["offline", "legacy"] as const)("archive, preview and archived-list reject %s nodes instead of returning empty data", async (mode) => {
    const remote = registry();
    const peer = mode === "legacy" ? connect(remote, []) : undefined;
    const { api } = makeApi({ nodeRegistry: remote });
    const target = { root: "/remote/project", nodeId, projectId: "remote-project" };
    const response = await archive(api, target, { archived: true, expectedRevision: 0, operationId: randomUUID() });
    const code = mode === "offline" ? "node_offline" : "capability_unsupported";
    expect((await operation(response)).operation).toMatchObject({ status: "rejected", errorCode: code });
    for (const pathname of ["/api/requirements/REQ-001/archive-preview", "/api/requirements?scope=archived"]) {
      const url = new URL(pathname, "http://workbench");
      url.searchParams.set("project", target.projectId);
      await expect(api.handleProject(new Request(url), url, target)).rejects.toMatchObject({ code });
    }
    expect(peer?.requests ?? []).toHaveLength(0);
  });

  test.each([
    { name: "server error", status: 500, body: { error: { code: "invalid_input" } } },
    { name: "missing receipt", status: 200, body: { admission: { paused: true, revision: 1 } } },
    { name: "non-object success", status: 200, body: "ok" },
  ])("keeps $name unknown, and never retries the write on UUID replay", async ({ status, body }) => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
    const result = admission(api, input);
    peer.reply(await peer.next(), body, status);
    const response = await result;
    expect(response.status).toBe(202);
    expect((await operation(response)).operation.status).toBe("unknown");
    expect((await admission(api, input)).status).toBe(202);
    expect(peer.requests).toHaveLength(1);
  });

  test.each(["operationId", "action", "expectedRevision"] as const)("does not trust a successful response with mismatched receipt %s", async (field) => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
    const receipt = { ...receiptFor(input, "pause"), ...(field === "operationId" ? { operationId: randomUUID() }
      : field === "action" ? { action: "resume" as const } : { expectedRevision: 1, appliedRevision: 2 }) };
    const result = admission(api, input);
    peer.reply(await peer.next(), { receipt, admission: { paused: true } });
    expect((await operation(await result)).operation.status).toBe("unknown");
  });

  test("a proven business refusal stays rejected and returns its original HTTP status", async () => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const input = { paused: true, expectedRevision: 7, operationId: randomUUID() };
    const result = admission(api, input);
    peer.reply(await peer.next(), { error: { code: "revision_conflict", message: "Changed" } }, 409);
    const response = await result;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ operationId: input.operationId, operation: { status: "rejected", errorCode: "revision_conflict" } });
    expect((await admission(api, input)).status).toBe(200);
    expect(peer.requests).toHaveLength(1);
  });

  test("a malformed 2xx after a Core write remains unknown until read-only history reconciliation", async () => {
    const { root, detail } = await cancelledProject();
    const project = registerHubProject(root).project;
    let writes = 0;
    let reads = 0;
    const fixture = makeApi({ root, handler: async (req, _url, targetRoot) => {
      if (req.method === "POST") {
        writes++;
        await setRequirementArchived(targetRoot, "REQ-001", await req.json());
        return new Response("{", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      reads++;
      return json({ detail: getRequirement(targetRoot, "REQ-001") });
    } });
    const input = { archived: true, expectedRevision: detail.state.revision, operationId: randomUUID() };
    const response = await archive(fixture.api, { root, nodeId: "local", projectId: project.id }, input);
    expect(response.status).toBe(202);
    expect((await operation(response)).operation.status).toBe("unknown");
    expect(getRequirement(root, "REQ-001").state.archivedAt).toBeNumber();
    // A later restore does not erase proof that the original archive succeeded.
    await setRequirementArchived(root, "REQ-001", { archived: false, expectedRevision: input.expectedRevision + 1, operationId: randomUUID() });
    const checked = await operation(await reconcile(fixture.api, input.operationId));
    expect(checked.operation).toMatchObject({ status: "succeeded", receipt: { operationId: input.operationId, action: "archive" } });
    expect(getRequirement(root, "REQ-001").state.archivedAt).toBeUndefined();
    expect(writes).toBe(1);
    expect(reads).toBe(1);
  });

  test("a matching receipt with the wrong requirement detail cannot prove archive success", async () => {
    const { root, detail } = await cancelledProject();
    const fixture = makeApi({ root, hubMode: false, handler: async (req) => {
      const result = await setRequirementArchived(root, "REQ-001", await req.json());
      return json({ ...result, detail: { ...result.detail, state: { ...result.detail.state, id: "REQ-002" } } });
    } });
    const response = await archive(fixture.api, { root, nodeId: "local", projectId: null }, {
      archived: true, expectedRevision: detail.state.revision, operationId: randomUUID(),
    });
    expect(response.status).toBe(202);
    expect((await operation(response)).operation.status).toBe("unknown");
  });

  test.each(["admission", "archive"] as const)("a matching receipt with malformed %s state remains unknown", async (kind) => {
    const { root, detail } = await cancelledProject();
    const remote = registry();
    const peer = connect(remote);
    const input = { operationId: randomUUID(), expectedRevision: kind === "archive" ? detail.state.revision : 0 };
    const receipt = receiptFor(input, kind === "archive" ? "archive" : "pause");
    const { api } = makeApi({ root, hubMode: kind !== "archive", nodeRegistry: remote,
      handler: async () => json({ receipt, detail: { state: { id: "REQ-001" } } }) });
    const sent = kind === "archive"
      ? archive(api, { root, nodeId: "local", projectId: null }, { ...input, archived: true })
      : admission(api, { ...input, paused: true });
    if (kind === "admission") peer.reply(await peer.next(), { receipt, admission: { paused: true } });
    const response = await sent;
    expect(response.status).toBe(202);
    expect((await operation(response)).operation.status).toBe("unknown");
  });

  test("timeout, success broadcasts and current paused state are not receipts; reconciliation never reissues a write", async () => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
    const sent = admission(api, input);
    await peer.next();
    expect((await operation(await sent)).operation.status).toBe("unknown");
    remote.handleMessage(peer.socket, nodeId, JSON.stringify({ type: "node.event", event: {
      type: "hub.updated", reason: "management.operation", operationId: input.operationId, status: "succeeded",
    } }), callbacks);
    expect(api.ledger.get(input.operationId).status).toBe("unknown");
    for (const lastReceipt of [null, receiptFor({ ...input, operationId: randomUUID() }, "pause"), receiptFor(input, "resume")]) {
      const checked = reconcile(api, input.operationId);
      const request = await peer.next();
      expect(request.kind).toBe("management_diagnostics");
      peer.reply(request, { admission: { paused: true, revision: 1, lastReceipt } });
      expect((await operation(await checked)).operation.status).toBe("unknown");
    }
    const checked = reconcile(api, input.operationId);
    peer.reply(await peer.next(), { admission: { paused: false, revision: 2, lastReceipt: receiptFor(input, "pause") } });
    expect((await operation(await checked)).operation.status).toBe("succeeded");
    expect(peer.requests.filter((request) => request.kind === "management_admission")).toHaveLength(1);
  });

  test("a late matching current-socket response upgrades unknown but cannot downgrade success", async () => {
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const unsubscribe = remote.addRpcResponseObserver(api.observeReceipt);
    try {
      const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
      const sent = admission(api, input);
      const request = await peer.next();
      expect((await operation(await sent)).operation.status).toBe("unknown");
      const receipt = receiptFor(input, "pause");
      api.observeReceipt("other-node", request, { type: "node.rpc.response", reqId: request.reqId, status: 200, bodyJson: { receipt } });
      expect(api.ledger.get(input.operationId).status).toBe("unknown");
      peer.reply(request, { receipt, admission: { paused: true, revision: 1, changedAt: receipt.appliedAt, lastReceipt: receipt } });
      expect(api.ledger.get(input.operationId)).toMatchObject({ status: "succeeded", receipt });
      peer.reply(request, { error: { code: "execution_failed" } }, 500);
      expect(api.ledger.get(input.operationId).status).toBe("succeeded");
    } finally { unsubscribe(); }
  });

  test("socket replacement ignores the old receipt and requires a new hello before management", async () => {
    const remote = registry();
    const oldPeer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    const unsubscribe = remote.addRpcResponseObserver(api.observeReceipt);
    try {
      const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
      const sent = admission(api, input);
      const request = await oldPeer.next();
      const replacement = { send() {}, close() {} } as unknown as ServerWebSocket<unknown>;
      remote.registerSocket(replacement, meta);
      expect((await operation(await sent)).operation.status).toBe("unknown");
      oldPeer.reply(request, { receipt: receiptFor(input, "pause"), admission: { paused: true } });
      expect(api.ledger.get(input.operationId).status).toBe("unknown");
      await expect(remote.rpc(nodeId, { kind: "management_diagnostics" })).rejects.toMatchObject({ code: "capability_unsupported" });
      remote.handleMessage(oldPeer.socket, nodeId, JSON.stringify({ type: "node.hello", ...meta, capabilities: NODE_CAPABILITIES }), callbacks);
      expect(remote.getNode(nodeId)?.capabilities).toEqual([]);
      const current = connect(remote);
      const checked = reconcile(api, input.operationId);
      const diagnostic = await current.next();
      expect(diagnostic.kind).toBe("management_diagnostics");
      current.reply(diagnostic, { admission: { paused: true, lastReceipt: receiptFor(input, "pause") } });
      expect((await operation(await checked)).operation.status).toBe("succeeded");
      expect(current.requests.filter((message) => message.kind === "management_admission")).toHaveLength(0);
    } finally { unsubscribe(); }
  });

  test("lost archive response reconciles only its registered project, not another REQ-001", async () => {
    const first = await cancelledProject();
    const second = await cancelledProject();
    const project = registerHubProject(first.root).project;
    registerHubProject(second.root);
    let reads = 0;
    const fixture = makeApi({ root: first.root, handler: async (req, _url, root) => {
      if (req.method === "POST") {
        await setRequirementArchived(root, "REQ-001", await req.json());
        throw new WorkbenchError("execution_failed", "Response lost after commit");
      }
      reads++;
      return json({ detail: getRequirement(root, "REQ-001") });
    } });
    const input = { archived: true, expectedRevision: first.detail.state.revision, operationId: randomUUID() };
    const result = await archive(fixture.api, { root: first.root, nodeId: "local", projectId: project.id }, input);
    expect((await operation(result)).operation.status).toBe("unknown");
    removeHubProject(project.id);
    const checked = await operation(await reconcile(fixture.api, input.operationId));
    expect(checked.operation.status).toBe("unknown");
    expect(reads).toBe(0);
    expect(getRequirement(second.root, "REQ-001").state.archivedAt).toBeUndefined();
    registerHubProject(first.root);
    expect((await operation(await reconcile(fixture.api, input.operationId))).operation.status).toBe("succeeded");
    expect(reads).toBe(1);
  });

  test("late archive observations bind the registered root, request and requirement, not just a receipt UUID", async () => {
    const { root, detail } = await cancelledProject();
    const project = registerHubProject(root, { nodeId }).project;
    const fixture = makeApi();
    const input = { archived: true, expectedRevision: detail.state.revision, operationId: randomUUID() };
    fixture.api.ledger.submit({ operationId: input.operationId, nodeId, projectId: project.id, requirementId: "REQ-001", action: "archive", expectedRevision: input.expectedRevision });
    fixture.api.ledger.finish(input.operationId, "unknown");
    const result = await setRequirementArchived(root, "REQ-001", input);
    const payload: Payload = { kind: "project_http", projectRoot: root, method: "POST", pathname: "/api/requirements/REQ-001/archive", bodyText: JSON.stringify(input) };
    const response: NodeRpcResponse = { type: "node.rpc.response", reqId: randomUUID(), status: 200, bodyJson: result };
    for (const wrong of [
      { ...payload, projectRoot: `${root}/other` },
      { ...payload, pathname: "/api/requirements/REQ-002/archive" },
      { ...payload, bodyText: JSON.stringify({ ...input, archived: false }) },
      { ...payload, bodyText: JSON.stringify({ ...input, expectedRevision: input.expectedRevision + 1 }) },
    ]) {
      fixture.api.observeReceipt(nodeId, wrong, response);
      expect(fixture.api.ledger.get(input.operationId).status).toBe("unknown");
    }
    removeHubProject(project.id);
    fixture.api.observeReceipt(nodeId, payload, response);
    expect(fixture.api.ledger.get(input.operationId).status).toBe("unknown");
    registerHubProject(root, { nodeId });
    fixture.api.observeReceipt(nodeId, payload, response);
    expect(fixture.api.ledger.get(input.operationId).status).toBe("succeeded");
  });

  test("corrupt ledger blocks delivery and reconciliation writes, preserves bytes, and leaves diagnostics readable", async () => {
    const ledgerFile = path.join(hubDir, "management-operations.json");
    const damaged = "{ broken ledger\n";
    fs.writeFileSync(ledgerFile, damaged);
    const remote = registry();
    const peer = connect(remote);
    const { api } = makeApi({ nodeRegistry: remote });
    await expect(admission(api, { paused: true, expectedRevision: 0, operationId: randomUUID() })).rejects.toMatchObject({ code: "corrupt_record" });
    await expect(reconcile(api, randomUUID())).rejects.toMatchObject({ code: "corrupt_record" });
    expect(peer.requests).toHaveLength(0);
    const read = hubRequest(api, `/api/hub/nodes/${nodeId}/diagnostics`);
    const request = await peer.next();
    expect(request.kind).toBe("management_diagnostics");
    peer.reply(request, { admission: { paused: false, revision: 0, lastReceipt: null } });
    expect((await read).status).toBe(200);
    expect(fs.readFileSync(ledgerFile, "utf8")).toBe(damaged);
  });

  test("actual server rejects cross-origin and bearer-only management, while browser cookies and ordinary bearer reads work", async () => {
    const { root, detail } = await cancelledProject(true);
    const { password } = resetAuthPassword(hubDir);
    const server = await startWorkbenchServer({ root, port: 0, hostname: "0.0.0.0", writeDiscovery: false, hubMode: true });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const project = registerHubProject(root).project;
    const host = "192.0.2.10:4318";
    const origin = `http://${host}`;
    const input = { archived: true, expectedRevision: detail.state.revision, operationId: randomUUID() };
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { Host: host, "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toContain("wb_session=");
    const browser = { Host: host, Cookie: cookie!, Origin: origin, "Content-Type": "application/json" };
    const writes = [
      { pathname: `/api/requirements/REQ-001/archive?project=${project.id}`, body: input },
      { pathname: `/api/hub/nodes/${nodeId}/admission`, body: { paused: true, expectedRevision: 0, operationId: randomUUID() } },
      { pathname: `/api/hub/management-operations/${randomUUID()}/reconcile`, body: {} },
      { pathname: `/api/hub/management-operations/${randomUUID()}/retire`, body: { acknowledgeUnknown: true } },
    ];
    for (const { pathname, body } of writes) {
      const rejectedHeaders: Record<string, string>[] = [
        { ...browser, Origin: "https://attacker.invalid" },
        { Host: host, Authorization: `Bearer ${password}`, Origin: origin, "Content-Type": "application/json" },
        { Origin: "https://attacker.invalid", "Content-Type": "application/json" },
      ];
      for (const headers of rejectedHeaders) {
        const response = await fetch(`${base}${pathname}`, { method: "POST", headers, body: JSON.stringify(body) });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
      }
    }
    expect(getRequirement(root, "REQ-001").state.archivedAt).toBeUndefined();
    const ordinary = await fetch(`${base}/api/requirements/REQ-001?project=${project.id}`, { headers: { Host: host, Authorization: `Bearer ${password}` } });
    expect(ordinary.status).toBe(200);
    for (const pathname of ["/api/hub/management-operations", `/api/hub/nodes/${nodeId}/diagnostics`]) {
      expect((await fetch(`${base}${pathname}`, { headers: { Host: host, Authorization: `Bearer ${password}` } })).status).toBe(403);
    }
    const history = await fetch(`${base}/api/hub/management-operations`, { headers: browser });
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual({ operations: [] });
    const missingRetirement = await fetch(`${base}/api/hub/management-operations/${randomUUID()}/retire`, {
      method: "POST", headers: browser, body: JSON.stringify({ acknowledgeUnknown: true }),
    });
    expect(missingRetirement.status).toBe(404);
    expect(await missingRetirement.json()).toMatchObject({ error: { code: "not_found" } });
    const archived = await fetch(`${base}${writes[0]!.pathname}`, { method: "POST", headers: browser, body: JSON.stringify(input) });
    expect(archived.status).toBe(200);
    expect((await operation(archived)).operation.status).toBe("succeeded");
    expect(getRequirement(root, "REQ-001").state.archivedAt).toBeNumber();
  });

  test("actual routes require explicit registered project IDs and reject body roots before any Core mutation", async () => {
    const first = await cancelledProject(true);
    const second = await cancelledProject(true);
    const server = await startWorkbenchServer({ root: first.root, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);
    const project = registerHubProject(first.root).project;
    const other = registerHubProject(second.root).project;
    const baseInput = { archived: true, expectedRevision: first.detail.state.revision, operationId: randomUUID() };
    const attempt = (suffix: string, body: unknown) => fetch(`${server.url}/api/requirements/REQ-001/archive${suffix}`, {
      method: "POST", headers: { Origin: server.url, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    for (const [suffix, body, status, code] of [
      ["", baseInput, 400, "invalid_input"],
      ["?project=unregistered-project", baseInput, 404, "not_found"],
      [`?project=${project.id}`, { ...baseInput, root: second.root }, 400, "invalid_input"],
      [`?project=${project.id}`, { ...baseInput, projectRoot: second.root }, 400, "invalid_input"],
      [`?project=${project.id}`, { ...baseInput, projectId: other.id }, 400, "invalid_input"],
    ] as const) {
      const response = await attempt(suffix, body);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
    expect(getRequirement(first.root, "REQ-001").state.revision).toBe(first.detail.state.revision);
    expect(getRequirement(second.root, "REQ-001").state.revision).toBe(second.detail.state.revision);
    const history = await fetch(`${server.url}/api/hub/management-operations`);
    expect(await history.json()).toEqual({ operations: [] });
  });

  test("single-project routes accept only explicit default and keep corrupt-ledger ordinary reads available", async () => {
    const { root, detail } = await cancelledProject(true);
    const damaged = "{ invalid management ledger";
    const ledgerFile = path.join(hubDir, "management-operations.json");
    fs.writeFileSync(ledgerFile, damaged);
    const server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false });
    servers.push(server);
    const input = { archived: true, expectedRevision: detail.state.revision, operationId: randomUUID() };
    for (const project of ["", "not-default", "default"]) {
      const response = await fetch(`${server.url}/api/requirements/REQ-001/archive${project ? `?project=${project}` : ""}`, {
        method: "POST", headers: { Origin: server.url, "Content-Type": "application/json" }, body: JSON.stringify(input),
      });
      expect(response.status).toBe(project === "default" ? 500 : project ? 404 : 400);
      expect(await response.json()).toMatchObject({ error: { code: project === "default" ? "corrupt_record" : project ? "not_found" : "invalid_input" } });
    }
    const read = await fetch(`${server.url}/api/requirements/REQ-001?project=default`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ detail: { state: { revision: detail.state.revision } } });
    const preview = await fetch(`${server.url}/api/requirements/REQ-001/archive-preview?project=default`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ nodeId: "local", projectId: "default", archivedAt: null });
    expect(fs.readFileSync(ledgerFile, "utf8")).toBe(damaged);
  });
  test("accepted approval survives a later pause, while a newly paused approval has no side effects", async () => {
    const root = temporary();
    const nodeDir = temporary();
    execFileSync("git", ["init", "--quiet", root]);
    execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "--no-gpg-sign", "--quiet", "-m", "fixture"]);
    await initProject(root, { privacyMode: "tracked" });
    for (const goal of ["Already accepted approval", "Not accepted while paused"]) {
      const created = await createRequirement(root, {
        goal, criteria: [{ id: "AC-1", description: "Fixture check", command: "echo ok", required: true }],
      });
      await propose(root, created.state.id, { designMarkdown: "# Plan\nPreserve approval but do not start after pause.", actor: "agent" });
    }
    const server = await startWorkbenchServer({ root: temporary(), port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);
    const project = registerHubProject(root, { nodeId, name: "Isolated approval" }).project;
    const received = new Set<string>();
    const listeners = new Map<string, () => void>();
    let child: Subprocess | undefined;
    const waitForMessage = (type: string) => {
      if (received.has(type)) return Promise.resolve();
      const deferred = Promise.withResolvers<void>();
      listeners.set(type, deferred.resolve);
      return deferred.promise;
    };
    const command = async (type: string, reply: string) => {
      received.delete(reply);
      const acknowledged = waitForMessage(reply);
      child!.send({ type });
      await acknowledged;
    };
    const post = (pathname: string, body: unknown) => fetch(`${server.url}${pathname}`, {
      method: "POST", headers: { Origin: server.url, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/management_node.ts"), server.url, nodeId], {
        env: { ...process.env, WORKBENCH_HUB_DIR: nodeDir, WORKBENCH_TEST_LEGACY_NODE: "0", WORKBENCH_TEST_NODE_TOKEN: "" },
        stdout: "ignore", stderr: "ignore",
        ipc(message) {
          if (typeof message !== "object" || message === null || !("type" in message) || typeof message.type !== "string") return;
          received.add(message.type);
          listeners.get(message.type)?.();
          listeners.delete(message.type);
        },
      });
      await waitForMessage("connected");
      const deadline = Date.now() + 3_000;
      let ready = false;
      while (Date.now() < deadline) {
        const response = await fetch(`${server.url}/api/hub/nodes/${nodeId}/diagnostics`);
        if (response.status === 200) { ready = true; break; }
        const delay = Promise.withResolvers<void>();
        setTimeout(delay.resolve, 10);
        await delay.promise;
      }
      expect(ready).toBe(true);
      const acceptedBefore = getRequirement(root, "REQ-001").state;
      const rejectedBefore = getRequirement(root, "REQ-002").state;
      await command("arm_run_barrier", "barrier_armed");
      const waiting = waitForMessage("run_waiting");
      const accepted = post(`/api/requirements/REQ-001/approve?project=${project.id}`, {
        expectedRevision: acceptedBefore.revision, createSandbox: false, autoImplement: true, harness: "codex", model: "fixture-model",
      });
      await waiting;
      expect(getRequirement(root, "REQ-001").state).toMatchObject({ stage: "coding", revision: acceptedBefore.revision + 1 });
      const pause = await post(`/api/hub/nodes/${nodeId}/admission`, { paused: true, expectedRevision: 0, operationId: randomUUID() });
      expect(pause.status).toBe(200);
      expect((await operation(pause)).operation.status).toBe("succeeded");
      await command("continue", "continued");
      const approval = await accepted;
      expect(approval.status).toBe(200);
      expect(await approval.json()).toMatchObject({ detail: { state: { stage: "coding" } }, dispatchError: { code: "node_paused" } });
      const acceptedAfter = getRequirement(root, "REQ-001").state;
      expect(acceptedAfter.approval).toBeTruthy();
      expect(acceptedAfter.agentRuns ?? []).toHaveLength(0);
      const rejected = await post(`/api/requirements/REQ-002/approve?project=${project.id}`, {
        expectedRevision: rejectedBefore.revision, createSandbox: false, autoImplement: true, harness: "codex", model: "fixture-model",
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ error: { code: "node_paused" } });
      expect(getRequirement(root, "REQ-002").state).toEqual(rejectedBefore);
      const diagnostics = await fetch(`${server.url}/api/hub/nodes/${nodeId}/diagnostics`);
      expect(await diagnostics.json()).toMatchObject({ activeRunCount: 0, admission: { paused: true } });
    } finally {
      if (child && child.exitCode === null) {
        child.send({ type: "stop" });
        await child.exited;
      }
    }
  });
});

