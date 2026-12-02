import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { projectRequirementSummary } from "../../src/core/engine/shared.ts";
import { createProjectThread, computeThreadSummary } from "../../src/core/threads.ts";
import { api, setApiProjectScope, type HubStateResponse, type ProjectInfoResponse } from "../../src/web/api.ts";
import { queryClient, queryKeys } from "../../src/web/queries/client.ts";
import { applyApiMutation, applyRequirementResult, applyThreadResult, queryRefreshQueue, type RequirementCache } from "../../src/web/queries/updates.ts";
import { submitNewRequirement, submitAcceptance, submitAcceptOverride } from "../../src/web/queries/requirement_submissions.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";
import { makeUiFixture, nextDetail } from "../helpers/ui_updates.ts";

let fixture: Awaited<ReturnType<typeof makeUiFixture>>;
const originalFetch = globalThis.fetch;
beforeAll(async () => { fixture = await makeUiFixture(); });
afterAll(() => fixture.cleanup());
beforeEach(() => { queryClient.clear(); queryRefreshQueue.clear(); useUiStore.setState({ busy: false, activeProjectId: "甲", selectedId: "REQ-999", workspaceTab: "audit" }); setApiProjectScope("甲"); });
afterEach(() => { globalThis.fetch = originalFetch; queryRefreshQueue.clear(); queryClient.clear(); });
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("响应直接更新缓存", () => {
  test("已访问列表去重、过滤、排序并保留快照及损坏条目旁路字段", async () => {
    const client = new QueryClient();
    for (const scope of ["all", "active", "done", "cancelled"] as const) client.setQueryData(queryKeys.requirements("甲", scope), { items: [fixture.summary], codeSnapshotHash: "列表快照", corruptItems: ["损坏项"] });
    client.setQueryData(queryKeys.requirements("乙", "all"), { items: [fixture.summary] });
    const detail = nextDetail(fixture.detail, { stage: "cancelled" });
    const result = { detail, summary: projectRequirementSummary(detail) };
    await applyRequirementResult("甲", result, client);
    await applyRequirementResult("甲", result, client);
    expect(client.getQueryData<any>(queryKeys.requirements("甲", "active")).items).toEqual([]);
    expect(client.getQueryData<any>(queryKeys.requirements("甲", "cancelled"))).toMatchObject({ items: [result.summary], codeSnapshotHash: "列表快照", corruptItems: ["损坏项"] });
    expect(client.getQueryData<any>(queryKeys.requirements("乙", "all")).items).toEqual([fixture.summary]);
    expect(client.getQueryCache().findAll({ queryKey: ["requirements"] })).toHaveLength(5);
    client.clear();
  });
  test("旧查询即使迟到也不能覆盖新结果，旧操作不能覆盖更高版本", async () => {
    const client = new QueryClient();
    let resolve!: (value: unknown) => void;
    const key = queryKeys.requirement("甲", fixture.detail.state.id);
    const pending = client.fetchQuery({ queryKey: key, queryFn: () => new Promise((r) => { resolve = r; }) }).catch(() => undefined);
    const detail = nextDetail(fixture.detail);
    await applyRequirementResult("甲", { detail, summary: projectRequirementSummary(detail) }, client);
    resolve({ detail: fixture.detail });
    await pending;
    await applyRequirementResult("甲", { detail: fixture.detail, summary: fixture.summary }, client);
    expect(client.getQueryData<RequirementCache>(key)?.detail.state.revision).toBe(detail.state.revision);
    expect(client.getQueryData<RequirementCache>(key)?.codeSnapshotHash).toBeUndefined();
    client.clear();
  });
  test("部分响应保留附属信息，明确删除沙盒不会沿用旧值", async () => {
    const key = queryKeys.requirement("甲", fixture.detail.state.id);
    queryClient.setQueryData(key, { detail: fixture.detail, codeSnapshotHash: "已有快照", sandbox: { id: "沙盒" }, sandboxDrift: { stale: true } });
    await applyApiMutation(new URL(`http://localhost/api/requirements/${fixture.detail.state.id}/sandbox`), "DELETE", "甲", { detail: nextDetail(fixture.detail), summary: fixture.summary, discarded: true });
    expect(queryClient.getQueryData<any>(key)).toMatchObject({ codeSnapshotHash: "已有快照", sandbox: null, sandboxDrift: null });
  });
  test("拆分、提案多实体结果逐项更新，不影响当前选择", async () => {
    queryClient.setQueryData(queryKeys.requirements("甲", "all"), { items: [] });
    const parent = nextDetail(fixture.detail);
    const child = nextDetail(fixture.detail, { id: "REQ-002", parentId: parent.state.id });
    await applyApiMutation(new URL("http://localhost/api/requirements/REQ-001/spawn"), "POST", "甲", { parent, parentSummary: projectRequirementSummary(parent), created: [child], createdSummaries: [projectRequirementSummary(child)] });
    expect(queryClient.getQueryData<any>(queryKeys.requirements("甲", "all")).items).toHaveLength(2);
    expect(useUiStore.getState().selectedId).toBe("REQ-999");
  });
  test("讨论摘要、归档和删除精确更新列表", async () => {
    const thread = await createProjectThread(fixture.root, { title: "讨论" });
    queryClient.setQueryData(queryKeys.threads("甲"), { threads: [] });
    await applyThreadResult("甲", { thread, threadSummary: computeThreadSummary(thread) });
    expect(queryClient.getQueryData<any>(queryKeys.threads("甲")).threads[0].title).toBe("讨论");
    await applyApiMutation(new URL(`http://localhost/api/project/threads/${thread.id}`), "DELETE", "甲", { ok: true, threadId: thread.id });
    expect(queryClient.getQueryData<any>(queryKeys.threads("甲")).threads).toEqual([]);
    expect(queryClient.getQueryData(queryKeys.thread("甲", thread.id))).toBeUndefined();
  });
  test("设置与定价只合并完整覆盖的字段", async () => {
    queryClient.setQueryData(queryKeys.project("甲"), { initialized: true, project: { name: "原名称" }, root: "/甲", git: { isGitRepo: true } } as ProjectInfoResponse);
    await applyApiMutation(new URL("http://localhost/api/project/settings"), "PATCH", "甲", { project: { name: "新名称" } });
    expect(queryClient.getQueryData<any>(queryKeys.project("甲"))).toMatchObject({ root: "/甲", project: { name: "新名称" }, git: { isGitRepo: true } });
    queryClient.setQueryData(queryKeys.hubPricing, { observability: {}, quotaPoolLabels: { 保留: "标签" } });
    await applyApiMutation(new URL("http://localhost/api/hub/insights/pricing"), "PUT", null, { observability: { traceRetentionDays: 10 } });
    expect(queryClient.getQueryData<any>(queryKeys.hubPricing)).toMatchObject({ quotaPoolLabels: { 保留: "标签" }, observability: { traceRetentionDays: 10 } });
  });
});

describe("提交行为及项目归属", () => {
  test("直接创建保留选择、页签，双提交只发送一次", async () => {
    queryClient.setQueryData(queryKeys.requirements("甲", "all"), { items: [] });
    let finish!: () => void;
    let count = 0;
    globalThis.fetch = (async () => { count++; await new Promise<void>((r) => { finish = r; }); return response(fixture); }) as unknown as typeof fetch;
    const first = submitNewRequirement("新增", false);
    await submitNewRequirement("新增", false);
    expect(useUiStore.getState().busy).toBe(true);
    finish();
    await first;
    expect(count).toBe(1);
    expect(useUiStore.getState()).toMatchObject({ selectedId: "REQ-999", workspaceTab: "audit", busy: false });
    expect(queryClient.getQueryData<any>(queryKeys.requirements("甲", "all")).items).toEqual([fixture.summary]);
  });
  test("切换项目后的迟到创建写回原项目，不关闭新弹窗", async () => {
    let finish!: () => void;
    globalThis.fetch = (async () => { await new Promise<void>((r) => { finish = r; }); return response(fixture); }) as unknown as typeof fetch;
    const pending = submitNewRequirement("新增", false);
    useUiStore.setState({ activeProjectId: "乙" }); setApiProjectScope("乙");
    useUiStore.getState().setModal({ kind: "new_req", goal: "乙的草稿" });
    finish(); await pending;
    expect(queryClient.getQueryData<any>(queryKeys.requirement("甲", fixture.detail.state.id)).detail.state.id).toBe(fixture.detail.state.id);
    expect(queryClient.getQueryData(queryKeys.requirement("乙", fixture.detail.state.id))).toBeUndefined();
    expect(useUiStore.getState().modal).toMatchObject({ goal: "乙的草稿" });
  });
  test.each([false, true])("两类验收响应在任何补拉前提交状态：风险验收=%s", async (override) => {
    const accepted = nextDetail(fixture.detail, { stage: "done" });
    globalThis.fetch = (async () => response({ detail: accepted, summary: projectRequirementSummary(accepted) })) as unknown as typeof fetch;
    if (override) await submitAcceptOverride(fixture.detail, "block", "已接受风险", ["风险"]);
    else await submitAcceptance(fixture.detail, { reason: "通过" });
    expect(queryClient.getQueryData<any>(queryKeys.requirement("甲", accepted.state.id)).detail.state.stage).toBe("done");
  });
  test("主请求失败保留输入且不写成功缓存", async () => {
    useUiStore.getState().setModal({ kind: "new_req", goal: "保留输入" });
    globalThis.fetch = (async () => response({ error: { code: "invalid_input", message: "测试错误" } }, 400)) as unknown as typeof fetch;
    const toast = spyOn(useUiStore.getState(), "showToastError").mockImplementation(() => {});
    try {
      await submitNewRequirement("保留输入", false);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(useUiStore.getState().modal).toMatchObject({ goal: "保留输入" });
      expect(queryClient.getQueryData(queryKeys.requirement("甲", fixture.detail.state.id))).toBeUndefined();
    } finally { toast.mockRestore(); }
  });
});

test("完成交付后按领域完成状态移入已完成列表，并保持搜索和排序规则", async () => {
  const { filteredItems } = await import("../../src/web/state/requirements.ts");
  const other = { ...fixture.summary, id: "REQ-002", title: "另一个需求", updatedAt: fixture.summary.updatedAt + 1000 };
  for (const scope of ["all", "active", "done"] as const) queryClient.setQueryData(queryKeys.requirements("甲", scope), { items: scope === "done" ? [] : [other, fixture.summary], codeSnapshotHash: null });
  const completed = { ...nextDetail(fixture.detail, { stage: "done", title: "已交付目标", updatedAt: other.updatedAt + 1000 }), completion: { status: "complete" as const, reason: null } };
  await applyRequirementResult("甲", { detail: completed, summary: projectRequirementSummary(completed) });
  const list = queryClient.getQueryData<{ items: typeof fixture.summary[] }>(queryKeys.requirements("甲", "all"))!.items;
  expect(list.map((i) => i.id)).toEqual([completed.state.id, "REQ-002"]);
  expect(filteredItems(list, "已交付").map((i) => i.id)).toEqual([completed.state.id]);
  expect(queryClient.getQueryData<any>(queryKeys.requirements("甲", "active")).items.map((i: any) => i.id)).toEqual(["REQ-002"]);
  expect(queryClient.getQueryData<any>(queryKeys.requirements("甲", "done")).items[0].id).toBe(completed.state.id);
});

test("移除项目只清除该项目缓存，保留另一个项目和全局资料", async () => {
  queryClient.setQueryData(queryKeys.requirement("甲", fixture.detail.state.id), { detail: fixture.detail });
  queryClient.setQueryData(queryKeys.requirement("乙", fixture.detail.state.id), { detail: fixture.detail });
  queryClient.setQueryData(queryKeys.projectSandboxes("甲"), { sandboxes: [] });
  queryClient.setQueryData(queryKeys.requirementRuns("甲", fixture.detail.state.id), []);
  queryClient.setQueryData(queryKeys.hubState, { projects: [], activeProjectId: "甲" });
  await applyApiMutation(new URL("http://localhost/api/hub/projects/甲"), "DELETE", "甲", { projects: [], activeProjectId: "乙" });
  expect(queryClient.getQueryData(queryKeys.requirement("甲", fixture.detail.state.id))).toBeUndefined();
  expect(queryClient.getQueryData(queryKeys.projectSandboxes("甲"))).toBeUndefined();
  expect(queryClient.getQueryData(queryKeys.requirementRuns("甲", fixture.detail.state.id))).toBeUndefined();
  expect(queryClient.getQueryData(queryKeys.requirement("乙", fixture.detail.state.id))).toBeDefined();
  expect(queryClient.getQueryData<any>(queryKeys.hubState).activeProjectId).toBe("乙");
});

test("编辑项目在仅改名与变更目录时分别更新 hub 缓存与受影响项目缓存", async () => {
  queryClient.setQueryData(queryKeys.requirement("甲", fixture.detail.state.id), { detail: fixture.detail });
  queryClient.setQueryData(queryKeys.requirement("乙", fixture.detail.state.id), { detail: fixture.detail });
  queryClient.setQueryData(queryKeys.projectSandboxes("甲"), { sandboxes: [] });
  queryClient.setQueryData(queryKeys.hubState, {
    projects: [{ id: "甲", name: "旧名称" }],
    activeProjectId: "甲",
  });

  await applyApiMutation(new URL("http://localhost/api/hub/projects/甲"), "PATCH", "甲", {
    rootChanged: false,
    activeProjectId: "甲",
    projects: [{ id: "甲", name: "新名称" }],
  });
  expect(queryClient.getQueryData<any>(queryKeys.hubState).projects[0].name).toBe("新名称");
  expect(queryClient.getQueryData(queryKeys.requirement("甲", fixture.detail.state.id))).toBeDefined();
  expect(queryClient.getQueryData(queryKeys.requirement("乙", fixture.detail.state.id))).toBeDefined();

  await applyApiMutation(new URL("http://localhost/api/hub/projects/甲"), "PATCH", "甲", {
    rootChanged: true,
    activeProjectId: "甲",
    projects: [{ id: "甲", name: "新目录" }],
  });
  expect(queryClient.getQueryData<any>(queryKeys.hubState).projects[0].name).toBe("新目录");
  expect(queryClient.getQueryData(queryKeys.requirement("甲", fixture.detail.state.id))).toBeUndefined();
  expect(queryClient.getQueryData(queryKeys.projectSandboxes("甲"))).toBeUndefined();
  expect(queryClient.getQueryData(queryKeys.requirement("乙", fixture.detail.state.id))).toBeDefined();
});

test("运行取消响应不提前结束运行；验证、证据及档位结果直接提交详情", async () => {
  const { useStreamStore } = await import("../../src/web/stores/streamStore.ts");
  useStreamStore.getState().setRunStarted({ id: "定向运行", requirementId: fixture.detail.state.id, projectId: "甲", action: "implement", status: "running" } as any);
  globalThis.fetch = (async () => response({ cancelled: true, runId: "定向运行" })) as unknown as typeof fetch;
  await api.cancelAgentRun(fixture.detail.state.id, "定向运行");
  expect(useStreamStore.getState().activeRuns["定向运行"]?.status).toBe("running");
  for (const suffix of ["verify", "screenshots/attach", "tier", "manual-check", "discussions", "attachments", "spec", "design", "decisions"]) {
    const detail = nextDetail(fixture.detail, { revision: fixture.detail.state.revision + suffix.length, title: suffix });
    await applyApiMutation(new URL(`http://localhost/api/requirements/${detail.state.id}/${suffix}`), "POST", "甲", { detail, summary: projectRequirementSummary(detail) });
    const cached = queryClient.getQueryData<RequirementCache>(queryKeys.requirement("甲", detail.state.id))!;
    expect(cached.detail.state.revision).toBeGreaterThanOrEqual(detail.state.revision);
  }
  useStreamStore.getState().markRunFinished("定向运行");
});

test("旧节点缺少摘要时仍显示详情并仅标记本项目列表补拉", async () => {
  queryClient.setQueryData(queryKeys.requirements("甲", "all"), { items: [fixture.summary] });
  queryClient.setQueryData(queryKeys.requirements("乙", "all"), { items: [fixture.summary] });
  await applyRequirementResult("甲", { detail: nextDetail(fixture.detail, { title: "旧节点结果" }) });
  expect(queryClient.getQueryData<RequirementCache>(queryKeys.requirement("甲", fixture.detail.state.id))!.detail.state.title).toBe("旧节点结果");
  expect(queryClient.getQueryData<any>(queryKeys.requirements("甲", "all")).items[0].title).toBe(fixture.summary.title);
  await new Promise((r) => setTimeout(r, 80));
  expect(queryClient.getQueryState(queryKeys.requirements("甲", "all"))?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(queryKeys.requirements("乙", "all"))?.isInvalidated).toBe(false);
});
