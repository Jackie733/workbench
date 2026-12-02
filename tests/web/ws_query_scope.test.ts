import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { setTimeout as delay } from "node:timers/promises";
import type { HubStateResponse } from "../../src/web/api.ts";
import { eventQueryImpact, resolveEventProject } from "../../src/web/queries/event_updates.ts";
import { applyApiMutation, applyRequirementResult, createQueryRefreshQueue, matchesQueryImpact, queryRefreshQueue, type RequirementResult } from "../../src/web/queries/updates.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";
import { queryClient, queryKeys } from "../../src/web/queries/cache.ts";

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
  test("管理回执广播刷新目标归档列表、详情、节点诊断及台账，不串同号需求", () => {
    const impact = eventQueryImpact({ type: "hub.updated", reason: "management.operation", nodeId: "远端", projectId: "乙", requirementId: "REQ-001" }, hub)!;
    for (const key of [
      ["requirements", "乙", "all"], ["requirements", "乙", "archived"], ["requirement", "乙", "REQ-001"],
      ["requirementArchivePreview", "乙", "REQ-001"], ["project", "sandboxes", "乙"], ["hub", "state"],
      ["hub", "nodeDiagnostics", "远端"], ["hub", "managementOperations", "远端"], ["hub", "managementOperations", "all"],
    ]) expect(matchesQueryImpact(key, impact)).toBe(true);
    for (const key of [
      ["requirements", "甲", "archived"], ["requirement", "甲", "REQ-001"], ["requirement", "乙", "REQ-002"],
      ["requirementArchivePreview", "甲", "REQ-001"], ["hub", "nodeDiagnostics", "别的节点"], ["hub", "managementOperations", "别的节点"],
    ]) expect(matchesQueryImpact(key, impact)).toBe(false);
  });
  test("单项目的显式 default 管理目标映射原 null 缓存，接单事件不重读项目需求", () => {
    const single = { ...hub, hubMode: false };
    const archive = eventQueryImpact({ type: "workbench.updated", reason: "requirement.archive", projectId: "default", nodeId: "local", requirementId: "REQ-001" }, single)!;
    expect(archive.projectId).toBeNull();
    expect(matchesQueryImpact(["requirements", null, "archived"], archive)).toBe(true);
    expect(matchesQueryImpact(["requirementArchivePreview", "default", "REQ-001"], archive)).toBe(true);
    expect(matchesQueryImpact(["requirements", "甲", "archived"], archive)).toBe(false);
    const admission = eventQueryImpact({ type: "hub.updated", reason: "management.operation", nodeId: "远端" }, hub)!;
    expect(matchesQueryImpact(["hub", "nodeDiagnostics", "远端"], admission)).toBe(true);
    expect(matchesQueryImpact(["hub", "managementOperations", "all"], admission)).toBe(true);
    expect(matchesQueryImpact(["requirements", "乙", "archived"], admission)).toBe(false);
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

describe("归档权威结果与查询隔离", () => {
  test("未知管理结果不能消费正文，广播也不能把操作当成成功", async () => {
    const key = queryKeys.requirement("甲", "REQ-001");
    const result = { detail: { state: { id: "REQ-001", revision: 3 } } } as RequirementResult;
    const operation = { operationId: "6240f091-2f9e-419f-822f-98a0dc595b59", action: "archive", nodeId: "local", projectId: "甲", requirementId: "REQ-001", expectedRevision: 2, requestedAt: 1, status: "unknown" };
    try {
      await applyApiMutation(new URL("http://localhost/api/requirements/REQ-001/archive?project=甲"), "POST", "甲", { ...result, operation });
      expect(queryClient.getQueryData(key)).toBeUndefined();
      expect(eventQueryImpact({ type: "hub.updated", reason: "management.operation", projectId: "甲", nodeId: "local", requirementId: "REQ-001" }, hub)?.areas).toContain("managementOperations");
      expect(queryClient.getQueryData(key)).toBeUndefined();
      await applyApiMutation(new URL("http://localhost/api/requirements/REQ-001/archive?project=甲"), "POST", "甲", { ...result, operation: { ...operation, status: "succeeded" } });
      expect(queryClient.getQueryData<RequirementResult>(key)?.detail.state.revision).toBe(3);
    } finally { queryRefreshQueue.clear(); queryClient.clear(); }
  });
  test("归档视图项目切换取消旧查询，旧修订不能覆盖同项目新结果", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let release!: () => void;
    const oldQuery = client.fetchQuery({ queryKey: queryKeys.requirements("甲", "archived"), queryFn: async () => { await new Promise<void>((resolve) => { release = resolve; }); return { items: ["甲的旧结果"] }; } }).catch(() => undefined);
    try {
      await client.cancelQueries({ queryKey: queryKeys.requirements("甲", "archived"), exact: true });
      client.setQueryData(queryKeys.requirements("乙", "archived"), { items: ["乙的归档结果"] });
      client.setQueryData(queryKeys.requirements("乙", "all"), { items: ["乙的未归档结果"] });
      release(); await oldQuery;
      expect(client.getQueryData(queryKeys.requirements("甲", "archived"))).toBeUndefined();
      expect(client.getQueryData(queryKeys.requirements("乙", "archived"))).toEqual({ items: ["乙的归档结果"] });
      expect(client.getQueryData(queryKeys.requirements("乙", "all"))).toEqual({ items: ["乙的未归档结果"] });
      const newer = { detail: { state: { id: "REQ-001", revision: 7, archivedAt: 10 } } } as RequirementResult;
      client.setQueryData(queryKeys.requirement("乙", "REQ-001"), newer);
      await applyRequirementResult("乙", { detail: { state: { id: "REQ-001", revision: 6 } } } as RequirementResult, client);
      expect(client.getQueryData<RequirementResult>(queryKeys.requirement("乙", "REQ-001"))?.detail.state.revision).toBe(7);
      expect(client.getQueryData(queryKeys.requirements("乙", "archived"))).toEqual({ items: ["乙的归档结果"] });
    } finally { client.clear(); }
  });
});
