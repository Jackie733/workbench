import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AgentRunRecord, PendingApprovalItem, RunTraceEvent } from "../../src/core/types.ts";
import { ApiClientError, api, type RunTraceResponse } from "../../src/web/api.ts";
import { hydratePendingApprovals, hydrateRunLog, hydrateRunTrace, hydrateThreadRunTrace, resolveRunApprovalAction } from "../../src/web/queries/runs.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const initialStream = useStreamStore.getState();
const initialUi = useUiStore.getState();
const record: AgentRunRecord = {
  id: "RUN-1", action: "implement", harness: "omp", model: "test", status: "running",
  startedAt: 1, endedAt: null, exitCode: null, durationMs: 0, logPath: "",
};
const spies: Array<{ mockRestore(): void }> = [];

function event(seq: number): RunTraceEvent {
  return { type: "assistant.message", seq, ts: seq, turnIndex: 1, text: `message ${seq}` };
}

function page(events: RunTraceEvent[], hasMore = false): RunTraceResponse {
  return {
    runId: record.id, live: true, record, hasTrace: true, events,
    nextSeq: events.at(-1)?.seq ?? 0, totalEvents: events.length, hasMore,
  };
}

beforeEach(() => {
  useStreamStore.setState(initialStream, true);
  useUiStore.setState({ ...initialUi, selectedId: "REQ-001" }, true);
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  useStreamStore.setState(initialStream, true);
  useUiStore.setState(initialUi, true);
});

describe("run hydration after skipped background output", () => {
  test("recovers the missing trace range even after a newer live event advanced lastSeq", async () => {
    const stream = useStreamStore.getState();
    stream.applyTraceSnapshot(record.id, page([event(1)]));
    stream.markRunDataStale(record.id);
    stream.pushTraceEvent(record.id, event(3));
    const fetchTrace = spyOn(api, "getAgentRunTrace").mockImplementation(async (_req, _run, afterSeq) => {
      return page([event(1), event(2), event(3)].filter((ev) => ev.seq > (afterSeq ?? 0)));
    });
    spies.push(fetchTrace);

    await hydrateRunTrace("REQ-001", record.id, true);

    expect(useStreamStore.getState().runTraces[record.id]?.events.map((ev) => ev.seq)).toEqual([1, 2, 3]);
    expect(useStreamStore.getState().runTraces[record.id]?.hydrated).toBe(true);
  });

  test("preserves live trace events arriving while a full snapshot is in flight", async () => {
    const response = Promise.withResolvers<RunTraceResponse>();
    spies.push(spyOn(api, "getAgentRunTrace").mockReturnValue(response.promise));
    const pending = hydrateRunTrace("REQ-001", record.id);
    useStreamStore.getState().pushTraceEvent(record.id, event(3));
    response.resolve(page([event(1), event(2)]));
    await pending;

    expect(useStreamStore.getState().runTraces[record.id]?.events.map((ev) => ev.seq)).toEqual([1, 2, 3]);
  });

  test("does not let an older trace snapshot clear a newer background invalidation", async () => {
    const response = Promise.withResolvers<RunTraceResponse>();
    const fetchTrace = spyOn(api, "getAgentRunTrace").mockReturnValueOnce(response.promise)
      .mockResolvedValue(page([event(1), event(2), event(3)]));
    spies.push(fetchTrace);
    useStreamStore.getState().pushTraceEvent(record.id, event(1));
    const pending = hydrateRunTrace("REQ-001", record.id);
    useUiStore.setState({ selectedId: "REQ-002" });
    useStreamStore.getState().markRunDataStale(record.id);
    useStreamStore.getState().markRunDataStale(record.id);
    response.resolve(page([event(1)]));
    await pending;
    expect(useStreamStore.getState().runTraces[record.id]?.hydrated).toBe(false);

    useUiStore.setState({ selectedId: "REQ-001" });
    await hydrateRunTrace("REQ-001", record.id, true);
    expect(useStreamStore.getState().runTraces[record.id]?.events.map((ev) => ev.seq)).toEqual([1, 2, 3]);
    expect(useStreamStore.getState().runTraces[record.id]?.hydrated).toBe(true);
  });

  test("retries a stale in-flight trace when its requirement is visible again", async () => {
    const response = Promise.withResolvers<RunTraceResponse>();
    spies.push(spyOn(api, "getAgentRunTrace").mockReturnValueOnce(response.promise)
      .mockResolvedValue(page([event(1), event(2)])));
    const pending = hydrateRunTrace("REQ-001", record.id);
    useStreamStore.getState().markRunDataStale(record.id);
    response.resolve(page([event(1)]));
    await pending;
    expect(useStreamStore.getState().runTraces[record.id]?.events.map((ev) => ev.seq)).toEqual([1, 2]);
    expect(useStreamStore.getState().runTraces[record.id]?.hydrated).toBe(true);
  });

  test("hydrates every trace page before declaring the trace complete", async () => {
    spies.push(spyOn(api, "getThreadRunTrace").mockImplementation(async (_thread, _run, afterSeq = 0) => {
      return { ...page([event(afterSeq + 1)], afterSeq < 8), totalEvents: 9 };
    }));
    await hydrateThreadRunTrace("THR-001", record.id);
    expect(useStreamStore.getState().runTraces[record.id]?.events.map((ev) => ev.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(useStreamStore.getState().runTraces[record.id]?.hydrated).toBe(true);
  });

  test("does not let an older log snapshot clear background invalidation", async () => {
    const response = Promise.withResolvers<{ record: AgentRunRecord; log: string }>();
    spies.push(spyOn(api, "getAgentRunLog").mockReturnValueOnce(response.promise)
      .mockResolvedValue({ record, log: "prefix-hidden-output" }));
    const pending = hydrateRunLog("REQ-001", record.id);
    useUiStore.setState({ selectedId: "REQ-002" });
    useStreamStore.getState().markRunDataStale(record.id);
    useStreamStore.getState().markRunDataStale(record.id);
    response.resolve({ record, log: "prefix" });
    await pending;
    expect(useStreamStore.getState().logHydrated[record.id]).toBe(false);

    useUiStore.setState({ selectedId: "REQ-001" });
    await hydrateRunLog("REQ-001", record.id);
    expect(useStreamStore.getState().liveRunLogs[record.id]).toBe("prefix-hidden-output");
    expect(useStreamStore.getState().logHydrated[record.id]).toBe(true);
  });

  test("recovers a non-prefix live tail arriving during log hydration", async () => {
    const response = Promise.withResolvers<{ record: AgentRunRecord; log: string }>();
    spies.push(spyOn(api, "getAgentRunLog").mockReturnValueOnce(response.promise)
      .mockResolvedValue({ record, log: "abcdef" }));
    const pending = hydrateRunLog("REQ-001", record.id);
    useStreamStore.getState().appendRunLog(record.id, "def");
    response.resolve({ record, log: "abc" });
    await pending;
    expect(useStreamStore.getState().liveRunLogs[record.id]).toBe("abcdef");
    expect(useStreamStore.getState().logHydrated[record.id]).toBe(true);
  });

  test("retains a contiguous live log extension of the snapshot", async () => {
    const response = Promise.withResolvers<{ record: AgentRunRecord; log: string }>();
    spies.push(spyOn(api, "getAgentRunLog").mockReturnValue(response.promise));
    useStreamStore.getState().setRunLogFull(record.id, "abc", false);
    const pending = hydrateRunLog("REQ-001", record.id);
    useStreamStore.getState().appendRunLog(record.id, "def");
    response.resolve({ record, log: "abc" });
    await pending;
    expect(useStreamStore.getState().liveRunLogs[record.id]).toBe("abcdef");
    expect(useStreamStore.getState().logHydrated[record.id]).toBe(true);
  });
});

describe("pending approvals snapshot rollback guards", () => {
  const makeApproval = (id: string, runId = record.id, requestedAt = 1000): PendingApprovalItem => ({
    approvalId: id,
    runId,
    root: "/tmp/proj",
    projectId: "proj-1",
    requirementId: "REQ-001",
    action: "implement",
    harness: "codex",
    kind: "command",
    riskLevel: "high",
    toolName: "exec",
    title: "rm -rf /tmp/x",
    summary: "rm -rf /tmp/x",
    ruleKey: "cmd:rm_rf",
    command: "rm -rf /tmp/x",
    reason: "命中高危命令",
    requestedAt,
  });

  test("older approval snapshot cannot overwrite newer real-time request or resurrect resolved approval", async () => {
    const stream = useStreamStore.getState();
    stream.setRunStarted({ ...record, requirementId: "REQ-001" });
    const a1 = makeApproval("APR-1", record.id, 100);
    const a2 = makeApproval("APR-2", record.id, 200);

    stream.upsertPendingApproval(a1, 1000);
    stream.resolvePendingApproval(record.id, a1.approvalId);
    stream.upsertPendingApproval(a2, 2000);

    // 较早时刻发出的旧快照（包含已解决的 APR-1，不含更新到达的 APR-2）
    stream.syncPendingApprovals([a1], 1500);
    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]?.map((i) => i.approvalId)).toEqual(["APR-2"]);
    expect(useStreamStore.getState().activeRuns[record.id]?.waitingApprovalCount).toBe(1);

    // 比已应用快照更早的迟到快照必须被完全忽略
    stream.syncPendingApprovals([], 1200);
    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]?.map((i) => i.approvalId)).toEqual(["APR-2"]);
  });

  test("markRunFinished clears pending approvals and prevents stale hydratePendingApprovals from resurrecting them", async () => {
    const stream = useStreamStore.getState();
    stream.setRunStarted({ ...record, requirementId: "REQ-001" });
    const a1 = makeApproval("APR-FINISH-1", record.id, 100);
    stream.upsertPendingApproval(a1, 1000);

    const pendingSnap = Promise.withResolvers<{ approvals: PendingApprovalItem[] }>();
    spies.push(spyOn(api, "listPendingApprovals").mockReturnValueOnce(pendingSnap.promise));

    const hydratePromise = hydratePendingApprovals();
    useStreamStore.getState().markRunFinished(record.id);
    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]).toBeUndefined();

    pendingSnap.resolve({ approvals: [a1] });
    await hydratePromise;

    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]).toBeUndefined();
    expect(useStreamStore.getState().resolvedApprovals[a1.approvalId]).toBe(true);
  });

  test("resolveRunApprovalAction removes stale card and rehydrates on 409 revision_conflict", async () => {
    const stream = useStreamStore.getState();
    const a1 = makeApproval("APR-CONFLICT-1", record.id, 100);
    stream.upsertPendingApproval(a1, 1000);

    spies.push(
      spyOn(api, "resolveRunApproval").mockRejectedValueOnce(
        new ApiClientError("revision_conflict", "该审批请求已处理", {
          reason: "already_resolved",
          messageKey: "approval.errAlreadyResolved",
        }),
      ),
    );
    const listSpy = spyOn(api, "listPendingApprovals").mockResolvedValueOnce({ approvals: [] });
    spies.push(listSpy);

    const res = await resolveRunApprovalAction(a1, "allow_once");
    expect(res).toEqual({ ok: false, conflict: true });
    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]).toBeUndefined();
    expect(useStreamStore.getState().resolvedApprovals[a1.approvalId]).toBe(true);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  test("F-4 回归：allow_for_run 严格按服务端 resolvedApprovalIds 消卡，不误删含额外风险键的同 ruleKey 兄弟卡片", async () => {
    const stream = useStreamStore.getState();
    stream.setRunStarted({ ...record, requirementId: "REQ-001" });
    const primary = makeApproval("APR-PRIMARY", record.id, 100);
    const sameRiskSibling = makeApproval("APR-SAME-RISK", record.id, 150);
    const extraRiskSibling: PendingApprovalItem = {
      ...makeApproval("APR-EXTRA-RISK", record.id, 200),
      command: "rm -rf /tmp/c && cat /etc/hosts",
      summary: "rm -rf /tmp/c && cat /etc/hosts",
      ruleKey: "cmd:rm_rf",
    };
    stream.upsertPendingApproval(primary, 1000);
    stream.upsertPendingApproval(sameRiskSibling, 1100);
    stream.upsertPendingApproval(extraRiskSibling, 1200);

    spies.push(
      spyOn(api, "resolveRunApproval").mockResolvedValueOnce({
        ok: true,
        approvalId: primary.approvalId,
        runId: record.id,
        resolution: "approved_for_run",
        waitingApprovalCount: 1,
        resolvedAt: 1300,
        resolvedApprovalIds: [primary.approvalId, sameRiskSibling.approvalId],
      }),
    );

    const res = await resolveRunApprovalAction(primary, "allow_for_run");
    expect(res).toEqual({ ok: true });
    expect(useStreamStore.getState().pendingApprovalsByRun[record.id]?.map((i) => i.approvalId)).toEqual([
      extraRiskSibling.approvalId,
    ]);
    expect(useStreamStore.getState().activeRuns[record.id]?.waitingApprovalCount).toBe(1);
    expect(useStreamStore.getState().resolvedApprovals[primary.approvalId]).toBe(true);
    expect(useStreamStore.getState().resolvedApprovals[sameRiskSibling.approvalId]).toBe(true);
    expect(useStreamStore.getState().resolvedApprovals[extraRiskSibling.approvalId]).toBeUndefined();
  });
});
