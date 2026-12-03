import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelRequirement, createRequirement, getRequirement, getRequirementArchivePreview, initProject,
  listRequirements, reopenRequirement, setRequirementArchived, startAgentRun, finishAgentRun,
  listRequirementAgentRuns,
  type RequirementArchiveInput,
} from "../../src/core/engine.ts";
import { projectRequirementSummary } from "../../src/core/engine/shared.ts";
import { atomicWriteJson } from "../../src/core/fs.ts";
import { pendingDeliverySettlement } from "../../src/core/completion.ts";
import { inspectRequirementSandboxRegistration, listProjectSandboxes, sandboxKey, sandboxRegistryPath, writeSandboxes } from "../../src/core/sandbox.ts";
import { listRequirementIds, mutateRequirement, readProject } from "../../src/core/store.ts";
import { MAX_TIMELINE, type AgentRunRecord, type ManagementReceipt, type RequirementDetail, type RequirementScope, type RequirementSummary } from "../../src/core/types.ts";
import { isRecord, validateRequirementState } from "../../src/core/validate.ts";
import { executeWorkbenchTool } from "../../src/mcp/tools.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const dirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const previousHubDir = process.env.WORKBENCH_HUB_DIR;
afterEach(() => {
  servers.splice(0).forEach((server) => server.stop());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  if (previousHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHubDir;
});
function temp() { const dir = mkdtempSync(join(tmpdir(), "wb-archive-")); dirs.push(dir); return dir; }
async function fixture(stage: "planning" | "done" | "cancelled" = "cancelled") {
  process.env.WORKBENCH_HUB_DIR = temp();
  const root = temp();
  await initProject(root, { privacyMode: "local" });
  const created = await createRequirement(root, { goal: "Archive without delivery or cleanup" });
  let state = created.state;
  if (stage === "cancelled") state = (await cancelRequirement(root, state.id, { reason: "Cancelled by human" })).state;
  if (stage === "done") {
    state = (await mutateRequirement(root, state.id, state.revision, ({ state }) => ({ state: {
      ...state, stage: "done", acceptance: {
        acceptedAt: 100, specHash: state.specHash, codeSnapshotHash: "a".repeat(64), verificationIds: [], note: "Keep acceptance",
      }, deliverySettlement: pendingDeliverySettlement(100),
      github: { repo: "example/repo", issue: { number: 7, url: "https://github.com/example/repo/issues/7", title: "Original issue", state: "closed", lastSyncedAt: 100 },
        pr: { number: 9, url: "https://github.com/example/repo/pull/9", title: "Merged", headBranch: "feature", baseBranch: "main", state: "merged", mergedAt: 200, lastSyncedAt: 200 } },
    } }))).state;
  }
  return { root, id: state.id, state };
}
function input(revision: number, archived = true) { return { archived, expectedRevision: revision, operationId: randomUUID() }; }
function run(id = "test-run"): AgentRunRecord {
  return { id, action: "implement", harness: "test", model: "test", status: "running", startedAt: 1,
    endedAt: null, exitCode: null, durationMs: 0, logPath: `runs/run-${id}.log` };
}
function handler(executor = new HubExecutor({ initialHarnesses: [] })) {
  return createProjectApiHandler({ executor, broadcastUi: () => {}, ensureWatcherFor: () => {},
    getHubOutputLanguage: () => "zh-CN", reloadWebBundle: async () => ({ reloaded: false }) });
}
async function request(root: string, path: string, body?: unknown, api = handler()) {
  const url = new URL(`http://localhost${path}`);
  return api(new Request(url, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), url, root);
}

describe("recoverable requirement archive", () => {
  test("accepted pending delivery archive preserves all nonvisibility state and evidence", async () => {
    const { root, id, state } = await fixture("done");
    const child = await createRequirement(root, { goal: "Child requirement", parentId: id });
    const item = join(root, ".workbench", "items", id);
    mkdirSync(join(item, "evidence"), { recursive: true });
    const evidence = join(item, "evidence", "opaque-evidence.bin");
    writeFileSync(evidence, Buffer.from([0, 255, 1, 2]));
    const sandbox = temp();
    writeFileSync(join(sandbox, "dirty.txt"), "uncommitted work");
    writeSandboxes({ [sandboxKey(root, id)]: { projectRoot: root, requirementId: id, worktreePath: sandbox, branch: "feature/keep", createdAt: 1 } });
    const registryBytes = readFileSync(sandboxRegistryPath());
    const projectBytes = readFileSync(join(root, ".workbench", "project.json"));
    const before = getRequirement(root, id);
    const out = await setRequirementArchived(root, id, input(state.revision));
    const { archivedAt, revision, updatedAt, timeline, ...unchanged } = out.detail.state;
    const { revision: _revision, updatedAt: _updatedAt, timeline: _timeline, ...old } = before.state;
    expect(unchanged).toEqual(old);
    expect(archivedAt).toBeGreaterThan(0);
    expect(revision).toBe(state.revision + 1);
    expect(out.detail.completion).toEqual(before.completion);
    expect(out.detail.completion?.status).toBe("pending_delivery");
    expect(timeline.at(-1)).toMatchObject({ actor: "human", kind: "requirement_archived", at: updatedAt, managementReceipt: out.receipt });
    expect(readFileSync(evidence)).toEqual(Buffer.from([0, 255, 1, 2]));
    expect(readFileSync(sandboxRegistryPath())).toEqual(registryBytes);
    expect(readFileSync(join(sandbox, "dirty.txt"), "utf8")).toBe("uncommitted work");
    expect(readFileSync(join(root, ".workbench", "project.json"))).toEqual(projectBytes);
    expect(listProjectSandboxes(root, { includeMissing: true })).toHaveLength(1);
    expect(getRequirement(root, id).subRequirements?.[0]?.id).toBe(child.state.id);
    expect(getRequirement(root, child.state.id).state.parentId).toBe(id);
    expect(listRequirementIds(root)).toContain(id);
    for (const scope of ["all", "done", "archived"] as const) {
      expect(listRequirements(root, { scope }).find((item) => item.id === id)).toMatchObject({ id, archivedAt, revision });
    }
    for (const scope of ["active", "cancelled"] as const) {
      expect(listRequirements(root, { scope }).some((item) => item.id === id)).toBe(false);
    }
    const restored = await setRequirementArchived(root, id, input(revision, false));
    expect(restored.detail.state.archivedAt).toBeUndefined();
    expect(restored.detail.state.acceptance).toEqual(state.acceptance);
    expect(restored.detail.completion).toEqual(before.completion);
    expect(listRequirements(root, { scope: "active" }).some((item) => item.id === id)).toBe(true);
    expect(listRequirements(root, { scope: "archived" })).toHaveLength(0);
    expect(child.state.id).toBe("REQ-002");
    expect(readProject(root).nextNumber).toBe(3);
  });

  test("historical merged PR and missing settlement retain pending-wrapup and unknown completion", async () => {
    for (const merged of [true, false]) {
      const { root, id, state } = await fixture("done");
      const changed = await mutateRequirement(root, id, state.revision, ({ state }) => ({ state: { ...state, deliverySettlement: null, github: merged ? state.github : null } }));
      const before = getRequirement(root, id).completion;
      expect(before?.status).toBe(merged ? "pending_wrapup" : "unknown");
      expect((await setRequirementArchived(root, id, input(changed.state.revision))).detail.completion).toEqual(before);
    }
  });

  test("cancelled restore retains cancellation; planning and unaccepted done cannot archive", async () => {
    const { root, id, state } = await fixture();
    const out = await setRequirementArchived(root, id, input(state.revision));
    const restored = await setRequirementArchived(root, id, input(out.receipt.appliedRevision, false));
    expect(restored.detail.state.stage).toBe("cancelled");
    expect(listRequirements(root, { scope: "cancelled" })[0]?.id).toBe(id);
    const planning = await createRequirement(root, { goal: "Not terminal" });
    await expect(setRequirementArchived(root, planning.state.id, input(planning.state.revision))).rejects.toMatchObject({ code: "invalid_transition" });
    const done = await mutateRequirement(root, planning.state.id, undefined, ({ state }) => ({ state: { ...state, stage: "done" } }));
    await expect(setRequirementArchived(root, planning.state.id, input(done.state.revision))).rejects.toMatchObject({ code: "invalid_transition" });
  });

  test("CAS, UUID binding, replay after restore and repeated intentions never invent receipts", async () => {
    const { root, id, state } = await fixture();
    await expect(setRequirementArchived(root, id, input(state.revision - 1))).rejects.toMatchObject({ code: "revision_conflict" });
    const command = input(state.revision);
    const out = await setRequirementArchived(root, id, command);
    const bytes = readFileSync(join(root, ".workbench", "items", id, "state.json"));
    expect((await setRequirementArchived(root, id, command)).receipt).toEqual(out.receipt);
    expect(readFileSync(join(root, ".workbench", "items", id, "state.json"))).toEqual(bytes);
    await expect(setRequirementArchived(root, id, { ...command, archived: false })).rejects.toMatchObject({ code: "revision_conflict" });
    await expect(setRequirementArchived(root, id, { ...command, expectedRevision: out.receipt.appliedRevision })).rejects.toMatchObject({ code: "revision_conflict" });
    await expect(setRequirementArchived(root, id, input(out.receipt.appliedRevision))).rejects.toMatchObject({ code: "invalid_transition" });
    const restored = await setRequirementArchived(root, id, input(out.receipt.appliedRevision, false));
    const replay = await setRequirementArchived(root, id, command);
    expect(replay.receipt).toEqual(out.receipt);
    expect(replay.detail.state.revision).toBe(restored.detail.state.revision);
    expect(replay.detail.state.archivedAt).toBeUndefined();
    await mutateRequirement(root, id, undefined, ({ state }) => ({ state: { ...state, timeline: Array.from({ length: MAX_TIMELINE }, (_, i) => ({ id: `event-${i}`, at: i, kind: "discussed", actor: "human", summary: "retained newer event" })) } }));
    await expect(setRequirementArchived(root, id, command)).rejects.toMatchObject({ code: "revision_conflict" });
  });

  test("project lock serializes archive against reopen and running records", async () => {
    const { root, id, state } = await fixture();
    const archived = setRequirementArchived(root, id, input(state.revision));
    const reopened = reopenRequirement(root, id, { reason: "race" });
    await archived;
    await expect(reopened).rejects.toMatchObject({ code: "invalid_transition" });
    const record = run();
    await expect(startAgentRun(root, id, record)).rejects.toMatchObject({ code: "invalid_transition" });
    expect(existsSync(join(root, ".workbench", "items", id, "runs", `run-${record.id}.json`))).toBe(false);
    const current = getRequirement(root, id).state;
    await setRequirementArchived(root, id, input(current.revision, false));
    const gate = Promise.withResolvers<void>();
    const barrier = Promise.withResolvers<void>();
    const blocked = mutateRequirement(root, id, undefined, async ({ state }) => {
      barrier.resolve(); await gate.promise;
      return { state: { ...state, agentRuns: [record] }, runWrite: { record } };
    });
    await barrier.promise;
    const pendingArchive = setRequirementArchived(root, id, input(current.revision + 2));
    gate.resolve(); await blocked;
    await expect(pendingArchive).rejects.toMatchObject({ code: "invalid_transition", details: { runIds: [record.id] } });
    await finishAgentRun(root, id, record.id, { status: "succeeded", endedAt: 2, exitCode: 0, durationMs: 1 }, "finished");
    const after = getRequirement(root, id);
    await setRequirementArchived(root, id, input(after.state.revision));
  });

  test("all archived invariants reject before side files and allow existing run bookkeeping", async () => {
    const { root, id, state } = await fixture();
    const out = await setRequirementArchived(root, id, input(state.revision));
    const sidePath = join(root, ".workbench", "items", id, "handoff.md");
    const before = existsSync(sidePath) ? readFileSync(sidePath) : null;
    await expect(mutateRequirement(root, id, undefined, ({ state }) => ({ state: { ...state, stage: "planning" }, handoffMarkdown: "must not publish" }))).rejects.toMatchObject({ code: "invalid_transition" });
    expect(existsSync(sidePath) ? readFileSync(sidePath) : null).toEqual(before);
    await expect(mutateRequirement(root, id, undefined, (bundle) => {
      bundle.state.agentRuns = [run("in-place")];
      return { state: bundle.state, handoffMarkdown: "must not publish", runWrite: { record: run("in-place") } };
    })).rejects.toMatchObject({ code: "invalid_transition" });
    expect(getRequirement(root, id).state.revision).toBe(out.receipt.appliedRevision);
    // Legacy already-running work may finish; archive never creates or kills it.
    const legacy = { ...out.detail.state, agentRuns: [run("legacy")] };
    atomicWriteJson(join(root, ".workbench", "items", id, "state.json"), legacy);
    expect((await finishAgentRun(root, id, "legacy", { status: "succeeded", endedAt: 2, exitCode: 0, durationMs: 1 }, "done")).state.archivedAt).toBe(out.detail.state.archivedAt);
  });

  test("strict sandbox inspection distinguishes none, registered, missing, symlink and corruption", async () => {
    const { root, id } = await fixture();
    expect(inspectRequirementSandboxRegistration(root, id)).toEqual({ status: "none" });
    const sandbox = temp();
    const record = { projectRoot: root, requirementId: id, worktreePath: sandbox, branch: "keep", createdAt: 1 };
    writeSandboxes({ [sandboxKey(root, id)]: record });
    expect(getRequirementArchivePreview(root, id).sandbox).toEqual({ status: "registered", branch: "keep" });
    rmSync(sandbox, { recursive: true });
    expect(inspectRequirementSandboxRegistration(root, id)).toEqual({ status: "missing", branch: "keep" });
    symlinkSync(root, sandbox);
    expect(inspectRequirementSandboxRegistration(root, id).status).toBe("unknown");
    writeFileSync(sandboxRegistryPath(), "{malformed");
    expect(inspectRequirementSandboxRegistration(root, id)).toEqual({ status: "unknown" });
    atomicWriteJson(sandboxRegistryPath(), { unrelated: { broken: true } });
    expect(inspectRequirementSandboxRegistration(root, id)).toEqual({ status: "unknown" });
    const state = getRequirement(root, id).state;
    const bytes = readFileSync(sandboxRegistryPath());
    await setRequirementArchived(root, id, input(state.revision));
    expect(readFileSync(sandboxRegistryPath())).toEqual(bytes);
  });

  test("receipt and marker validation preserves corrupt source and reports missing records", async () => {
    const { root, id, state } = await fixture();
    const out = await setRequirementArchived(root, id, input(state.revision));
    for (const patch of [{ archivedAt: 0 }, { archivedAt: Number.MAX_SAFE_INTEGER + 1 }, { stage: "coding" }, { stage: "done", acceptance: null }]) {
      expect(() => validateRequirementState({ ...out.detail.state, ...patch }, id)).toThrow();
    }
    const last = out.detail.state.timeline.at(-1)!;
    for (const patch of [{ action: "pause" }, { appliedRevision: 100 }, { appliedAt: 1 }, { operationId: "not-a-uuid" }]) {
      const state = { ...out.detail.state, timeline: [{ ...last, managementReceipt: { ...out.receipt, ...patch } }] };
      expect(() => validateRequirementState(state, id)).toThrow();
    }
    const file = join(root, ".workbench", "items", id, "state.json");
    writeFileSync(file, "{broken");
    await expect(setRequirementArchived(root, id, input(out.receipt.appliedRevision))).rejects.toMatchObject({ code: "corrupt_record" });
    expect(readFileSync(file, "utf8")).toBe("{broken");
    await expect(setRequirementArchived(root, "REQ-999", input(1))).rejects.toMatchObject({ code: "not_found" });
  });

  test("generic UUID receipts and exhausted revisions obey local archive contracts", async () => {
    const { root, id, state } = await fixture();
    const out = await setRequirementArchived(root, id, {
      ...input(state.revision), operationId: "00000000-0000-0000-0000-000000000001",
    });
    const event = out.detail.state.timeline.at(-1)!;
    expect(() => validateRequirementState({ ...out.detail.state,
      timeline: [{ ...event, managementReceipt: { ...out.receipt, extra: true } }],
    })).toThrow();
    const file = join(root, ".workbench", "items", id, "state.json");
    atomicWriteJson(file, { ...out.detail.state, revision: Number.MAX_SAFE_INTEGER });
    const bytes = readFileSync(file);
    await expect(setRequirementArchived(root, id, input(Number.MAX_SAFE_INTEGER, false)))
      .rejects.toMatchObject({ code: "revision_conflict" });
    expect(readFileSync(file)).toEqual(bytes);
    // A retained receipt is still readable without incrementing an exhausted revision.
    expect((await setRequirementArchived(root, id, {
      ...input(state.revision), operationId: out.receipt.operationId,
    })).receipt).toEqual(out.receipt);
  });

  test("accepted requirements with run context snapshots can archive without changing run artifacts", async () => {
    const { root, id, state } = await fixture("done");
    const runs = join(root, ".workbench", "items", id, "runs");
    const record: AgentRunRecord = { ...run("completed"), status: "succeeded", endedAt: 2, exitCode: 0, durationMs: 1 };
    const metadataPath = join(runs, `run-${record.id}.json`);
    const contextPath = join(runs, `run-${record.id}.context.json`);
    atomicWriteJson(metadataPath, record);
    // Context has a larger size limit and a different schema from run metadata.
    const context = JSON.stringify({ runId: record.id, prompt: "x".repeat(300 * 1024) });
    writeFileSync(contextPath, context);
    const metadata = readFileSync(metadataPath);
    expect(listRequirementAgentRuns(root, id)).toEqual([record]);
    const archived = await setRequirementArchived(root, id, input(state.revision));
    expect(listRequirements(root, { scope: "active" })).toEqual([]);
    expect(listRequirements(root, { scope: "archived" })).toEqual([
      expect.objectContaining({ id, archivedAt: archived.receipt.appliedAt }),
    ]);
    expect(archived.detail.state.acceptance).toEqual(state.acceptance);
    expect(readFileSync(metadataPath)).toEqual(metadata);
    expect(readFileSync(contextPath, "utf8")).toBe(context);
  });

  test("file-only run metadata is strict for archive but ordinary history stays tolerant", async () => {
    const { root, id, state } = await fixture();
    const runs = join(root, ".workbench", "items", id, "runs");
    mkdirSync(runs, { recursive: true });
    const file = join(runs, "run-file-only.json");
    const record = run("file-only");
    atomicWriteJson(file, record);
    await expect(setRequirementArchived(root, id, input(state.revision)))
      .rejects.toMatchObject({ code: "invalid_transition", details: { runIds: ["file-only"] } });
    writeFileSync(file, "{corrupt");
    await expect(setRequirementArchived(root, id, input(state.revision)))
      .rejects.toMatchObject({ code: "corrupt_record" });
    expect(listRequirementAgentRuns(root, id)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{corrupt");
    atomicWriteJson(file, { ...record, id: "wrong-id", status: "succeeded", endedAt: 2 });
    await expect(setRequirementArchived(root, id, input(state.revision)))
      .rejects.toMatchObject({ code: "corrupt_record" });
    atomicWriteJson(file, { ...record, status: "succeeded", endedAt: 2 });
    expect((await setRequirementArchived(root, id, input(state.revision))).detail.state.archivedAt).toBeGreaterThan(0);
  });

  test.each(["running", "succeeded"] as const)("archive rejects conflicting run metadata with %s state", async (stateStatus) => {
    const { root, id, state } = await fixture();
    const record = run("conflicting");
    const finished: AgentRunRecord = { ...record, status: "succeeded", endedAt: 2, exitCode: 0, durationMs: 1 };
    const updated = await mutateRequirement(root, id, state.revision, ({ state }) => ({ state: {
      ...state, agentRuns: [stateStatus === "running" ? record : finished],
    } }));
    const item = join(root, ".workbench", "items", id);
    mkdirSync(join(item, "runs"), { recursive: true });
    const file = join(item, "runs", `run-${record.id}.json`);
    atomicWriteJson(file, stateStatus === "running" ? finished : record);
    const stateBytes = readFileSync(join(item, "state.json"));
    const runBytes = readFileSync(file);
    // Ordinary history keeps its finished-record preference; archival checks cannot.
    expect(listRequirementAgentRuns(root, id)).toEqual([expect.objectContaining({ id: record.id, status: "succeeded" })]);
    await expect(setRequirementArchived(root, id, input(updated.state.revision)))
      .rejects.toMatchObject({ code: "invalid_transition", details: { runIds: [record.id] } });
    expect(readFileSync(join(item, "state.json"))).toEqual(stateBytes);
    expect(readFileSync(file)).toEqual(runBytes);
  });

  test("archive HTTP handler checks the local executor, even without a persisted run", async () => {
    const { root, id, state } = await fixture();
    class ActiveExecutor extends HubExecutor {
      override getActiveRuns(target?: string) {
        return !target || target === root
          ? [
              {
                ...run("in-memory"),
                requirementId: id,
                capabilities: {
                  steerMode: "none" as const,
                  interactiveApproval: false,
                  tokenStreaming: false,
                  nativeResume: false,
                },
              },
            ]
          : [];
      }
    }
    await expect(request(root, `/api/requirements/${id}/archive?project=default`,
      input(state.revision), handler(new ActiveExecutor({ initialHarnesses: [] }))))
      .rejects.toMatchObject({ code: "invalid_transition", details: { runIds: ["in-memory"] } });
    expect(getRequirement(root, id).state.archivedAt).toBeUndefined();
    expect(getRequirement(root, id).state.revision).toBe(state.revision);
  });

  test("archived Gitee issue remains an import deduplication match", async () => {
    const { root, id, state } = await fixture();
    const linked = await mutateRequirement(root, id, state.revision, ({ state }) => ({ state: {
      ...state, github: { repo: "example/repo", issue: { number: "I12345", title: "Original issue",
        url: "https://gitee.com/example/repo/issues/I12345", state: "closed", lastSyncedAt: 1 } },
    } }));
    await setRequirementArchived(root, id, input(linked.state.revision));
    const response = await request(root, "/api/requirements/import-issue?project=default", {
      provider: "gitee", giteeIssue: { ident: "I12345", title: "Original issue", state: "closed" },
    });
    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject({ alreadyExisted: true, detail: { state: { id } } });
    expect(listRequirementIds(root)).toEqual([id]);
    expect(readProject(root).nextNumber).toBe(2);
  });

  test.each([false, true])("local server archive-preview and archive preserve receipts and idempotency (hubMode=%s)", async (hubMode) => {
    const { root, id, state } = await fixture();
    let serverRoot = root;
    const projectId = hubMode ? registerHubProject(root).project.id : "default";
    if (hubMode) {
      serverRoot = temp();
      await initProject(serverRoot, { name: "Other local project", privacyMode: "local" });
      await createRequirement(serverRoot, { goal: "Same requirement ID in another project" });
      registerHubProject(serverRoot);
    }
    const server = await startWorkbenchServer({
      root: serverRoot, port: 0, writeDiscovery: false, hubMode,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    servers.push(server);
    const base = `${server.url}/api/requirements/${id}`;
    const scope = `project=${encodeURIComponent(projectId)}`;
    const stateFile = join(root, ".workbench", "items", id, "state.json");
    const post = (command: RequirementArchiveInput) => fetch(`${base}/archive?${scope}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
    });
    const before = readFileSync(stateFile);
    const previewResponse = await fetch(`${base}/archive-preview?${scope}`);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    expect(preview).toMatchObject({ title: state.title, revision: state.revision,
      stage: "cancelled", archivedAt: null, acceptedAt: null, sandbox: { status: "none" } });
    expect(preview).not.toHaveProperty("nodeId");
    expect(preview).not.toHaveProperty("projectId");
    expect(readFileSync(stateFile)).toEqual(before);
    expect((await post(input(state.revision - 1))).status).toBe(409);
    expect(readFileSync(stateFile)).toEqual(before);

    type ArchiveResult = { detail: RequirementDetail; summary: RequirementSummary; receipt: ManagementReceipt };
    const command = input(state.revision);
    const archiveResponse = await post(command);
    expect(archiveResponse.status).toBe(200);
    const archived = await archiveResponse.json() as ArchiveResult;
    expect(Object.keys(archived).sort()).toEqual(["detail", "receipt", "summary"]);
    expect(archived.receipt).toMatchObject({ operationId: command.operationId, action: "archive",
      expectedRevision: state.revision, appliedRevision: state.revision + 1 });
    expect(archived.detail.state).toMatchObject({ id, stage: "cancelled", revision: archived.receipt.appliedRevision,
      archivedAt: archived.receipt.appliedAt });
    expect(archived.summary).toMatchObject({ id, revision: archived.receipt.appliedRevision, archivedAt: archived.receipt.appliedAt });
    expect(archived.summary).toEqual(projectRequirementSummary(archived.detail));
    expect(archived.detail.state.timeline.at(-1)?.managementReceipt).toEqual(archived.receipt);
    const archivedBytes = readFileSync(stateFile);
    const replayResponse = await post(command);
    expect(replayResponse.status).toBe(200);
    expect(await replayResponse.json()).toEqual(archived);
    expect(readFileSync(stateFile)).toEqual(archivedBytes);

    const restorePreview = await fetch(`${base}/archive-preview?${scope}`);
    expect(restorePreview.status).toBe(200);
    expect(await restorePreview.json()).toMatchObject({ revision: archived.receipt.appliedRevision,
      archivedAt: archived.receipt.appliedAt, stage: "cancelled" });
    const restoreCommand = input(archived.receipt.appliedRevision, false);
    const restoreResponse = await post(restoreCommand);
    expect(restoreResponse.status).toBe(200);
    const restored = await restoreResponse.json() as ArchiveResult;
    expect(restored.receipt).toMatchObject({ operationId: restoreCommand.operationId, action: "restore",
      expectedRevision: archived.receipt.appliedRevision, appliedRevision: archived.receipt.appliedRevision + 1 });
    expect(restored.detail.state.archivedAt).toBeUndefined();
    expect(restored.summary.archivedAt).toBeUndefined();
    expect(restored.summary).toEqual(projectRequirementSummary(restored.detail));
    expect(restored.detail.state.stage).toBe("cancelled");
    expect(restored.detail.state.timeline.at(-1)?.managementReceipt).toEqual(restored.receipt);
    const restoredBytes = readFileSync(stateFile);
    expect(await (await post(restoreCommand)).json()).toEqual(restored);
    const oldReplay = await (await post(command)).json() as ArchiveResult;
    expect(oldReplay.receipt).toEqual(archived.receipt);
    expect(oldReplay.detail.state.revision).toBe(restored.receipt.appliedRevision);
    expect(oldReplay.detail.state.archivedAt).toBeUndefined();
    expect(oldReplay.summary.archivedAt).toBeUndefined();
    expect(oldReplay.summary).toEqual(projectRequirementSummary(oldReplay.detail));
    expect(readFileSync(stateFile)).toEqual(restoredBytes);
    if (hubMode) {
      expect(getRequirement(serverRoot, id).state.stage).toBe("planning");
      expect(getRequirement(serverRoot, id).state.archivedAt).toBeUndefined();
    }
  }, 20_000);

  test.each([false, true])("archive writes reject cross-origin simple requests without changing state (hubMode=%s)", async (hubMode) => {
    const { root, id } = await fixture();
    const projectId = hubMode ? registerHubProject(root).project.id : "default";
    const server = await startWorkbenchServer({
      root, port: 0, writeDiscovery: false, hubMode, executor: new HubExecutor({ initialHarnesses: [] }),
    });
    servers.push(server);
    const endpoint = `${server.url}/api/requirements/${id}/archive?project=${projectId}`;
    const stateFile = join(root, ".workbench", "items", id, "state.json");
    const rejectedHeaders: Record<string, string>[] = [
      { Origin: "https://attacker.invalid" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
    ];
    for (const archived of [true, false]) {
      const before = readFileSync(stateFile);
      const command = input(getRequirement(root, id).state.revision, archived);
      for (const headers of rejectedHeaders) {
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "text/plain", ...headers }, body: JSON.stringify(command),
        });
        expect(response.status).toBe(403);
        expect(readFileSync(stateFile)).toEqual(before);
      }
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: new URL(server.url).origin },
        body: JSON.stringify(command),
      });
      expect(response.status).toBe(200);
      expect(getRequirement(root, id).state.archivedAt !== undefined).toBe(archived);
    }
  }, 20_000);

  test("obsolete node WebSocket handshakes are rejected while UI broadcasts remain available", async () => {
    const { root, id, state } = await fixture();
    const server = await startWorkbenchServer({
      root, port: 0, writeDiscovery: false, executor: new HubExecutor({ initialHarnesses: [] }),
    });
    servers.push(server);
    const response = await fetch(`${server.url}/ws?role=node`, {
      headers: {
        Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
      },
    });
    expect(response.status).toBe(400);
    const socket = new WebSocket(server.url.replace(/^http/, "ws") + "/ws?role=ui");
    try {
      const opened = Promise.withResolvers<void>();
      socket.onopen = () => opened.resolve();
      socket.onerror = () => opened.reject(new Error("UI WebSocket failed to open"));
      await opened.promise;
      const update = Promise.withResolvers<Record<string, unknown>>();
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.reason === "requirement.archived") update.resolve(message);
      };
      const archived = await fetch(`${server.url}/api/requirements/${id}/archive`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input(state.revision)),
      });
      expect(archived.status).toBe(200);
      expect(await update.promise).toMatchObject({ root, id, reason: "requirement.archived" });
    } finally {
      socket.close();
    }
  }, 20_000);

  test("HTTP and MCP archive reads reject invalid scopes; no archived item is silently lost", async () => {
    const { root, id, state } = await fixture();
    const api = handler();
    const previewRes = await request(root, `/api/requirements/${id}/archive-preview?project=default`, undefined, api);
    const preview: unknown = await previewRes!.json();
    expect(preview).toMatchObject({ title: state.title, revision: state.revision, stage: "cancelled", archivedAt: null, acceptedAt: null, sandbox: { status: "none" } });
    const response = await request(root, `/api/requirements/${id}/archive?project=default`, input(state.revision), api);
    expect(response?.status).toBe(200);
    const payload: unknown = await response!.json();
    if (!isRecord(payload) || !isRecord(payload.summary) || !isRecord(payload.receipt) ||
      !isRecord(payload.detail) || !isRecord(payload.detail.state)) throw new Error("Missing archive response fields");
    expect(payload.summary.archivedAt).toBe(payload.receipt.appliedAt);
    expect(payload.detail.state.archivedAt).toBe(payload.summary.archivedAt);
    for (const scope of ["all", "done", "cancelled", "archived"] as const) {
      const result = await executeWorkbenchTool(root, "wb_list", { scope });
      expect(result).toMatchObject({ items: [{ id }] });
      const listed = await request(root, `/api/requirements?scope=${scope}`, undefined, api);
      expect(listed?.status).toBe(200);
      expect(await listed!.json()).toMatchObject({ items: [{ id }] });
    }
    expect(await executeWorkbenchTool(root, "wb_list", { scope: "active" })).toMatchObject({ items: [] });
    await expect(executeWorkbenchTool(root, "wb_list", { scope: "garbage" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(() => listRequirements(root, { scope: "garbage" as RequirementScope })).toThrow();
    await expect(request(root, "/api/requirements?scope=garbage", undefined, api))
      .rejects.toMatchObject({ code: "invalid_input" });
    const fresh = await createRequirement(root, { goal: "Next id stays monotonic" });
    expect(fresh.state.id).toBe("REQ-002");
  });
});
