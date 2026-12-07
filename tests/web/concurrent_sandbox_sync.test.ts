import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RequirementDetail, SandboxDriftInfo } from "../../src/core/types.ts";
import { api } from "../../src/web/api.ts";
import { dispatchSyncBaseWithAgent, syncSandboxBaseAction } from "../../src/web/queries/requirement_execution.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { sandboxSyncKey, useUiStore } from "../../src/web/stores/uiStore.ts";

const ROOT = path.resolve(import.meta.dir, "../..");

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDrift(reqId: string, overrides: Partial<SandboxDriftInfo> = {}): SandboxDriftInfo {
  return {
    requirementId: reqId,
    branch: `feat/${reqId.toLowerCase()}`,
    baseBranch: "main",
    baseHead: "1111111111111111111111111111111111111111",
    mainHead: "2222222222222222222222222222222222222222",
    behindCount: 2,
    aheadCount: 1,
    mainDirty: false,
    driftStatus: "clean_behind",
    overlapFiles: [],
    conflictFiles: [],
    canAutoSync: true,
    ...overrides,
  };
}

function makeDetail(reqId: string, stage: RequirementDetail["state"]["stage"] = "coding"): RequirementDetail {
  return {
    state: {
      id: reqId,
      title: `Req ${reqId}`,
      stage,
      revision: 1,
      designHash: "a".repeat(64),
      specHash: "b".repeat(64),
      criteria: [],
      timeline: [],
      verifications: [],
      createdAt: 1,
      updatedAt: 1,
    },
    specMarkdown: "# Spec",
    designMarkdown: "# Design",
    handoffMarkdown: "",
    designHistoryVersions: [],
    validity: {
      stageReady: true,
      banner: { tone: "info", headline: "ok", actions: [] },
      coverage: { passed: 0, total: 0, requiredPassed: 0, requiredTotal: 0, items: [] },
      approval: { valid: true, reasons: [] },
      acceptance: { valid: false, reasons: [] },
      manualCheckPending: false,
    },
  } as unknown as RequirementDetail;
}

describe("concurrent sandbox trunk sync on web client", () => {
  const originalSyncSandboxBase = api.syncSandboxBase;
  const originalSyncResolveSandbox = api.syncResolveSandbox;

  beforeEach(() => {
    useUiStore.setState({
      busy: false,
      activeProjectId: "proj-1",
      selectedId: null,
      modal: null,
      syncingSandboxes: {},
    });
    useStreamStore.setState({ activeRuns: {} });
  });

  afterEach(() => {
    api.syncSandboxBase = originalSyncSandboxBase;
    api.syncResolveSandbox = originalSyncResolveSandbox;
    useUiStore.setState({
      busy: false,
      activeProjectId: null,
      selectedId: null,
      modal: null,
      syncingSandboxes: {},
    });
    useStreamStore.setState({ activeRuns: {} });
  });

  test("allows clicking trunk sync on multiple requirements concurrently while deduplicating same-requirement clicks", async () => {
    const req1 = deferred<Awaited<ReturnType<typeof api.syncSandboxBase>>>();
    const req2 = deferred<Awaited<ReturnType<typeof api.syncSandboxBase>>>();
    const calls: Array<{ id: string; projectId?: string | null }> = [];

    api.syncSandboxBase = ((id, _input, projectId) => {
      calls.push({ id, projectId });
      return id === "REQ-001" ? req1.promise : req2.promise;
    }) as typeof api.syncSandboxBase;

    const p1 = syncSandboxBaseAction("REQ-001");
    const p1Dup = syncSandboxBaseAction("REQ-001");
    const p2 = syncSandboxBaseAction("REQ-002");

    // Both REQ-001 and REQ-002 start in parallel; duplicate REQ-001 click is ignored; global busy stays false.
    expect(await p1Dup).toBe(false);
    expect(calls).toEqual([
      { id: "REQ-001", projectId: "proj-1" },
      { id: "REQ-002", projectId: "proj-1" },
    ]);
    expect(useUiStore.getState().busy).toBe(false);
    expect(useUiStore.getState().syncingSandboxes).toEqual({
      [sandboxSyncKey("proj-1", "REQ-001")]: true,
      [sandboxSyncKey("proj-1", "REQ-002")]: true,
    });

    // Finishing REQ-002 first only clears REQ-002 while REQ-001 remains syncing.
    req2.resolve({
      synced: true,
      upToDate: false,
      conflictFiles: [],
      drift: makeDrift("REQ-002", { behindCount: 0, driftStatus: "up_to_date", canAutoSync: false }),
      detail: makeDetail("REQ-002"),
    });
    expect(await p2).toBe(true);
    expect(useUiStore.getState().syncingSandboxes).toEqual({
      [sandboxSyncKey("proj-1", "REQ-001")]: true,
    });

    // Finishing REQ-001 clears the remaining entry.
    req1.resolve({
      synced: true,
      upToDate: false,
      conflictFiles: [],
      drift: makeDrift("REQ-001", { behindCount: 0, driftStatus: "up_to_date", canAutoSync: false }),
      detail: makeDetail("REQ-001"),
    });
    expect(await p1).toBe(true);
    expect(useUiStore.getState().syncingSandboxes).toEqual({});
  });

  test("supports concurrent cross-project sync without switching activeProjectId and concurrent agent conflict sync", async () => {
    const syncA = deferred<Awaited<ReturnType<typeof api.syncSandboxBase>>>();
    const syncB = deferred<Awaited<ReturnType<typeof api.syncSandboxBase>>>();
    const agentSync = deferred<Awaited<ReturnType<typeof api.syncResolveSandbox>>>();
    const syncCalls: Array<{ id: string; projectId?: string | null }> = [];
    const resolveCalls: Array<{ id: string; projectId?: string | null }> = [];

    api.syncSandboxBase = ((id, _input, projectId) => {
      syncCalls.push({ id, projectId });
      return projectId === "proj-a" ? syncA.promise : syncB.promise;
    }) as typeof api.syncSandboxBase;

    api.syncResolveSandbox = ((id, _input, projectId) => {
      resolveCalls.push({ id, projectId });
      return agentSync.promise;
    }) as typeof api.syncResolveSandbox;

    const pA = syncSandboxBaseAction("REQ-001", { projectId: "proj-a" });
    const pB = syncSandboxBaseAction("REQ-001", { projectId: "proj-b" });
    const pAgent = dispatchSyncBaseWithAgent(
      makeDetail("REQ-003"),
      makeDrift("REQ-003", { driftStatus: "true_conflict", conflictFiles: ["src/a.ts"], canAutoSync: false }),
      { projectId: "proj-1" },
    );

    expect(syncCalls).toEqual([
      { id: "REQ-001", projectId: "proj-a" },
      { id: "REQ-001", projectId: "proj-b" },
    ]);
    expect(resolveCalls).toEqual([{ id: "REQ-003", projectId: "proj-1" }]);
    expect(useUiStore.getState().activeProjectId).toBe("proj-1");
    expect(useUiStore.getState().syncingSandboxes).toEqual({
      [sandboxSyncKey("proj-a", "REQ-001")]: true,
      [sandboxSyncKey("proj-b", "REQ-001")]: true,
      [sandboxSyncKey("proj-1", "REQ-003")]: true,
    });

    syncA.resolve({
      synced: true,
      upToDate: true,
      conflictFiles: [],
      drift: makeDrift("REQ-001", { behindCount: 0, driftStatus: "up_to_date", canAutoSync: false }),
      detail: makeDetail("REQ-001"),
    });
    syncB.resolve({
      synced: true,
      upToDate: true,
      conflictFiles: [],
      drift: makeDrift("REQ-001", { behindCount: 0, driftStatus: "up_to_date", canAutoSync: false }),
      detail: makeDetail("REQ-001"),
    });
    agentSync.resolve({
      detail: makeDetail("REQ-003"),
      run: {
        id: "RUN-1",
        action: "fix",
        status: "running",
        harness: "codex",
        model: "gpt-5",
        startedAt: Date.now(),
      },
      target: { harness: "codex", model: "gpt-5" },
    } as unknown as Awaited<ReturnType<typeof api.syncResolveSandbox>>);

    await Promise.all([pA, pB, pAgent]);
    expect(useUiStore.getState().syncingSandboxes).toEqual({});
  });

  test("UI sync buttons use per-requirement syncingSandboxes state instead of global busy", () => {
    const home = read("src/web/components/HomeView.tsx");
    const homeBtnStart = home.indexOf("req-sync-sandbox-btn-");
    const homeBtn = home.slice(home.lastIndexOf("<AsyncButton", homeBtnStart), home.indexOf("</AsyncButton>", homeBtnStart));
    expect(homeBtn).toContain("disabled={isSyncing || Boolean(activeReqRun)}");
    expect(homeBtn).toContain("loading={isSyncing}");
    expect(homeBtn).toContain("projectId: targetProjectId");
    expect(homeBtn).not.toContain("disabled={busy}");

    const wsSandbox = read("src/web/components/WorkspaceSandbox.tsx");
    expect(wsSandbox).toContain("const syncDisabled = running || isSyncing;");
    expect(wsSandbox).toContain('data-testid="sync-sandbox-base-btn"');
    expect(wsSandbox).toContain("disabled={syncDisabled}");

    const deliver = read("src/web/components/modals/DeliverModal.tsx");
    const deliverSyncIdx = deliver.indexOf('data-testid="deliver-sync-base-btn"');
    const deliverSyncBtn = deliver.slice(deliver.lastIndexOf("<AsyncButton", deliverSyncIdx), deliver.indexOf("</AsyncButton>", deliverSyncIdx));
    expect(deliverSyncBtn).toContain("disabled={isSyncing || runLocked}");
    expect(deliverSyncBtn).toContain("loading={isSyncing}");
    expect(deliverSyncBtn).not.toContain("disabled={busy}");
  });
});
