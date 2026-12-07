import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ProjectThread } from "../../src/core/types.ts";
import { setApiProjectScope } from "../../src/web/api.ts";
import { queryClient } from "../../src/web/queries/client.ts";
import { queryRefreshQueue } from "../../src/web/queries/updates.ts";
import { sendProjectThreadMessage } from "../../src/web/queries/threads.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const PROJECT_KEY = "甲";
const originalFetch = globalThis.fetch;

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function thread(id: string, messages: ProjectThread["messages"] = [], revision = 1): ProjectThread {
  return {
    schemaVersion: 6,
    id,
    title: "",
    revision,
    createdAt: 1,
    updatedAt: revision,
    relatedReqIds: [],
    messages,
    agentRuns: [],
  };
}

function run(id: string) {
  return {
    id,
    action: "ask" as const,
    harness: "agy",
    model: "gemini-4-argon",
    status: "running" as const,
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    logPath: "",
  };
}

type Recorded = { method: string; path: string };

beforeEach(() => {
  queryClient.clear();
  queryRefreshQueue.clear();
  useStreamStore.setState({
    activeRuns: {},
    finishedRuns: {},
    locallyStartedRuns: {},
    liveRunLogs: {},
    liveStreamDeltas: {},
    askPromptsByRun: {},
    lastAskErrorByReq: {},
    lastThreadErrorByThread: {},
    runTraces: {},
    selectedRunByReq: {},
  });
    useUiStore.setState({
      activeProjectId: PROJECT_KEY,
      busy: false,
      selectedId: null,
      drawerOpen: false,
      activeThreadIdByProject: {},
      activeThreadIdByRequirement: {},
    });
  setApiProjectScope(PROJECT_KEY);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  queryRefreshQueue.clear();
  queryClient.clear();
});

describe("新建会话发送消息不回落历史话题", () => {
  test("话题列表尚未就绪时，发送会立即固定为新对话草稿并只创建新话题", async () => {
    const created = thread("thr-new", [], 1);
    const sent = thread(
      "thr-new",
      [{ id: "M-1", at: 2, actor: "human", message: "全新的用户消息" }],
      3,
    );
    const calls: Recorded[] = [];

    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let createStarted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://workbench.local");
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (method === "POST" && url.pathname === "/api/project/threads") {
        createStarted = true;
        await createGate;
        return response({ thread: created }, 201);
      }
      if (method === "POST" && url.pathname.endsWith("/messages")) {
        return response({ thread: sent, run: run("RUN-1"), target: { harness: "agy", model: "gemini-4-argon" } }, 201);
      }
      return response({});
    }) as unknown as typeof fetch;

    // 与真实首屏一致：用户尚未显式选择话题（undefined），线程列表也还没有缓存。
    const pending = sendProjectThreadMessage({ message: "全新的用户消息", focusedReqId: null });

    // 修复点：创建话题前必须先把选择固定为草稿（null），否则线程列表返回后
    // useActiveThreadId 会回落到最近话题，短暂闪现旧会话历史再被新话题清空。
    expect(useUiStore.getState().activeThreadIdByProject[PROJECT_KEY]).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createStarted).toBe(true);
    releaseCreate();
    await expect(pending).resolves.toBe(true);

    expect(calls.filter((c) => c.path === "/api/project/threads" && c.method === "POST")).toHaveLength(1);
    expect(useUiStore.getState().activeThreadIdByProject[PROJECT_KEY]).toBe("thr-new");
    expect(queryClient.getQueryData<{ thread: ProjectThread }>(["thread", PROJECT_KEY, "thr-new"])?.thread.messages).toHaveLength(1);
  });

  test("已显式选择历史话题时发送仍沿用该话题，不强制新建", async () => {
    const history = thread(
      "thr-history",
      [
        { id: "M-1", at: 1, actor: "human", message: "历史提问" },
        { id: "M-2", at: 2, actor: "agent", message: "历史回复" },
      ],
      2,
    );
    useUiStore.setState({ activeThreadIdByProject: { [PROJECT_KEY]: "thr-history" } });
    queryClient.setQueryData(["thread", PROJECT_KEY, "thr-history"], { thread: history });

    const sent = thread(
      "thr-history",
      [...history.messages, { id: "M-3", at: 3, actor: "human", message: "继续追问" }],
      4,
    );
    const calls: Recorded[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://workbench.local");
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (method === "POST" && url.pathname === "/api/project/threads/thr-history/messages") {
        return response({ thread: sent, run: run("RUN-2"), target: { harness: "agy", model: "gemini-4-argon" } }, 201);
      }
      return response({});
    }) as unknown as typeof fetch;

    await expect(sendProjectThreadMessage({ message: "继续追问", focusedReqId: null })).resolves.toBe(true);

    expect(calls.some((c) => c.path === "/api/project/threads" && c.method === "POST")).toBe(false);
    expect(useUiStore.getState().activeThreadIdByProject[PROJECT_KEY]).toBe("thr-history");
    expect(queryClient.getQueryData<{ thread: ProjectThread }>(["thread", PROJECT_KEY, "thr-history"])?.thread.messages).toHaveLength(3);
  });

  test("双作用域隔离：需求页提问自动创建绑定该需求的专属话题，绝不混入项目旧话题", async () => {
    const projectOld = thread("thr-proj-old", [{ id: "M-old", at: 1, actor: "human", message: "旧项目话题" }], 2);
    useUiStore.setState({
      activeThreadIdByProject: { [PROJECT_KEY]: "thr-proj-old" },
      activeThreadIdByRequirement: {},
    });
    queryClient.setQueryData(["threads", PROJECT_KEY], {
      threads: [
        {
          id: "thr-proj-old",
          title: "旧项目话题",
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          relatedReqIds: ["REQ-034"],
          pendingActionCount: 0,
        },
      ],
    });
    queryClient.setQueryData(["thread", PROJECT_KEY, "thr-proj-old"], { thread: projectOld });

    const reqCreated: ProjectThread = {
      ...thread("thr-req-054", [], 1),
      requirementId: "REQ-054",
      relatedReqIds: ["REQ-054"],
    };
    const reqSent: ProjectThread = {
      ...reqCreated,
      revision: 3,
      messages: [{ id: "M-req-1", at: 10, actor: "human", message: "这个需求的难点在哪里？", focusedReqId: "REQ-054" }],
    };

    const createBodies: Array<Record<string, unknown>> = [];
    const sentPaths: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://workbench.local");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/api/project/threads") {
        createBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return response({ thread: reqCreated }, 201);
      }
      if (method === "POST" && url.pathname.endsWith("/messages")) {
        sentPaths.push(url.pathname);
        return response({ thread: reqSent, run: run("RUN-REQ-1"), target: { harness: "agy", model: "gemini-4-argon" } }, 201);
      }
      return response({});
    }) as unknown as typeof fetch;

    await expect(sendProjectThreadMessage({ message: "这个需求的难点在哪里？", focusedReqId: "REQ-054" })).resolves.toBe(true);

    expect(createBodies).toEqual([{ requirementId: "REQ-054" }]);
    expect(sentPaths).toEqual(["/api/project/threads/thr-req-054/messages"]);
    expect(useUiStore.getState().activeThreadIdByRequirement[`${PROJECT_KEY}::REQ-054`]).toBe("thr-req-054");
    // 项目全局话题选择保持原样，未被污染
    expect(useUiStore.getState().activeThreadIdByProject[PROJECT_KEY]).toBe("thr-proj-old");
  });
});
