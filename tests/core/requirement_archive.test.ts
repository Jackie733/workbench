import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelRequirement, createRequirement, getRequirement, getRequirementArchivePreview, initProject,
  listRequirements, reopenRequirement, setRequirementArchived, startAgentRun, finishAgentRun,
  propose,
  listRequirementAgentRuns,
} from "../../src/core/engine.ts";
import { atomicWriteJson } from "../../src/core/fs.ts";
import { WorkbenchError } from "../../src/core/errors.ts";
import { pendingDeliverySettlement } from "../../src/core/completion.ts";
import { inspectRequirementSandboxRegistration, listProjectSandboxes, sandboxKey, sandboxRegistryPath, writeSandboxes } from "../../src/core/sandbox.ts";
import { listRequirementIds, mutateRequirement, readProject } from "../../src/core/store.ts";
import { MAX_TIMELINE, type AgentRunRecord, type RequirementScope } from "../../src/core/types.ts";
import { isRecord, validateRequirementState } from "../../src/core/validate.ts";
import { executeWorkbenchTool } from "../../src/mcp/tools.ts";
import { appendThreadMessage, createProjectThread, extractThreadActions } from "../../src/core/threads.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";

const dirs: string[] = [];
const previousHubDir = process.env.WORKBENCH_HUB_DIR;
afterEach(() => {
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

  test("generic UUID receipts and exhausted revisions obey management ledger contracts", async () => {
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

  test("single and batch thread actions preserve creation and expose pause dispatch code", async () => {
    const { root } = await fixture("planning");
    class PausedExecutor extends HubExecutor {
      override async startRun(): Promise<never> { throw new WorkbenchError("node_paused", "Node paused"); }
    }
    const api = handler(new PausedExecutor({ initialHarnesses: [] }));
    for (const batch of [false, true]) {
      const thread = await createProjectThread(root, { title: "Create requirement without dispatch" });
      const proposal = extractThreadActions("```workbench-actions\n" + JSON.stringify([
        { kind: "create_requirement", payload: { title: "Created but paused", kind: "feature", spec: "Keep the accepted creation" } },
      ]) + "\n```");
      const { message } = await appendThreadMessage(root, thread.id, { actor: "agent", message: proposal.cleanMarkdown, actions: proposal.actions });
      const actionId = message.actions![0]!.id;
      const path = `/api/project/threads/${thread.id}/actions/${batch ? "apply-batch" : `${actionId}/apply`}?project=default`;
      const response = await request(root, path, batch
        ? { messageId: message.id, items: [{ actionId, startDesign: true }] }
        : { messageId: message.id, startDesign: true }, api);
      expect(response?.status).toBe(200);
      const result: unknown = await response!.json();
      if (batch) expect(result).toMatchObject({ results: [{ ok: true, designStartErrorCode: "node_paused" }] });
      else expect(result).toMatchObject({ designStartErrorCode: "node_paused" });
    }
    expect(listRequirements(root, { scope: "all" }).filter((item) => item.title === "Created but paused")).toHaveLength(2);
  });

  test("archive HTTP handler checks this node's executor, even without a persisted run", async () => {
    const { root, id, state } = await fixture();
    class ActiveExecutor extends HubExecutor {
      override getActiveRuns(target?: string) {
        return !target || target === root ? [{ ...run("in-memory"), requirementId: id }] : [];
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

  test("approval survives a pause at dispatch and reports explicit not-started status", async () => {
    const { root, id, state } = await fixture("planning");
    const proposed = await propose(root, id, { expectedRevision: state.revision, designMarkdown: "# Design\nImplement the requirement",
      criteria: [{ description: "Human checks expected behavior", kind: "manual", steps: "Verify the result", required: true }] });
    class PausedExecutor extends HubExecutor {
      override async startRun(): Promise<never> {
        throw new WorkbenchError("node_paused", "Node paused");
      }
    }
    const response = await request(root, `/api/requirements/${id}/approve?project=default`, {
      expectedRevision: proposed.state.revision, autoImplement: true, createSandbox: false,
    }, handler(new PausedExecutor({ initialHarnesses: [] })));
    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject({ detail: { state: { stage: "coding" } }, dispatchError: { code: "node_paused" } });
    expect(getRequirement(root, id).state.approval).not.toBeNull();
    expect(getRequirement(root, id).state.agentRuns ?? []).toEqual([]);
  });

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
