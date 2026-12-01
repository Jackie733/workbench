import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { AgentRunRecord, RequirementDetail } from "../../src/core/types.ts";
import { approveAndImplement, handleBannerAction } from "../../src/web/queries.ts";
import { queryClient } from "../../src/web/queries/client.ts";
import { queryRefreshQueue } from "../../src/web/queries/updates.ts";
import { useDraftStore } from "../../src/web/stores/draftStore.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";
import { makeUiFixture, nextDetail } from "../helpers/ui_updates.ts";

let fixture: Awaited<ReturnType<typeof makeUiFixture>>;
const originalFetch = globalThis.fetch;

function makeRun(id: string): AgentRunRecord {
  return {
    id,
    action: "implement",
    harness: "codex",
    model: "gpt-5-mini",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    logPath: "",
  };
}

function planningDetail(): RequirementDetail {
  return nextDetail(fixture.detail, {
    stage: "planning",
    designHash: "design-hash",
    designVersion: 1,
  });
}

function codingDetail(): RequirementDetail {
  return nextDetail(fixture.detail, {
    stage: "coding",
    designHash: "design-hash",
    designVersion: 1,
  });
}

beforeAll(async () => {
  fixture = await makeUiFixture();
});

afterAll(() => fixture.cleanup());

beforeEach(() => {
  queryClient.clear();
  queryRefreshQueue.clear();
  useStreamStore.setState({ activeRuns: {}, locallyStartedRuns: {}, finishedRuns: {} });
  useUiStore.setState({ busy: false, activeProjectId: "proj", selectedId: "REQ-001" });
  useDraftStore.setState({ runnerOverrides: {} });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  queryRefreshQueue.clear();
  queryClient.clear();
});

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("批准并开始实施（客户端编排）", () => {
  test("主操作在批准请求中携带 autoImplement，并直接登记服务端已启动的运行", async () => {
    const run = makeRun("RUN-auto-1");
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), "http://workbench.local");
      calls.push({
        path: url.pathname,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return jsonResponse({ detail: codingDetail(), run, target: { harness: "codex", model: "gpt-5-mini" } });
    }) as typeof fetch;

    await handleBannerAction(planningDetail(), "approve_and_implement");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/requirements/REQ-001/approve");
    expect(calls[0]!.body.autoImplement).toBe(true);
    expect(useStreamStore.getState().activeRuns[run.id]).toMatchObject({
      requirementId: "REQ-001",
      action: "implement",
    });
  });

  test("主操作会把用户选择的实施模型与思考强度放进批准请求", async () => {
    useDraftStore.setState({
      runnerOverrides: { implement: { key: "codex::gpt-5.2-codex", effort: "high" } },
    });
    const run = makeRun("RUN-selected-1");
    run.model = "gpt-5.2-codex";
    run.reasoningEffort = "high";
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), "http://workbench.local");
      calls.push({
        path: url.pathname,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return jsonResponse({
        detail: codingDetail(),
        run,
        target: { harness: "codex", model: "gpt-5.2-codex", reasoningEffort: "high" },
      });
    }) as typeof fetch;

    await handleBannerAction(planningDetail(), "approve_and_implement");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      autoImplement: true,
      harness: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
    expect(useStreamStore.getState().activeRuns[run.id]).toMatchObject({
      requirementId: "REQ-001",
      harness: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
  });

  test("内联决策卡复用的批准编排同样携带选择的模型与思考强度", async () => {
    useDraftStore.setState({
      runnerOverrides: { implement: { key: "codex::gpt-5.2-codex", effort: "high" } },
    });
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), "http://workbench.local");
      calls.push({
        path: url.pathname,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return jsonResponse({
        detail: codingDetail(),
        run: makeRun("RUN-inline-1"),
        target: { harness: "codex", model: "gpt-5.2-codex", reasoningEffort: "high" },
      });
    }) as typeof fetch;

    const ok = await approveAndImplement("REQ-001", {
      expectedRevision: 3,
      decisionSelections: [{ id: "D-1", selectedOptionId: "opt-1" }],
    }, { projectId: "proj" });

    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/requirements/REQ-001/approve");
    expect(calls[0]!.body).toMatchObject({
      autoImplement: true,
      expectedRevision: 3,
      decisionSelections: [{ id: "D-1", selectedOptionId: "opt-1" }],
      harness: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
  });

  test("旧服务端未返回运行时退回浏览器补发实施调度", async () => {
    const fallbackRun = makeRun("RUN-fallback-1");
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input), "http://workbench.local");
      calls.push({
        path: url.pathname,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      if (url.pathname.endsWith("/run")) {
        return jsonResponse({ run: fallbackRun, detail: codingDetail(), target: { harness: "codex", model: "gpt-5-mini" } });
      }
      return jsonResponse({ detail: codingDetail() });
    }) as typeof fetch;

    await handleBannerAction(planningDetail(), "approve_and_implement");

    expect(calls.map((call) => call.path)).toEqual([
      "/api/requirements/REQ-001/approve",
      "/api/requirements/REQ-001/run",
    ]);
    expect(calls[1]!.body.action).toBe("implement");
    expect(useStreamStore.getState().activeRuns[fallbackRun.id]).toBeTruthy();
  });
});
