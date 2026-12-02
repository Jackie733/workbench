import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorkbenchError } from "../../src/core/errors.ts";
import { atomicWriteJson } from "../../src/core/fs.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { continueRequirementRun } from "../../src/hub/executor/requirement_continuation.ts";
import { ManagementOperations } from "../../src/hub/management_operations.ts";
import { NodeAdmissionStore, projectNodeDiagnostics, requiresNodeAdmission } from "../../src/hub/node_management.ts";
import { NodeInventory } from "../../src/hub/node_inventory.ts";
import { filterNodeCapabilities, NODE_CAPABILITIES, type ManagementOperation, type RemoteNodeInfo } from "../../src/hub/types.ts";
import "./management_api_cases.ts";

const dirs: string[] = [];
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-management-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const scope = "a".repeat(64);
const node: RemoteNodeInfo = { nodeId: "fixture-node", name: "Fixture", hostname: "host", platform: "linux", isLocal: false,
  connected: true, connectedAt: 1, lastSeenAt: 2, harnesses: [], activeRuns: [], managementReady: true,
  capabilities: [...NODE_CAPABILITIES], workbenchVersion: "1.0.0", revision: "a".repeat(40) };

describe("node management persistence", () => {
  test("retains accepted prototype-like node IDs without inherited properties", () => {
    const dir = temp(); const inventory = new NodeInventory(dir);
    for (const nodeId of ["__proto__", "constructor", "toString"]) inventory.observe({ ...node, nodeId });
    expect(new NodeInventory(dir).list().map((entry) => entry.nodeId).sort()).toEqual(["__proto__", "constructor", "toString"].sort());
  });

  test("filters capabilities and retains only whitelisted offline inventory metadata", () => {
    expect(filterNodeCapabilities(["node.admission.v1", "arbitrary.command", "node.admission.v1"])).toEqual(["node.admission.v1"]);
    const dir = temp();
    const inventory = new NodeInventory(dir);
    expect(inventory.list()).toEqual([]);
    inventory.observe(node);
    const file = path.join(dir, "node-inventory.json");
    const first = fs.readFileSync(file, "utf8");
    inventory.observe({ ...node, lastSeenAt: 3 });
    expect(fs.readFileSync(file, "utf8")).toBe(first);
    inventory.observe({ ...node, lastSeenAt: 4 }, true);
    expect(new NodeInventory(dir).list()).toEqual([expect.objectContaining({ nodeId: node.nodeId, connected: false,
      managementReady: false, lastSeenAt: 4, capabilities: [...NODE_CAPABILITIES] })]);
    expect(Object.keys(JSON.parse(first).nodes[node.nodeId]).sort()).toEqual([
      "capabilities", "connectedAt", "hostname", "lastSeenAt", "name", "platform", "revision", "workbenchVersion"].sort());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test.each(["{", JSON.stringify({ schemaVersion: 1, nodes: { "../bad": {} } }),
    JSON.stringify({ schemaVersion: 1, nodes: { [node.nodeId]: { ...node, capabilities: ["arbitrary.command"] } } })])(
    "preserves damaged inventory and warns without overwriting: %s", (raw) => {
      const dir = temp(); const file = path.join(dir, "node-inventory.json"); fs.writeFileSync(file, raw);
      const inventory = new NodeInventory(dir);
      expect(inventory.warnings()).toEqual(["node_inventory_unavailable"]);
      inventory.observe(node); inventory.observe(node, true);
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
    });

  test("CAS increments for every new command and only replays the last matching receipt", () => {
    const dir = temp(); const store = new NodeAdmissionStore(dir, scope);
    expect(store.read()).toEqual({ paused: false, revision: 0, changedAt: null, lastReceipt: null });
    const input = { paused: true, expectedRevision: 0, operationId: randomUUID() };
    const first = store.set(input);
    const bytes = fs.readFileSync(store.filePath, "utf8");
    expect(new NodeAdmissionStore(dir, scope).set(input)).toEqual(first);
    expect(fs.readFileSync(store.filePath, "utf8")).toBe(bytes);
    expect(() => store.set({ ...input, paused: false })).toThrow(WorkbenchError);
    expect(() => store.set({ ...input, expectedRevision: 1 })).toThrow(WorkbenchError);
    expect(() => store.set({ ...input, operationId: randomUUID() })).toThrow(WorkbenchError);
    expect(store.set({ ...input, operationId: randomUUID(), expectedRevision: 1 }).receipt.appliedRevision).toBe(2);
    expect(() => store.set(input)).toThrow(WorkbenchError);
    const resumed = store.set({ paused: false, operationId: randomUUID(), expectedRevision: 2 });
    expect(resumed.admission.paused).toBe(false);
    expect(resumed.receipt.action).toBe("resume");
    expect(fs.statSync(store.filePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(store.filePath)).mode & 0o777).toBe(0o700);
    expect(new NodeAdmissionStore(dir, "b".repeat(64)).read().revision).toBe(0);
  });

  test.each(["{", JSON.stringify({ schemaVersion: 1, paused: false, revision: 2, changedAt: null, lastReceipt: null }),
    " ".repeat(64 * 1024 + 1)])("corrupt admission fails closed and diagnostics stay readable", (raw) => {
      const store = new NodeAdmissionStore(temp(), scope); fs.writeFileSync(store.filePath, raw);
      expect(() => store.assertWorkAllowed()).toThrow(WorkbenchError);
      expect(() => store.set({ paused: false, operationId: randomUUID(), expectedRevision: 0 })).toThrow(WorkbenchError);
      const diagnostics = projectNodeDiagnostics(store, { sourceRevision: undefined, activeRunCount: 1,
        inFlightProjectRequests: 2, updatePhase: null, updateBlocksWork: false });
      expect(diagnostics).toMatchObject({ admission: null, admissionError: "corrupt_record", sourceRevision: null,
        activeRunCount: 1, inFlightProjectRequests: 2, updatePhase: null });
      expect(fs.readFileSync(store.filePath, "utf8")).toBe(raw);
    });

  test("pause only permits reads, exact cancellation endpoints and archive maintenance", () => {
    for (const pathname of ["/api/requirements", "/api/project/config", "/arbitrary"]) {
      expect(requiresNodeAdmission({ kind: "project_http", method: "GET", pathname })).toBe(false);
      expect(requiresNodeAdmission({ kind: "project_http", method: "HEAD", pathname })).toBe(false);
      expect(requiresNodeAdmission({ kind: "project_http", method: "DELETE", pathname })).toBe(true);
    }
    for (const pathname of ["/api/requirements/REQ-001/runs/run-1/cancel", "/api/threads/topic-1/runs/run-2/cancel", "/api/requirements/REQ-001/archive"]) {
      expect(requiresNodeAdmission({ kind: "project_http", method: "POST", pathname })).toBe(false);
      expect(requiresNodeAdmission({ kind: "project_http", method: "PUT", pathname })).toBe(true);
    }
    for (const kind of ["browse", "projects_snapshot", "refresh_harnesses", "management_diagnostics", "management_admission"] as const) {
      expect(requiresNodeAdmission({ kind })).toBe(false);
    }
    for (const kind of ["register_probe", "upload_stage"] as const) expect(requiresNodeAdmission({ kind })).toBe(true);
    expect(requiresNodeAdmission({ kind: "project_http", method: "POST", pathname: "/api/requirements/REQ-001/run" })).toBe(true);
  });

  test("executor guards precede any requirement/thread reads or writes and are removable", async () => {
    const executor = new HubExecutor({ initialHarnesses: [] });
    let calls = 0;
    const release = executor.addRunAdmissionGuard(() => { calls++; throw new WorkbenchError("node_paused", "paused"); });
    await expect(executor.startRun({ root: "/nonexistent", requirementId: "REQ-001", action: "ask" })).rejects.toMatchObject({ code: "node_paused" });
    await expect(executor.startThreadRun({ root: "/nonexistent", threadId: "thread", message: "test" })).rejects.toMatchObject({ code: "node_paused" });
    expect(calls).toBe(2); release();
    await expect(executor.startRun({ root: "/nonexistent", requirementId: "REQ-001", action: "ask" })).rejects.not.toMatchObject({ code: "node_paused" });
  });

  for (const code of ["node_paused", "corrupt_record"] as const) {
    test(`automatic continuation stops on ${code} without trying another branch`, async () => {
      let attempts = 0;
      const executor = new HubExecutor({ initialHarnesses: [] });
      executor.addRunAdmissionGuard(() => { attempts++; throw new WorkbenchError(code, "blocked"); });
      const input = { host: executor, input: { root: "/nonexistent", requirementId: "REQ-001", action: "ask" },
        base: "/nonexistent", id: "REQ-001", runId: "run", target: { harness: "codex", model: "test" }, job: {}, tier: "sota",
        isAskTrack: true, shouldFallbackFromRpc: true, shouldRetryPlainText: true, sessionExpired: true,
        canRescueReviewFormat: false, nativeSessionId: undefined, bugPausedReason: null, postRunDetail: null,
        snap: null, unrelatedTimeoutFiles: undefined, autoHealPending: true, status: "failed", isDesignReview: false,
        parsedReview: null, readyForReview: false, noCodeChange: false, modelUnavailable: true, rateLimited: true,
        reviewParseFailed: false } as unknown as Parameters<typeof continueRequirementRun>[0];
      expect(await continueRequirementRun(input)).toEqual({ chainContinues: false }); expect(attempts).toBe(1);
    });
  }
});

describe("management operation ledger", () => {
  const submission = () => ({ nodeId: "fixture-node", operationId: randomUUID(), action: "pause" as const, expectedRevision: 0 });
  test("binds UUIDs to command and target and recovers crash submissions as unknown", () => {
    const dir = temp(); const ledger = new ManagementOperations(dir); const input = submission();
    expect(ledger.submit(input).created).toBe(true); expect(ledger.submit(input).created).toBe(false);
    for (const changed of [{ nodeId: "other-node" }, { action: "resume" as const }, { expectedRevision: 1 }]) {
      expect(() => ledger.submit({ ...input, ...changed })).toThrow(WorkbenchError);
    }
    new ManagementOperations(dir).recoverSubmitted();
    expect(ledger.get(input.operationId).status).toBe("unknown");
    const receipt = { operationId: input.operationId, action: input.action, expectedRevision: 0, appliedRevision: 1, appliedAt: Date.now() };
    expect(() => ledger.finish(input.operationId, "succeeded", { ...receipt, appliedRevision: 2 })).toThrow(WorkbenchError);
    expect(ledger.finish(input.operationId, "succeeded", receipt).status).toBe("succeeded");
    expect(ledger.finish(input.operationId, "unknown").status).toBe("succeeded");
    expect(fs.statSync(path.join(dir, "management-operations.json")).mode & 0o777).toBe(0o600);
  });

  test("retains 500 terminals plus unresolved records and refuses more than 500 unresolved", () => {
    const dir = temp(); const file = path.join(dir, "management-operations.json"); const ledger = new ManagementOperations(dir);
    const pending = { ...submission(), requestedAt: 1, status: "unknown" as const };
    const terminal: ManagementOperation[] = Array.from({ length: 500 }, (_, n) => ({ ...submission(), requestedAt: n + 2,
      finishedAt: n + 2, status: "rejected" }));
    atomicWriteJson(file, { schemaVersion: 1, operations: [pending, ...terminal] });
    const input = submission(); ledger.submit(input); ledger.finish(input.operationId, "rejected", undefined, "invalid_input");
    expect(ledger.list()).toHaveLength(501); expect(ledger.get(pending.operationId).status).toBe("unknown");
    expect(() => ledger.get(terminal[0]!.operationId)).toThrow(WorkbenchError);
    atomicWriteJson(file, { schemaVersion: 1, operations: Array.from({ length: 500 }, () => ({ ...submission(), requestedAt: 1, status: "unknown" })) });
    expect(() => ledger.submit(submission())).toThrow(WorkbenchError);
    expect(ledger.list()).toHaveLength(500);
  });

  test("retirement frees capacity, preserves UUID binding and accepts only a later proven success", () => {
    const dir = temp(); const file = path.join(dir, "management-operations.json"); const ledger = new ManagementOperations(dir);
    const unknown: ManagementOperation[] = Array.from({ length: 500 }, () => ({ ...submission(), requestedAt: 1, status: "unknown" }));
    atomicWriteJson(file, { schemaVersion: 1, operations: unknown });
    const original = unknown[0]!;
    expect(() => ledger.submit(submission())).toThrow(WorkbenchError);
    const retired = ledger.retire(original.operationId);
    expect(retired.status).toBe("retired");
    expect(retired.receipt).toBeUndefined();
    expect(new ManagementOperations(dir).get(original.operationId).status).toBe("retired");
    expect(ledger.retire(original.operationId).status).toBe("retired");
    expect(ledger.submit(original)).toMatchObject({ created: false, operation: { status: "retired" } });
    expect(() => ledger.submit({ ...original, action: "resume" })).toThrow(WorkbenchError);
    const next = submission();
    expect(ledger.submit(next).created).toBe(true);
    expect(() => ledger.retire(next.operationId)).toThrow(WorkbenchError);
    expect(ledger.finish(original.operationId, "unknown").status).toBe("retired");
    const receipt = { operationId: original.operationId, action: original.action, expectedRevision: 0, appliedRevision: 1, appliedAt: Date.now() };
    expect(() => ledger.finish(original.operationId, "succeeded", { ...receipt, operationId: randomUUID() })).toThrow(WorkbenchError);
    expect(ledger.finish(original.operationId, "succeeded", receipt)).toMatchObject({ status: "succeeded", receipt });
    expect(() => ledger.retire(original.operationId)).toThrow(WorkbenchError);
    ledger.finish(next.operationId, "rejected");
    expect(() => ledger.retire(next.operationId)).toThrow(WorkbenchError);
  });

  test("standalone UUIDs are bound to repository identity, including ambiguous legacy entries", () => {
    const ledger = new ManagementOperations(temp());
    const original = { ...submission(), nodeId: "local", projectId: "default", requirementId: "REQ-001",
      action: "archive" as const, repositoryId: "a".repeat(64) };
    ledger.submit(original);
    expect(() => ledger.submit({ ...original, repositoryId: "b".repeat(64) })).toThrow(WorkbenchError);
    expect(() => ledger.submit({ ...original, repositoryId: undefined })).toThrow(WorkbenchError);
    const legacy = { ...original, operationId: randomUUID(), repositoryId: undefined };
    ledger.submit(legacy);
    expect(() => ledger.submit({ ...legacy, repositoryId: original.repositoryId })).toThrow(WorkbenchError);
  });

  test.each(["{", JSON.stringify({ schemaVersion: 1, operations: [{}] }), " ".repeat(1024 * 1024 + 1)])(
    "corrupt or truncated ledger preserves original bytes and prevents every write", (raw) => {
      const dir = temp(); const file = path.join(dir, "management-operations.json"); fs.writeFileSync(file, raw);
      const ledger = new ManagementOperations(dir);
      expect(() => ledger.submit(submission())).toThrow(WorkbenchError);
      expect(() => ledger.recoverSubmitted()).toThrow(WorkbenchError);
      expect(() => ledger.finish(randomUUID(), "unknown")).toThrow(WorkbenchError);
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
    });
});
