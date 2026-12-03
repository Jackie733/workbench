import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import { acceptRequirement, approveDesign, createRequirement, getProjectStatus, getRequirement, initProject, linkRequirementGitHubIssue, propose } from "../../src/core/engine.ts";
import { projectRequirementSummary } from "../../src/core/engine/shared.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runVerification } from "../../src/core/runner.ts";
import { createProjectThread, computeThreadSummary } from "../../src/core/threads.ts";
import type { RequirementDetail } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { browserEnv, launchE2eBrowser, closeE2eBrowser, initGitRepoIn, type BrowserInstance } from "./e2e_helpers.ts";
import { nextDetail } from "../helpers/ui_updates.ts";

const dirs: string[] = [];
const originalHubDir = process.env.WORKBENCH_HUB_DIR;
let server: WorkbenchServerHandle;
let browser: BrowserInstance | null = null;
let bundle: string;
let coding: RequirementDetail;
let accepted: RequirementDetail;
let thread: Awaited<ReturnType<typeof createProjectThread>>;
let root: string;

beforeAll(async () => {
  expect(browserEnv, "定向验收必须有 Chromium，不能跳过").not.toBeNull();
  const hubDir = mkdtempSync(join(tmpdir(), "wb-ui-latency-hub-")); dirs.push(hubDir); process.env.WORKBENCH_HUB_DIR = hubDir;
  root = initGitRepoIn(dirs);
  await initProject(root, { name: "界面更新测试", privacyMode: "local", routing: { autoReview: false, autoHeal: false, defaultLead: { primary: { harness: "codex", model: "test" }, fallbacks: [] }, sotaLead: { primary: { harness: "codex", model: "test" }, fallbacks: [] }, reviewer: { primary: { harness: "codex", model: "test" }, fallbacks: [] } } });
  const detail = await createRequirement(root, { goal: "验收目标", title: "原需求", criteria: [{ id: "AC-1", description: "通过", required: true, command: "echo ok" }] });
  await propose(root, detail.state.id, { designMarkdown: "# 已批准方案" });
  await approveDesign(root, detail.state.id, { baseline: await observeGitSnapshot(root) });
  coding = (await runVerification(root, detail.state.id, { criterionIds: ["AC-1"], command: "echo ok" })).detail;
  accepted = await acceptRequirement(root, detail.state.id, { currentCodeSnapshotHash: (await observeGitSnapshot(root))!.fingerprint });
  thread = await createProjectThread(root, { title: "原讨论" });
  const built = await Bun.build({ entrypoints: [resolve("tests/helpers/ui_update_browser_entry.ts")], target: "browser", format: "esm", define: { __WORKBENCH_BUILD_COMMIT__: '"测试"', __WORKBENCH_BUILD_TIME__: '"测试"' } });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  bundle = await built.outputs[0]!.text();
  server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false, executor: new HubExecutor({ initialHarnesses: [] }) });
  browser = await launchE2eBrowser();
}, 20000);

afterAll(async () => {
  await closeE2eBrowser(browser); server?.stop(); dirs.splice(0).reverse().forEach((d) => rmSync(d, { recursive: true, force: true }));
  if (originalHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR; else process.env.WORKBENCH_HUB_DIR = originalHubDir;
});

const deliveryPreview = {
  requirementId: "REQ-001", stage: "done", isGitRepo: true, codeRootKind: "project", branch: "main", head: "a".repeat(40), dirty: true,
  sandboxActive: false, aheadCommitsCount: 0, canCommit: true, canCreatePr: false, remoteProvider: null,
  baseBranch: "main", githubRepo: null, githubReady: false, githubReason: null, reason: null,
  suggestedMessage: "完成交付", suggestedBranch: "feat/test", candidates: [{ path: "calc.ts", status: "M", inAcceptedSnapshot: true }],
  acceptedSnapshotFileCount: 1, delivered: null, githubPr: null,
};
function deliveredDetail() {
  return { ...nextDetail(accepted), completion: { status: "complete" as const, reason: null }, state: { ...nextDetail(accepted).state,
    deliverySettlement: { acceptedAt: accepted.state.acceptance!.acceptedAt, mode: "local" as const, targetBranch: "main", landedCommit: "a".repeat(40), landedAt: Date.now(), mainSync: "complete" as const, sandboxCleanup: "not_required" as const, reason: null } } };
}

type Sample = { action: string; phase: string; clickToResponseMs: number; responseToVisibleMs: number; followupDoneMs: number; requests: Record<string, number> };
const samples: Sample[] = [];

async function controlledPage(js = bundle) {
  const page = await browser!.newPage() as unknown as Page;
  await page.setViewport({ width: 1360, height: 900 });
  page.setDefaultTimeout(3000);
  let current = coding;
  let items = [projectRequirementSummary(coding)];
  let currentThread = thread;
  let gate = false;
  let delayed = 0;
  let responseAt = 0;
  let postCount = 0;
  let mutationStatus = 200;
  let failGet = false;
  let projectRecord = getProjectStatus(root).project!;
  let mutate: (request: HTTPRequest) => unknown = () => ({ detail: current, summary: projectRequirementSummary(current) });
  const held: Array<() => Promise<void>> = [];
  const requests: Record<string, number> = {};
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.evaluateOnNewDocument(() => {
    const Original = window.WebSocket;
    (window as any).__sockets = [];
    window.WebSocket = class extends Original { constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); (window as any).__sockets.push(this); } };
  });
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    void (async () => {
      const url = new URL(request.url());
      const key = `${request.method()} ${url.pathname}${url.search}`;
      if (url.pathname === "/app.js") { await request.respond({ status: 200, contentType: "application/javascript", body: js }); return; }
      if (!url.pathname.startsWith("/api/")) { await request.continue(); return; }
      requests[key] = (requests[key] ?? 0) + 1;
      const json = (data: unknown) => request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
      if (request.method() !== "GET") {
        postCount++;
        const result = mutate(request);
        responseAt = performance.now();
        await request.respond({ status: mutationStatus, contentType: "application/json", body: JSON.stringify(result) }); return;
      }
      const deliver = async () => {
        if (failGet) { await request.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "execution_failed", message: "受控刷新失败" } }) }); return; }
        if (url.pathname === "/api/project") { await json({ initialized: true, project: projectRecord, root, git: { isGitRepo: true } }); return; }
        if (url.pathname.endsWith("/delivery")) { await json(deliveryPreview); return; }
        if (url.pathname === "/api/requirements") await json({ items, codeSnapshotHash: null });
        else if (/^\/api\/requirements\/REQ-\d+$/.test(url.pathname)) await json({ detail: current, codeSnapshotHash: null, sandbox: null });
        else if (url.pathname === "/api/project/threads") await json({ threads: [computeThreadSummary(currentThread)] });
        else if (url.pathname.endsWith(currentThread.id)) await json({ thread: currentThread });
        else if (/\/(github|gitee)\/status$/.test(url.pathname)) await json({ ready: false, reasons: [], repo: null });
        else await request.continue();
      };
      if (gate && !url.pathname.startsWith("/api/auth")) held.push(deliver);
      else { if (delayed) await new Promise((r) => setTimeout(r, delayed)); await deliver(); }
    })().catch((error) => { if (!request.isInterceptResolutionHandled()) void request.abort(); errors.push(String(error)); });
  });
  await page.goto(server.url, { waitUntil: "networkidle0" });
  await page.waitForFunction(() => Boolean((window as any).__wb));
  return {
    page, requests, errors,
    setResult(next: RequirementDetail) { current = next; items = [projectRequirementSummary(next)]; },
    setThread(next: typeof thread) { currentThread = next; },
    setMutation(fn: typeof mutate, status = 200) { mutate = fn; mutationStatus = status; },
    setProject(project: typeof projectRecord) { projectRecord = project; },
    failReads(fail: boolean) { failGet = fail; },
    block() { gate = true; },
    delay(ms: number) { delayed = ms; },
    count: () => postCount,
    responseAt: () => responseAt,
    async release() { gate = false; await Promise.all(held.splice(0).map((fn) => fn().catch(() => {}))); },
    async close() { await this.release(); await page.close(); },
  };
}

async function selectRequirement(page: Page, detail = coding) {
  await page.evaluate((detail) => {
    const wb = (window as any).__wb;
    wb.queryClient.setQueryData(wb.queryKeys.requirement(null, detail.state.id), { detail, codeSnapshotHash: null, sandbox: null });
    wb.ui.setState({ selectedId: detail.state.id, workspaceTab: "spec", modal: null, busy: false, mainView: "workspace" });
  }, detail);
  await page.waitForSelector('[data-testid="workspace-detail"]');
}

async function openCreate(page: Page, goal: string, bug = false) {
  await page.evaluate(({ goal, bug }) => {
    (window as any).__wb.ui.getState().setModal({ kind: "new_req", goal, reqKind: bug ? "bug" : "feature", createSandbox: false, createGitHubIssue: false });
  }, { goal, bug });
  await page.waitForSelector('[data-testid="save-draft-btn"]');
}

async function titleVisible(page: Page, title: string) {
  await page.waitForFunction((title) => document.querySelector('[data-testid="req-list"]')?.textContent?.includes(title) || document.querySelector('.sb-req-scroll')?.textContent?.includes(title) || false, { timeout: 3000 }, title);
}

describe("响应后即时更新的真实浏览器验证", () => {
  for (const bug of [false, true]) test(`${bug ? "Bug" : "需求"}创建在额外 GET 阻塞时出现且保留选择和页签，连续点击只提交一次`, async () => {
    const c = await controlledPage();
    try {
      const next = nextDetail(coding, { id: "REQ-002", title: bug ? "新增缺陷" : "新增需求", kind: bug ? "bug" : "feature", stage: "planning" });
      await selectRequirement(c.page);
      await c.page.evaluate(() => (window as any).__wb.ui.getState().setWorkspaceTab("timeline"));
      await openCreate(c.page, next.state.title, bug);
      c.setResult(next); c.setMutation(() => ({ detail: next, summary: projectRequirementSummary(next) })); c.block();
      await c.page.evaluate(() => { const button = document.querySelector('[data-testid="save-draft-btn"]') as HTMLButtonElement; button.click(); button.click(); });
      await titleVisible(c.page, next.state.title);
      expect(c.count()).toBe(1);
      const state = await c.page.evaluate(() => { const s = (window as any).__wb.ui.getState(); return { selectedId: s.selectedId, tab: s.workspaceTab, busy: s.busy }; });
      expect(state).toEqual({ selectedId: coding.state.id, tab: "timeline", busy: false });
      expect(c.errors).toEqual([]);
    } finally { await c.close(); }
  }, 12000);

  for (const risk of [false, true]) test(`${risk ? "接受风险后的" : "普通"}验收无需补拉即可更新状态和后续按钮`, async () => {
    const c = await controlledPage();
    try {
      await selectRequirement(c.page);
      c.setResult(accepted); c.setMutation(() => ({ detail: accepted, summary: projectRequirementSummary(accepted) })); c.block();
      await c.page.evaluate(({ risk }) => {
        const wb = (window as any).__wb;
        wb.ui.getState().setModal(risk ? { kind: "accept_override", verdict: "block", reason: "已接受风险", acceptedRisks: ["测试风险"], summary: "审查风险" } : { kind: "accept", reason: "通过" });
      }, { risk });
      const button = risk ? '[data-testid="confirm-accept-override-btn"]' : '[data-testid="acceptance-exit-accept-btn"]';
      await c.page.waitForSelector(button); await c.page.click(button);
      await c.page.waitForFunction(() => (window as any).__wb.queryClient.getQueryData(["requirement", null, "REQ-001"])?.detail.state.stage === "done");
      await c.page.waitForFunction(() => !document.querySelector('[data-testid="confirm-accept-override-btn"], [data-testid="acceptance-exit-accept-btn"], [data-testid="action-accept"]'));
      expect(await c.page.evaluate(() => document.body.textContent?.includes("已验收"))).toBe(true);
      expect(c.count()).toBe(1); expect(c.errors).toEqual([]);
    } finally { await c.close(); }
  }, 12000);

  test("导入保留导航、拆分逐项出现，讨论及设置直接更新", async () => {
    const c = await controlledPage();
    try {
      const imported = nextDetail(coding, { id: "REQ-002", title: "导入需求" });
      c.setResult(imported); c.setMutation(() => ({ detail: imported, summary: projectRequirementSummary(imported), issue: { number: 2 }, alreadyExisted: false })); c.block();
      await c.page.evaluate(async () => { const wb = (window as any).__wb; wb.ui.getState().setModal({ kind: "new_req", goal: "" }); });
      // 使用真实导入模块的交互约定，服务端契约另由接口套件验证。
      await c.page.evaluate(async () => { const wb = (window as any).__wb; await wb.submitImportGitHubIssue("2", false); });
      await titleVisible(c.page, imported.state.title);
      expect(await c.page.evaluate(() => (window as any).__wb.ui.getState().selectedId)).toBe(imported.state.id);
      const child = nextDetail(imported, { id: "REQ-003", title: "拆分子需求", parentId: imported.state.id });
      c.setMutation(() => ({ parent: imported, parentSummary: projectRequirementSummary(imported), created: [child], createdSummaries: [projectRequirementSummary(child)] }));
      await c.page.evaluate(async () => { await (window as any).__wb.api.spawnSubRequirements("REQ-002", { items: [{ title: "拆分子需求" }] }); });
      await titleVisible(c.page, child.state.title);
      const nextThread = { ...thread, revision: thread.revision + 1, title: "已重命名讨论", updatedAt: thread.updatedAt + 100 };
      c.setThread(nextThread); c.setMutation(() => ({ thread: nextThread, threadSummary: computeThreadSummary(nextThread) }));
      await c.page.evaluate(async (thread) => { const wb = (window as any).__wb; wb.queryClient.setQueryData(["threads", null], { threads: [thread] }); await wb.renameProjectThread(thread.id, "已重命名讨论"); }, computeThreadSummary(thread));
      expect(await c.page.evaluate(() => (window as any).__wb.queryClient.getQueryData(["threads", null]).threads[0].title)).toBe(nextThread.title);
      const project = getProjectStatus(root).project!;
      c.setMutation(() => ({ project: { ...project, name: "新项目名称" } }));
      await c.page.evaluate(async () => { await (window as any).__wb.api.updateProjectSettings({ name: "新项目名称" }); });
      expect(await c.page.evaluate(() => (window as any).__wb.queryClient.getQueryData(["project", null]).project.name)).toBe("新项目名称");
      expect(c.errors).toEqual([]);
    } finally { await c.close(); }
  }, 15000);

  test("迟到响应与切换项目保留新项目弹窗和输入", async () => {
    const c = await controlledPage();
    try {
      await c.page.evaluate(() => { const wb = (window as any).__wb; wb.ui.getState().setModal({ kind: "new_req", goal: "原草稿" }); });
      // 控制主操作响应的解析，让切换发生在结果到达之前。
      await c.page.evaluate(() => {
        const original = window.fetch;
        (window as any).__releaseMutation = null;
        (window as any).fetch = async (...args: Parameters<typeof fetch>) => { const response = await original(...args); if ((args[1]?.method ?? "GET") !== "GET") await new Promise<void>((resolve) => { (window as any).__releaseMutation = resolve; }); return response; };
        void (window as any).__wb.submitNewRequirement("原草稿", false);
      });
      await c.page.waitForFunction(() => Boolean((window as any).__releaseMutation));
      c.block();
      await c.page.evaluate(() => { const wb = (window as any).__wb; wb.ui.setState({ activeProjectId: "另一个项目", selectedId: null }); wb.setApiProjectScope("另一个项目"); wb.ui.getState().setModal(null); wb.ui.getState().setModal({ kind: "new_req", goal: "新项目草稿" }); (window as any).__releaseMutation(); });
      await c.page.waitForFunction(() => !(window as any).__wb.ui.getState().busy);
      expect(await c.page.evaluate(() => (window as any).__wb.ui.getState().modal.goal)).toBe("新项目草稿");
      expect(await c.page.evaluate(() => (window as any).__wb.queryClient.getQueryData(["requirement", "另一个项目", "REQ-001"]))).toBeUndefined();
    } finally { await c.close(); }
  }, 12000);
});

test("交付在补拉被阻塞时显示已完成，预览独立读取", async () => {
  const c = await controlledPage();
  try {
    c.setResult(accepted); await selectRequirement(c.page, accepted);
    const delivered = deliveredDetail();
    await c.page.evaluate((preview) => {
      const wb = (window as any).__wb;
      wb.queryClient.setQueryData(["delivery", null, "REQ-001"], preview);
      wb.ui.getState().setModal({ kind: "deliver", commitMessage: "完成交付", selectedFiles: ["calc.ts"], note: "", createPr: false, deliveryMode: "local" });
    }, deliveryPreview);
    await c.page.waitForSelector('[data-testid="submit-deliver-btn"]');
    c.setResult(delivered); c.setMutation(() => ({ detail: delivered, summary: projectRequirementSummary(delivered), delivery: { shortHash: "aaaaaaa", files: ["calc.ts"] }, webReloaded: false, restartRecommended: false })); c.block();
    await c.page.click('[data-testid="submit-deliver-btn"]');
    await c.page.waitForFunction(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent?.includes("已完成"));
    expect(c.count()).toBe(1); expect(c.errors).toEqual([]);
  } finally { await c.close(); }
}, 12000);

test("外部变更定向同步，断线重连只补偿一次", async () => {
  const c = await controlledPage();
  try {
    await selectRequirement(c.page);
    await c.page.evaluate(() => {
      const wb = (window as any).__wb;
      wb.queryClient.setQueryData(["requirements", "other", "all"], { items: [], codeSnapshotHash: null });
      const observer = new wb.QueryObserver(wb.queryClient, { queryKey: ["requirements", "other", "all"], queryFn: () => wb.api.listRequirements("other", "all"), staleTime: Infinity });
      (window as any).__stopOther = observer.subscribe(() => {});
    });
    const changed = nextDetail(coding, { title: "来自其他客户端" });
    c.setResult(changed); Object.keys(c.requests).forEach((k) => delete c.requests[k]);
    appendFileSync(join(root, ".workbench/items/REQ-001/spec.md"), "\n外部变更");
    await titleVisible(c.page, changed.state.title);
    expect(Object.keys(c.requests).some((key) => key.includes("project=other"))).toBe(false);
    await c.page.waitForNetworkIdle({ idleTime: 100 }); Object.keys(c.requests).forEach((k) => delete c.requests[k]);
    await c.page.evaluate(() => (window as any).__sockets.find((s: WebSocket) => s.url.includes("role=ui") && s.readyState === WebSocket.OPEN).close());
    await c.page.waitForFunction(() => (window as any).__sockets.filter((s: WebSocket) => s.url.includes("role=ui")).length >= 2, { timeout: 5000 });
    await c.page.waitForNetworkIdle({ idleTime: 150 });
    expect(c.requests["GET /api/requirements?scope=all"]).toBe(1);
    expect(c.requests["GET /api/hub/state?stats=0"]).toBe(1);
    await c.page.evaluate(() => (window as any).__stopOther());
    expect(c.errors).toEqual([]);
  } finally { await c.close(); }
}, 12000);

test("主操作失败保留草稿供重试；被动刷新失败保留内容并支持局部重试", async () => {
  const c = await controlledPage();
  try {
    await selectRequirement(c.page);
    await openCreate(c.page, "失败保留的草稿");
    c.setMutation(() => ({ error: { code: "invalid_input", message: "受控写入失败" } }), 400);
    await c.page.click('[data-testid="save-draft-btn"]');
    await c.page.waitForFunction(() => !(window as any).__wb.ui.getState().busy);
    expect(await c.page.$eval('[data-testid="new-req-goal"]', (el) => (el as HTMLTextAreaElement).value)).toBe("失败保留的草稿");
    const next = nextDetail(coding, { id: "REQ-002", title: "重试创建" });
    c.setResult(next); c.setMutation(() => ({ detail: next, summary: projectRequirementSummary(next) }));
    await c.page.click('[data-testid="save-draft-btn"]'); await titleVisible(c.page, next.state.title);
    expect(c.count()).toBe(2);
    await c.page.waitForNetworkIdle({ idleTime: 100 });
    c.setResult(coding); await selectRequirement(c.page);
    c.failReads(true);
    appendFileSync(join(root, ".workbench/items/REQ-001/spec.md"), "\n触发失败刷新");
    await c.page.waitForSelector('[data-testid="query-refresh-error"]');
    expect(await c.page.evaluate(() => Boolean(document.querySelector('[data-testid="workspace-detail"]')))).toBe(true);
    c.failReads(false);
    for (let i = 0; i < 5 && await c.page.$('[data-testid="query-refresh-error"] button'); i++) {
      await c.page.$eval('[data-testid="query-refresh-error"] button', (button) => (button as HTMLButtonElement).click());
      await c.page.waitForNetworkIdle({ idleTime: 100 });
    }
    await c.page.waitForFunction(() => !document.querySelector('[data-testid="query-refresh-error"]'));
    expect(c.errors).toEqual([]);
  } finally { await c.close(); }
}, 15000);

if (process.env.WORKBENCH_UI_UPDATE_PERF === "1") test("创建、验收、讨论、交付、设置各五次同条件性能采样", async () => {
  const baselineCommit = "de76a34ad374088dd2b352d2e018ba17ff47b1b1";
  const baselineDir = mkdtempSync(join(tmpdir(), "wb-ui-baseline-")); dirs.push(baselineDir);
  execFileSync("tar", ["-x", "-C", baselineDir], { input: execFileSync("git", ["archive", baselineCommit, "src"], { maxBuffer: 30 * 1024 * 1024 }) });
  symlinkSync(resolve("node_modules"), join(baselineDir, "node_modules"), "dir");
  mkdirSync(join(baselineDir, "tests/helpers"), { recursive: true });
  const baselineEntry = join(baselineDir, "tests/helpers/ui_update_browser_entry.ts");
  writeFileSync(baselineEntry, readFileSync("tests/helpers/ui_update_browser_entry.ts"));
  const built = await Bun.build({ entrypoints: [baselineEntry], target: "browser", format: "esm", define: { __WORKBENCH_BUILD_COMMIT__: '"基线"', __WORKBENCH_BUILD_TIME__: '"基线"' } });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const baselineBundle = await built.outputs[0]!.text();
  for (const [phase, js] of [["优化前", baselineBundle], ["优化后", bundle]]) {
    for (const action of ["创建", "验收", "讨论", "交付", "设置"]) {
      const c = await controlledPage(js);
      try {
        for (let i = 0; i < 5; i++) {
          const initial = action === "交付" ? accepted : coding;
          c.delay(0); c.setResult(initial); c.setThread(thread); c.setProject(getProjectStatus(root).project!);
          await c.page.evaluate(({ initial, thread, preview }) => {
            const wb = (window as any).__wb;
            wb.ui.setState({ selectedId: initial.state.id, workspaceTab: "spec", modal: null, busy: false, drawerOpen: false, activeProjectId: null, query: "", scope: "active" });
            wb.queryClient.setQueryData(["requirement", null, initial.state.id], { detail: initial, codeSnapshotHash: null, sandbox: null });
            wb.queryClient.setQueryData(["requirements", null, "all"], { items: [], codeSnapshotHash: null });
            wb.queryClient.setQueryData(["thread", null, thread.id], { thread });
            wb.queryClient.setQueryData(["threads", null], { threads: [{ id: thread.id, title: thread.title, createdAt: thread.createdAt, updatedAt: thread.updatedAt, messageCount: 0, relatedReqIds: [], pendingActionCount: 0 }] });
            wb.queryClient.setQueryData(["delivery", null, initial.state.id], preview);
          }, { initial, thread, preview: deliveryPreview });
          await c.page.waitForNetworkIdle({ idleTime: 80 });
          let title = "";
          let button = "";
          if (action === "创建") {
            const next = nextDetail(coding, { id: `REQ-${String(i + 2).padStart(3, "0")}`, title: `采样创建${i}`, stage: "planning" }); title = next.state.title;
            await openCreate(c.page, title); c.setResult(next); c.setMutation(() => ({ detail: next, summary: projectRequirementSummary(next) })); button = '[data-testid="save-draft-btn"]';
          } else if (action === "验收") {
            c.setResult(accepted); c.setMutation(() => ({ detail: accepted, summary: projectRequirementSummary(accepted) }));
            await c.page.evaluate(() => (window as any).__wb.ui.getState().setModal({ kind: "accept", reason: "通过" })); button = '[data-testid="acceptance-exit-accept-btn"]';
          } else if (action === "讨论") {
            const next = { ...thread, revision: thread.revision + i + 1, title: `采样讨论${i}`, updatedAt: thread.updatedAt + i + 1 }; title = next.title;
            c.setThread(next); c.setMutation(() => ({ thread: next, threadSummary: computeThreadSummary(next) }));
            await c.page.evaluate((id) => { const wb = (window as any).__wb; wb.ui.getState().setActiveThreadId(null, id); wb.ui.getState().setDrawerOpen(true); wb.ui.getState().setDrawerTab("discuss"); }, thread.id);
            await c.page.waitForSelector('[data-testid="thread-bar"]');
          } else if (action === "交付") {
            const delivered = deliveredDetail(); c.setResult(delivered); c.setMutation(() => ({ detail: delivered, summary: projectRequirementSummary(delivered), delivery: { shortHash: "aaaaaaa", files: ["calc.ts"] }, webReloaded: false, restartRecommended: false }));
            await c.page.evaluate(() => (window as any).__wb.ui.getState().setModal({ kind: "deliver", commitMessage: "完成交付", selectedFiles: ["calc.ts"], note: "", createPr: false, deliveryMode: "local" })); button = '[data-testid="submit-deliver-btn"]';
          } else {
            const project = { ...getProjectStatus(root).project!, outputLanguage: i % 2 ? "en" as const : "zh-CN" as const };
            c.setProject(project); c.setMutation(() => ({ project }));
            await c.page.evaluate((lang) => (window as any).__wb.ui.getState().setModal({ kind: "routing", tab: "project", projLangDraft: lang }), project.outputLanguage);
            button = phase === "优化前" ? '[data-testid="save-project-btn"]' : '[data-testid="save-settings-btn"]';
          }
          if (button) await c.page.waitForSelector(button);
          await c.page.waitForNetworkIdle({ idleTime: 80 });
          Object.keys(c.requests).forEach((k) => delete c.requests[k]); c.delay(180);
          await c.page.evaluate(({ action, title }) => {
            const timing = { clickedAt: 0, responseAt: 0, visibleAt: 0, followupAt: 0 };
            (window as any).__timing = timing;
            const original = window.fetch;
            (window as any).__restoreFetch = () => { window.fetch = original; };
            (window as any).fetch = async (...args: Parameters<typeof fetch>) => {
              const response = await original(...args);
              const parse = response.json.bind(response);
              response.json = async () => { const value = await parse(); if ((args[1]?.method ?? "GET") === "GET") timing.followupAt = performance.now(); else timing.responseAt = performance.now(); return value; };
              return response;
            };
            const observer = new MutationObserver(() => {
              const visible = action === "创建" ? document.querySelector(".sb-req-scroll")?.textContent?.includes(title)
                : action === "验收" ? Boolean(document.querySelector('[data-testid="ws-completion-badge"]'))
                : action === "交付" ? document.querySelector('[data-testid="ws-completion-badge"]')?.textContent?.includes("已完成")
                : action === "讨论" ? document.querySelector('[data-testid="thread-bar"]')?.textContent?.includes(title)
                : (window as any).__wb.ui.getState().modal === null;
              if (timing.clickedAt && visible && !timing.visibleAt) { timing.visibleAt = performance.now(); observer.disconnect(); }
            });
            observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
          }, { action, title });
          await c.page.evaluate(({ action, title, button, threadId }) => {
            (window as any).__timing.clickedAt = performance.now();
            if (action === "讨论") void (window as any).__wb.renameProjectThread(threadId, title);
            else (document.querySelector(button) as HTMLButtonElement).click();
          }, { action, title, button, threadId: thread.id });
          await c.page.waitForFunction(() => (window as any).__timing.visibleAt > 0, { timeout: 5000 });
          await c.page.waitForNetworkIdle({ idleTime: 250, timeout: 5000 });
          const timing = await c.page.evaluate(() => { (window as any).__restoreFetch(); return (window as any).__timing; });
          expect(timing.responseAt).toBeGreaterThan(timing.clickedAt);
          samples.push({ action, phase, clickToResponseMs: timing.responseAt - timing.clickedAt, responseToVisibleMs: timing.visibleAt - timing.responseAt, followupDoneMs: timing.followupAt ? timing.followupAt - timing.clickedAt : 0, requests: { ...c.requests } });
        }
      } finally { await c.close(); }
    }
  }
  const gitMs: number[] = [];
  const readMs: number[] = [];
  for (let i = 0; i < 5; i++) {
    let started = performance.now(); await observeGitSnapshot(root); gitMs.push(performance.now() - started);
    started = performance.now(); getRequirement(root, "REQ-001"); readMs.push(performance.now() - started);
  }
  const githubMs: number[] = [];
  const acceptedRequestMs: number[] = [];
  const profileRoot = initGitRepoIn(dirs);
  await initProject(profileRoot, { name: "同步分段采样", privacyMode: "local" });
  const handle = createProjectApiHandler({
    executor: new HubExecutor({ initialHarnesses: [] }), broadcastUi: () => {}, ensureWatcherFor: () => {},
    getHubOutputLanguage: () => "zh-CN", reloadWebBundle: async () => ({ reloaded: false }),
    githubDeps: { whichGh: () => "/mock/gh", runGh: async () => {
      const started = performance.now(); await new Promise((resolve) => setTimeout(resolve, 25)); githubMs.push(performance.now() - started);
      return { code: 0, stdout: "", stderr: "" };
    } },
  });
  for (let i = 0; i < 5; i++) {
    const detail = await createRequirement(profileRoot, { goal: "同步耗时定位", criteria: [{ id: "AC-1", description: "通过", required: true, command: "echo ok" }] });
    await propose(profileRoot, detail.state.id, { designMarkdown: "# 分段采样" });
    const snapshot = await observeGitSnapshot(profileRoot);
    await approveDesign(profileRoot, detail.state.id, { baseline: snapshot });
    await runVerification(profileRoot, detail.state.id, { command: "echo ok", criterionIds: ["AC-1"] });
    await linkRequirementGitHubIssue(profileRoot, detail.state.id, { repo: "example/repo", issue: { number: i + 1, title: "同步测试", url: `https://github.com/example/repo/issues/${i + 1}`, state: "open", lastSyncedAt: Date.now() }, currentCodeSnapshotHash: snapshot!.fingerprint });
    const url = new URL(`http://localhost/api/requirements/${detail.state.id}/accept`);
    const started = performance.now();
    const response = await handle(new Request(url, { method: "POST", body: "{}" }), url, profileRoot);
    acceptedRequestMs.push(performance.now() - started);
    expect(response?.ok).toBe(true);
    expect((await response!.json() as any).githubSyncWarning).toBeUndefined();
  }
  expect(githubMs).toHaveLength(5);
  const report = { baselineCommit, conditions: { browser: browserEnv?.chromePath, requirements: 1, sandbox: false, cache: "已加载缓存，每次操作重置至同一初态", git: "临时仓库，干净主干", network: "本机回环；所有后续 GET 人工延迟 180ms；主操作采用相同受控响应", github: "未配置，主样本不调用外部服务", frontend: "两组均使用各自真实前端及组件，服务端响应包含相同字段" }, samples, isolatedServerCosts: { gitSnapshotMs: gitMs, requirementReadMs: readMs, githubSyncMs: githubMs, acceptedRequestMs, githubCondition: "独立临时仓库，真实验收处理器，GitHub 命令替身延迟 25ms，不访问外网；验证同步在响应前完成" } };
  const output = process.env.WORKBENCH_UI_UPDATE_SAMPLES;
  if (output) { mkdirSync(resolve(output, ".."), { recursive: true }); writeFileSync(output, JSON.stringify(report, null, 2) + "\n"); }
  console.log("性能采样完成", { 样本数: samples.length, 输出: output ?? "未写盘" });
  expect(samples).toHaveLength(50);
}, 120000);
