import { afterEach, describe, expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelRequirement, listRequirements } from "../../src/core/engine.ts";
import { projectRequirementSummary } from "../../src/core/engine/shared.ts";
import { classifyWorkbenchFile, mergeUiFileChanges } from "../../src/core/ui_changes.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchNodeClient, type NodeClientHandle } from "../../src/hub/node_bridge.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { makeUiFixture } from "../helpers/ui_updates.ts";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../src/core/validate.ts";

const fixtures: Awaited<ReturnType<typeof makeUiFixture>>[] = [];
const servers: WorkbenchServerHandle[] = [];
const nodes: NodeClientHandle[] = [];
const originalHubDir = process.env.WORKBENCH_HUB_DIR;
const dirs: string[] = [];
afterEach(() => { nodes.splice(0).forEach((n) => n.stop()); servers.splice(0).forEach((s) => s.stop()); fixtures.splice(0).forEach((f) => f.cleanup()); dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); if (originalHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR; else process.env.WORKBENCH_HUB_DIR = originalHubDir; });

async function waitFor(check: () => boolean | Promise<boolean>) { const until = Date.now() + 5000; while (Date.now() < until) { if (await check()) return; await delay(10); } throw new Error("等待定向事件超时"); }

describe("界面更新响应契约", () => {
  test("真实写接口保留原字段并提供单项、拆分及讨论摘要", async () => {
    const fixture = await makeUiFixture(); fixtures.push(fixture);
    const handler = createProjectApiHandler({ executor: new HubExecutor({ initialHarnesses: [] }), broadcastUi: () => {}, ensureWatcherFor: () => {}, getHubOutputLanguage: () => "zh-CN", reloadWebBundle: async () => ({ reloaded: false }) });
    const post = async (path: string, body: unknown) => {
      const url = new URL(`http://localhost${path}`);
      const res = await handler(new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }), url, fixture.root);
      expect(res?.ok).toBe(true); return await res!.json() as any;
    };
    const created = await post("/api/requirements", { goal: "接口创建", createGitHubIssue: false, createSandbox: false });
    expect(created.summary).toEqual(projectRequirementSummary(created.detail));
    expect(created.summary).toEqual(listRequirements(fixture.root, { scope: "all" }).find((i) => i.id === created.summary.id));
    const split = await post(`/api/requirements/${created.summary.id}/spawn`, { items: [{ title: "子需求甲" }, { title: "子需求乙" }] });
    expect(split.parentSummary).toEqual(projectRequirementSummary(split.parent));
    expect(split.createdSummaries).toEqual(split.created.map(projectRequirementSummary));
    const thread = await post("/api/project/threads", { title: "响应讨论" });
    expect(thread.threadSummary).toMatchObject({ id: thread.thread.id, title: "响应讨论", messageCount: 0 });
  });
  test("归档和恢复响应摘要与同作用域列表完全一致", async () => {
    const fixture = await makeUiFixture(); fixtures.push(fixture);
    const cancelled = await cancelRequirement(fixture.root, fixture.detail.state.id, { reason: "人工维护" });
    const handler = createProjectApiHandler({ executor: new HubExecutor({ initialHarnesses: [] }), broadcastUi: () => {}, ensureWatcherFor: () => {}, getHubOutputLanguage: () => "zh-CN", reloadWebBundle: async () => ({ reloaded: false }) });
    let revision = cancelled.state.revision;
    for (const archived of [true, false]) {
      const url = new URL(`http://localhost/api/requirements/${cancelled.state.id}/archive?project=default`);
      const response = await handler(new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived, expectedRevision: revision, operationId: randomUUID() }) }), url, fixture.root);
      expect(response?.status).toBe(200);
      const result: unknown = await response!.json();
      if (!isRecord(result) || !isRecord(result.summary) || !isRecord(result.receipt)) throw new Error("缺少归档响应摘要或凭据");
      for (const scope of (archived ? ["all", "done", "archived", "cancelled"] as const : ["all", "cancelled"] as const)) {
        const listed = listRequirements(fixture.root, { scope }).find((item) => item.id === cancelled.state.id);
        if (!listed) throw new Error("对应列表缺少目标需求");
        expect(result.summary).toEqual({ ...listed });
      }
      for (const scope of (archived ? ["active"] as const : ["active", "done", "archived"] as const)) {
        expect(listRequirements(fixture.root, { scope }).some((item) => item.id === cancelled.state.id)).toBe(false);
      }
      expect(result.summary.archivedAt).toBe(archived ? result.receipt.appliedAt : undefined);
      if (typeof result.summary.revision !== "number") throw new Error("缺少修订号");
      revision = result.summary.revision;
    }
  });
  test("共享分类器保留混合变化；日志、锁、原子改名和缺失文件名处理正确", () => {
    expect(classifyWorkbenchFile("items/REQ-001/runs/运行.log")).toBeNull();
    expect(classifyWorkbenchFile("items/REQ-001/runs/运行.events.jsonl")).toBeNull();
    expect(classifyWorkbenchFile(".lock", "rename")).toBeNull();
    expect(classifyWorkbenchFile("items/REQ-001/state.json", "rename")?.requirementIds).toEqual(["REQ-001"]);
    expect(classifyWorkbenchFile(null)?.projectWide).toBe(true);
    // 平台可能把新建日志报告为 rename；执行器已流式发送运行输出，无需刷新查询。
    expect(classifyWorkbenchFile("items/REQ-001/runs/运行.log", "rename")).toBeNull();
    expect(classifyWorkbenchFile("tmp/capture.png", "rename")).toBeNull();
    expect(classifyWorkbenchFile("items/REQ-001/runs/run-01.json", "rename")?.areas).toContain("runs");
    const merged = mergeUiFileChanges(classifyWorkbenchFile("items/REQ-001/state.json")!, classifyWorkbenchFile("threads/thr-abcdef/thread.json")!);
    expect(merged.requirementIds).toEqual(["REQ-001"]);
    expect(merged.threadIds).toEqual(["thr-abcdef"]);
    expect(merged.areas).toContain("requirement"); expect(merged.areas).toContain("thread");
  });
  test("本地和真实远端转发均携带节点项目归属及相同文件分类", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "wb-ui-contract-hub-")); dirs.push(hubDir); process.env.WORKBENCH_HUB_DIR = hubDir;
    const local = await makeUiFixture(); fixtures.push(local);
    const remote = await makeUiFixture(); fixtures.push(remote);
    const localProject = registerHubProject(local.root, { name: "本地", activate: true });
    const server = await startWorkbenchServer({ root: local.root, hubMode: true, hostname: "127.0.0.1", writeDiscovery: false, port: 0, executor: new HubExecutor({ initialHarnesses: [] }) }); servers.push(server);
    const nodeId = "ui-contract-remote";
    const node = await startWorkbenchNodeClient({ hubUrl: server.url, nodeId, nodeName: "远端", initialHarnesses: [] }); nodes.push(node);
    await node.waitUntilConnected(5000);
    const remoteProject = registerHubProject(remote.root, { name: "远端", nodeId, activate: false });
    // RPC 读取使远端建立项目文件监听。
    await fetch(`${server.url}/api/project?project=${remoteProject.project.id}`);
    const events: any[] = [];
    const ws = new WebSocket(server.url.replace(/^http/, "ws") + "/ws?role=ui");
    ws.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }));
    try {
      for (const [fixture, projectId, expectedNode] of [[local, localProject.project.id, "local"], [remote, remoteProject.project.id, nodeId]] as const) {
        const apiRes = await fetch(`${server.url}/api/requirements?project=${projectId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "广播归属", createGitHubIssue: false }) });
        const created = await apiRes.json() as any;
        expect(created.summary.id).toBe(created.detail.state.id);
        await waitFor(() => events.some((e) => e.reason === "requirement.created" && e.projectId === projectId && e.nodeId === expectedNode));
        events.length = 0;
        appendFileSync(join(fixture.root, ".workbench", "items", fixture.detail.state.id, "spec.md"), "\n外部编辑");
        await waitFor(() => events.some((e) => e.reason === "fs" && e.projectId === projectId && e.changes?.requirementIds.includes(fixture.detail.state.id)));
        const event = events.find((e) => e.reason === "fs" && e.projectId === projectId);
        expect(event.nodeId).toBe(expectedNode); expect(event.changes.areas).toContain("requirements");
      }
    } finally { ws.close(); }
  }, 20000);
});
