import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { setTimeout as delay } from "node:timers/promises";
import type { HubStateResponse } from "../../src/web/api.ts";
import { eventQueryImpact, resolveEventProject } from "../../src/web/queries/event_updates.ts";
import { createQueryRefreshQueue, matchesQueryImpact } from "../../src/web/queries/updates.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const hub = { hubMode: true, projects: [{ id: "甲", root: "/repo", nodeId: "local" }, { id: "乙", root: "/repo", nodeId: "远端" }] } as HubStateResponse;

describe("事件和查询键归属", () => {
  test("运行、上下文、沙盒及统计使用各自的项目键位置", () => {
    const impact = { projectId: "甲", requirementIds: ["REQ-001"] };
    for (const key of [["requirement", "甲", "REQ-001"], ["requirement", "runs", "甲", "REQ-001"], ["requirement", "runContext", "甲", "REQ-001", "运行"], ["project", "sandboxes", "甲"], ["hub", "insights", {}], ["hub", "insights", { projectId: "甲" }]]) expect(matchesQueryImpact(key, impact)).toBe(true);
    for (const key of [["requirement", "乙", "REQ-001"], ["requirement", "runs", "甲", "REQ-002"], ["project", "sandboxes", "乙"], ["hub", "insights", { projectId: "乙" }], ["hub", "insights", "pricing"], ["auth", "status"]]) expect(matchesQueryImpact(key, impact)).toBe(false);
  });
  test("根目录必须结合节点定位，未知事件不归给当前项目", () => {
    expect(resolveEventProject({ root: "/repo", nodeId: "远端" }, hub)).toBe("乙");
    expect(resolveEventProject({ root: "/repo" }, hub)).toBeUndefined();
    expect(resolveEventProject({ root: "/repo", nodeId: "未注册" }, hub)).toBeUndefined();
    expect(resolveEventProject({ projectId: "甲" }, hub)).toBe("甲");
  });
  test("讨论运行结束不默认刷新需求，日志不发重型查询", () => {
    const impact = eventQueryImpact({ type: "agent.run.finished", threadId: "thr-abcdef", projectId: "甲" }, hub)!;
    expect(matchesQueryImpact(["thread", "甲", "thr-abcdef"], impact)).toBe(true);
    expect(matchesQueryImpact(["requirements", "甲", "all"], impact)).toBe(false);
    expect(eventQueryImpact({ type: "agent.run.output", projectId: "甲" }, hub)).toBeNull();
  });
  test("混合文件通知保存全部需求和讨论，未知通知保守标记所属项目", () => {
    const impact = eventQueryImpact({ type: "workbench.updated", reason: "fs", projectId: "甲", changes: { requirementIds: ["REQ-001", "REQ-002"], threadIds: ["thr-abcdef"], areas: ["requirement", "requirements", "thread", "threads"] } }, hub)!;
    expect(matchesQueryImpact(["requirement", "甲", "REQ-002"], impact)).toBe(true);
    expect(matchesQueryImpact(["thread", "甲", "thr-abcdef"], impact)).toBe(true);
    expect(matchesQueryImpact(["requirement", "乙", "REQ-002"], impact)).toBe(false);
    const unknown = eventQueryImpact({ type: "workbench.updated", reason: "fs", projectId: "甲" }, hub)!;
    expect(matchesQueryImpact(["delivery", "甲", "REQ-003"], unknown)).toBe(true);
  });
  test("共享代码变化扩大到所属项目，配置变化不刷新需求", () => {
    const shared = eventQueryImpact({ type: "workbench.updated", reason: "sandbox.merged_local", projectId: "甲", id: "REQ-001" }, hub)!;
    expect(matchesQueryImpact(["requirement", "甲", "REQ-002"], shared)).toBe(true);
    expect(matchesQueryImpact(["requirement", "乙", "REQ-002"], shared)).toBe(false);
    const config = eventQueryImpact({ type: "hub.updated", reason: "preferences.updated" }, hub)!;
    expect(matchesQueryImpact(["requirements", "甲", "all"], config)).toBe(false);
  });
});

describe("短期刷新合并", () => {
  test("操作期间暂存重复事件，结束后只补拉一次", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    let calls = 0;
    const observer = new QueryObserver(client, { queryKey: ["requirement", "甲", "REQ-001"], queryFn: async () => ++calls, initialData: 0 });
    const unsubscribe = observer.subscribe(() => {});
    const queue = createQueryRefreshQueue(client, 5);
    try {
      const finish = queue.begin("甲");
      for (let i = 0; i < 5; i++) queue.enqueue({ projectId: "甲", areas: ["requirement"] });
      await delay(15);
      expect(calls).toBe(0);
      finish(); await delay(20);
      expect(calls).toBe(1);
    } finally { queue.dispose(); unsubscribe(); client.clear(); }
  });
  test("刷新在途时发生外部变更保留一次尾随补拉", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    let calls = 0;
    let release!: () => void;
    const observer = new QueryObserver(client, { queryKey: ["requirements", "甲", "all"], initialData: 0, queryFn: async () => { calls++; if (calls === 1) await new Promise<void>((r) => { release = r; }); return calls; } });
    const unsubscribe = observer.subscribe(() => {});
    const queue = createQueryRefreshQueue(client, 5);
    try {
      queue.enqueue({ projectId: "甲" }); await delay(15);
      expect(calls).toBe(1);
      queue.enqueue({ projectId: "甲" }); queue.enqueue({ projectId: "甲" });
      await delay(10); release(); await delay(30);
      expect(calls).toBe(2);
    } finally { queue.dispose(); unsubscribe(); client.clear(); }
  });
  test("后台失败反馈明确主操作已成功；被动事件失败不制造提示风暴", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const observer = new QueryObserver(client, { queryKey: ["requirement", "甲", "REQ-001"], initialData: "已确认状态", queryFn: async () => { throw new Error("补拉失败"); } });
    const unsubscribe = observer.subscribe(() => {});
    const queue = createQueryRefreshQueue(client, 5);
    const toast = spyOn(useUiStore.getState(), "showToast").mockImplementation(() => {});
    try {
      queue.enqueue({ projectId: "甲" }, true); await delay(20);
      expect(toast.mock.calls[0]?.[0]).toContain("操作已成功");
      expect(client.getQueryData(["requirement", "甲", "REQ-001"])).toBe("已确认状态");
      queue.enqueue({ projectId: "甲" }); await delay(20);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(observer.getCurrentResult().isError).toBe(true);
    } finally { toast.mockRestore(); queue.dispose(); unsubscribe(); client.clear(); }
  });
});
