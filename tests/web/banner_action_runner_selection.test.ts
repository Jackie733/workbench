import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ActionId } from "../../src/core/types/validity.ts";
import type { AgentRunRecord, RequirementDetail } from "../../src/core/types.ts";
import { defaultActionForRequirement } from "../../src/web/state.ts";
import { handleBannerAction, submitFeedback } from "../../src/web/queries.ts";
import { queryClient } from "../../src/web/queries/client.ts";
import { queryRefreshQueue } from "../../src/web/queries/updates.ts";
import { useDraftStore } from "../../src/web/stores/draftStore.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";
import { makeUiFixture, nextDetail } from "../helpers/ui_updates.ts";

let fixture: Awaited<ReturnType<typeof makeUiFixture>>;
const originalFetch = globalThis.fetch;

type Stage = RequirementDetail["state"]["stage"];
type Call = { path: string; body: Record<string, unknown> };

function makeRun(id: string, action: AgentRunRecord["action"] = "implement"): AgentRunRecord {
  return {
    id,
    action,
    harness: "qodercn",
    model: "DeepSeek-Flash",
    reasoningEffort: "high",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    logPath: "",
  };
}

function withPrimaryBanner(detail: RequirementDetail, primary: ActionId, stage: Stage): RequirementDetail {
  const next = nextDetail(detail, { stage });
  return {
    ...next,
    validity: {
      ...next.validity,
      acceptanceGate: { ...next.validity.acceptanceGate, ok: false },
      banner: {
        ...next.validity.banner,
        primaryAction: { id: primary, label: primary },
        secondaryActions: [],
      },
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetch(detail: RequirementDetail, run: AgentRunRecord): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof Request ? input.url : String(input),
      "http://workbench.local",
    );
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path: url.pathname, body });
    if (url.pathname.endsWith("/run")) {
      return jsonResponse({
        run,
        detail,
        target: { harness: "qodercn", model: "DeepSeek-Flash", reasoningEffort: "high" },
      });
    }
    return jsonResponse({ detail });
  }) as typeof fetch;
  return calls;
}

beforeAll(async () => {
  fixture = await makeUiFixture();
});

afterAll(() => fixture.cleanup());

beforeEach(() => {
  queryClient.clear();
  queryRefreshQueue.clear();
  useStreamStore.setState({ activeRuns: {}, locallyStartedRuns: {}, finishedRuns: {} });
  useUiStore.setState({ busy: false, activeProjectId: "proj", selectedId: "REQ-001", modal: null });
  useDraftStore.setState({ runnerOverrides: {}, selectedRunnerKey: "", selectedEffort: "" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  queryRefreshQueue.clear();
  queryClient.clear();
});

describe("操作卡片模型选择透传", () => {
  test("Bug 草稿卡片绑定 implement，点击「开始修复」按卡片所选模型与思考强度执行", async () => {
    const detail = withPrimaryBanner(fixture.detail, "authorize_fast_track", "planning");
    const cardAction = defaultActionForRequirement(detail);
    expect(cardAction).toBe("implement");

    // 模拟用户在顶部卡片切换模型与思考强度：RunnerSelect 按 defaultActionForRequirement 写入对应动作。
    useDraftStore.getState().setSelectedRunnerKey("qodercn::DeepSeek-Flash", cardAction);
    useDraftStore.getState().setSelectedEffort("high", cardAction);
    expect(useDraftStore.getState().runnerOverrides.implement).toEqual({
      key: "qodercn::DeepSeek-Flash",
      effort: "high",
    });

    const run = makeRun("RUN-bug-draft");
    const calls = installFetch(detail, run);

    await handleBannerAction(detail, "authorize_fast_track");

    const runCall = calls.find((call) => call.path.endsWith("/run"));
    expect(runCall?.body).toMatchObject({
      action: "implement",
      harness: "qodercn",
      model: "DeepSeek-Flash",
      reasoningEffort: "high",
    });
    expect(useStreamStore.getState().activeRuns[run.id]).toMatchObject({
      requirementId: "REQ-001",
      harness: "qodercn",
      model: "DeepSeek-Flash",
      reasoningEffort: "high",
    });
  });

  test("planning 阶段从菜单选择快速通道时继承卡片 design 动作上的模型选择", async () => {
    const detail = withPrimaryBanner(fixture.detail, "dispatch_design", "planning");
    const cardAction = defaultActionForRequirement(detail);
    expect(cardAction).toBe("design");

    useDraftStore.getState().setSelectedRunnerKey("qodercn::DeepSeek-Flash", cardAction);
    useDraftStore.getState().setSelectedEffort("high", cardAction);

    const run = makeRun("RUN-fast-track");
    const calls = installFetch(detail, run);

    await handleBannerAction(detail, "fast_track");

    expect(calls.map((call) => call.path)).toEqual([
      "/api/requirements/REQ-001/fast-track",
      "/api/requirements/REQ-001/run",
    ]);
    expect(calls[1]!.body).toMatchObject({
      action: "implement",
      harness: "qodercn",
      model: "DeepSeek-Flash",
      reasoningEffort: "high",
    });
  });

  test("Bug 暂停态点击「补充信息继续修」按卡片 implement 动作的模型选择执行 fix", async () => {
    const detail = withPrimaryBanner(fixture.detail, "request_changes", "coding");
    const cardAction = defaultActionForRequirement(detail);
    expect(cardAction).toBe("implement");

    useDraftStore.getState().setSelectedRunnerKey("qodercn::DeepSeek-Flash", cardAction);
    useDraftStore.getState().setSelectedEffort("high", cardAction);

    const run = makeRun("RUN-bug-pause", "fix");
    const calls = installFetch(detail, run);

    await submitFeedback(detail, "补充边界校验信息后继续修复", true);

    expect(calls.map((call) => call.path)).toEqual([
      "/api/requirements/REQ-001/request-changes",
      "/api/requirements/REQ-001/run",
    ]);
    expect(calls[1]!.body).toMatchObject({
      action: "fix",
      harness: "qodercn",
      model: "DeepSeek-Flash",
      reasoningEffort: "high",
      message: "补充边界校验信息后继续修复",
    });
  });
});
