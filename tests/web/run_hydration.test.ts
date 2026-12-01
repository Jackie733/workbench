import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AgentRunRecord, RunTraceEvent } from "../../src/core/types.ts";
import { api, type RunTraceResponse } from "../../src/web/api.ts";
import { hydrateRunLog, hydrateRunTrace, hydrateThreadRunTrace } from "../../src/web/queries/runs.ts";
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
