import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { approveDesign, createRequirement, initProject, propose } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  HAS_BROWSER,
  initGitRepoIn,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const executors: HubExecutor[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function writeExecScript(dir: string, filename: string, jsBody: string): string {
  const jsPath = path.join(dir, `${filename}.js`);
  const shPath = path.join(dir, filename);
  fs.writeFileSync(jsPath, jsBody, "utf8");
  fs.writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

function makeHarness(id: HarnessInfo["id"], executable: string, model: string): HarnessInfo {
  return {
    id,
    label: id,
    subscription: "Test",
    installed: true,
    executable,
    models: [{ id: model, label: model, tier: "balanced", source: "detected" }],
    defaultModel: model,
    detectedAt: Date.now(),
  };
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 20_000);

afterEach(async () => {
  const activeExecutors = executors.splice(0);
  for (const executor of activeExecutors) executor.stopAllRuns();
  try {
    // 取消进程后仍需等待异步落盘结束，再删除项目夹具，避免掩盖原始失败。
    const deadline = Date.now() + 5000;
    while (activeExecutors.some((executor) => executor.getActiveRuns().length > 0) && Date.now() < deadline) {
      await delay(20);
    }
    expect(activeExecutors.every((executor) => executor.getActiveRuns().length === 0)).toBe(true);
  } finally {
    cleanupE2eResources(servers, tempDirs, origHubDir);
  }
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

suite("REQ-051: Interactive Approval Flow Browser E2E", () => {
  test("inline non-blocking card, sidebar/req badges, reload recovery, allow_once/allow_for_run/deny closure, 409 sync, and cancel cleanup", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-approval-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repoA = initGitRepoIn(tempDirs);
    const repoB = initGitRepoIn(tempDirs);

    const routing = buildInitialProjectRouting([makeHarness("codex", "codex", "gpt-approval")]);
    routing.defaultLead = { primary: { harness: "codex", model: "gpt-approval" }, fallbacks: [] };
    routing.reviewer = { primary: { harness: "codex", model: "gpt-approval" }, fallbacks: [] };
    routing.sotaLead = { primary: { harness: "codex", model: "gpt-approval" }, fallbacks: [] };

    await initProject(repoA, { name: "AlphaProj", privacyMode: "local", routing });
    await initProject(repoB, { name: "BetaProj", privacyMode: "local", routing });

    await createRequirement(repoA, { goal: "验证审批卡片与左栏红点" });
    await propose(repoA, "REQ-001", {
      title: "验证审批卡片与左栏红点",
      specMarkdown: "# Spec\n需要测试非遮挡审批卡片。\n",
      designMarkdown: "# Design\n方案正文区域。\n",
      criteria: [{ id: "AC-1", description: "人工视觉确认", required: true, kind: "manual" }],
    });
    await approveDesign(repoA, "REQ-001", {});

    const regA = registerHubProject(repoA, { name: "AlphaProj", activate: true });
    registerHubProject(repoB, { name: "BetaProj", activate: false });

    const decisionsLog = path.join(hubDir, "decisions.json");
    const modeFlag = path.join(hubDir, "mode.txt");
    fs.writeFileSync(modeFlag, "full_flow", "utf8");

    const mockCodex = writeExecScript(
      hubDir,
      "mock-codex-approval-e2e.sh",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const log = [];
      const persist = () => fs.writeFileSync(${JSON.stringify(decisionsLog)}, JSON.stringify(log));
      const mode = fs.readFileSync(${JSON.stringify(modeFlag)}, "utf8").trim();

      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        // 模拟 Codex 对运行内审批钩子的加载状态。
        if (msg.params?.config?.hooks) globalThis.__approvalHooks = msg.params.config.hooks;
        if (msg.method === "hooks/list") {
          const h = globalThis.__approvalHooks;
          const state = Object.values(h?.state || {})[0];
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ hooks: [{
            command: h?.PreToolUse[0].hooks[0].command, enabled: true,
            trustStatus: "trusted", currentHash: state?.trusted_hash,
          }] }] } }) + "\\n");
          return;
        }

        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-apr-" + mode } } });
        } else if (msg.method === "turn/start") {
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-apr-" + mode } } });
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-apr-" + mode, turn: { id: "turn-apr-" + mode } } });
          if (mode === "full_flow") {
            send({
              jsonrpc: "2.0",
              id: 101,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "thr-apr-full_flow", turnId: "turn-apr-full_flow", itemId: "c-101", command: "rm -rf ./tmp-1" },
            });
          } else {
            send({
              jsonrpc: "2.0",
              id: 201,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "thr-apr-cancel", turnId: "turn-apr-cancel", itemId: "c-201", command: "rm -rf ./tmp-cancel-1" },
            });
          }
        } else if (msg.method === "turn/steer") {
          fs.writeFileSync(${JSON.stringify(decisionsLog + ".reason")}, msg.params.input[0].text);
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (!msg.method && msg.id === 101) {
          log.push({ step: 1, decision: msg.result && msg.result.decision });
          persist();
          // Step 2: 再次触发 rm -rf，用户点「本次运行允许同类」
          send({
            jsonrpc: "2.0",
            id: 102,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr-apr-full_flow", turnId: "turn-apr-full_flow", itemId: "c-102", command: "rm -rf ./tmp-2" },
          });
        } else if (!msg.method && msg.id === 102) {
          log.push({ step: 2, decision: msg.result && msg.result.decision });
          persist();
          // Step 3: 同类 rm -rf，应由 Hub 内存 allow_for_run 零弹窗自动放行
          send({
            jsonrpc: "2.0",
            id: 103,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr-apr-full_flow", turnId: "turn-apr-full_flow", itemId: "c-103", command: "rm -rf ./tmp-3" },
          });
        } else if (!msg.method && msg.id === 103) {
          log.push({ step: 3, decision: msg.result && msg.result.decision });
          persist();
          // Step 4: 不同高危规则 git reset --hard，用户填写理由并拒绝
          send({
            jsonrpc: "2.0",
            id: 104,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr-apr-full_flow", turnId: "turn-apr-full_flow", itemId: "c-104", command: "git reset --hard HEAD" },
          });
        } else if (!msg.method && msg.id === 104) {
          log.push({ step: 4, decision: msg.result && msg.result.decision });
          persist();
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: { threadId: "thr-apr-full_flow", turnId: "turn-apr-full_flow", item: { id: "m-end", type: "agentMessage", text: "审批闭环完成" } },
          });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-apr-full_flow", turn: { id: "turn-apr-full_flow", status: "completed" } } });
        } else if (!msg.method && msg.id === 201) {
          // 收到 201 决议后再发 202，保持挂起等待取消任务清场
          send({
            jsonrpc: "2.0",
            id: 202,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr-apr-cancel", turnId: "turn-apr-cancel", itemId: "c-202", command: "git checkout -- ." },
          });
        }
      });
      `,
    );

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", mockCodex, "gpt-approval")],
    });
    executors.push(executor);

    const server = await startWorkbenchServer({
      root: repoA,
      port: 0,
      hubMode: true,
      writeDiscovery: false,
      executor,
    });
    servers.push(server);

    const page = await browser!.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    try {
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="req-row-REQ-001"]', 8000);
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8000 });

      // 启动第一轮 implement 任务
      let finishedFirst = false;
      const unsub = executor.subscribe((ev) => {
        if (ev.type === "agent.run.finished") finishedFirst = true;
      });
      const run1 = await executor.startRun({
        root: repoA,
        requirementId: "REQ-001",
        action: "implement",
        harness: "codex",
        model: "gpt-approval",
      });

      // 1. 验证顶部横幅按钮、左栏项目红点、需求行红点全部实时出现
      await page.waitForSelector('[data-testid="banner-approval-btn"]', { timeout: 8000 });
      await page.waitForSelector(`[data-testid="hub-project-approval-badge-${regA.project.id}"]`, { timeout: 8000 });
      await page.waitForSelector('[data-testid="req-approval-badge-REQ-001"]', { timeout: 8000 });

      const projBadgeText = await page.evaluate(
        (pid: string) => document.querySelector(`[data-testid="hub-project-approval-badge-${pid}"]`)?.textContent?.trim(),
        regA.project.id,
      );
      expect(projBadgeText).toBe("1");

      // 点击顶部横幅按钮一键定位到右侧控制台审批卡片
      await clickReady(page, '[data-testid="banner-approval-btn"]');
      // 卡片挂载早于抽屉展开完成，等待稳定位置后再进行真实鼠标交互。
      await page.waitForSelector('[data-testid="right-drawer"].open', { timeout: 8000 });
      await page.waitForSelector('[data-testid="approval-inline-card"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="drawer-console-approval-badge"]', { timeout: 8000 });

      // 验证非遮挡特性：无模态遮罩拦截，用户在审批卡片可见时仍可直接点击主工作区代码差异/规范 Tab
      await clickReady(page, '[data-testid="tab-diff"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="tab-diff"]')?.getAttribute("aria-selected") === "true",
        { timeout: 5000 },
      );
      await clickReady(page, '[data-testid="tab-spec"]');
      // 审批卡片依然存在且可交互
      const cardCommand1 = await page.evaluate(
        () => document.querySelector('[data-testid="approval-inline-card"]')?.textContent ?? "",
      );
      expect(cardCommand1).toContain("rm -rf ./tmp-1");

      // 2. 刷新页面后自动恢复待审批卡片与左栏红点
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="hub-project-approval-badge-${regA.project.id}"]`, { timeout: 8000 });
      await clickReady(page, '[data-testid="req-row-REQ-001"]', 8000);
      await page.waitForSelector('[data-testid="banner-approval-btn"]', { timeout: 8000 });
      await clickReady(page, '[data-testid="banner-approval-btn"]');
      // 卡片挂载早于抽屉展开完成，等待稳定位置后再进行真实鼠标交互。
      await page.waitForSelector('[data-testid="right-drawer"].open', { timeout: 8000 });
      await page.waitForSelector('[data-testid="approval-inline-card"]', { timeout: 8000 });

      // 3. Step 1: 点「仅本次允许」
      await clickReady(page, '[data-testid="approval-allow-once-btn"]');

      // 4. Step 2: 等待第二张卡片 (rm -rf ./tmp-2)，点「本次运行允许同类」
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="approval-inline-card"]')?.textContent ?? "").includes("rm -rf ./tmp-2"),
        { timeout: 8000 },
      );
      await clickReady(page, '[data-testid="approval-allow-for-run-btn"]');

      // 5. Step 3 (rm -rf ./tmp-3) 零弹窗自动放行，下一张出现的卡片应直接是 Step 4 (git reset --hard HEAD)
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="approval-inline-card"]')?.textContent ?? "").includes("git reset --hard HEAD"),
        { timeout: 8000 },
      );
      await page.type('[data-testid="approval-reason-input"]', "禁止重置代码库历史");
      await clickReady(page, '[data-testid="approval-deny-btn"]');

      // 等待第一轮结束，卡片与红点清零
      await page.waitForFunction(
        (pid: unknown) =>
          !document.querySelector('[data-testid="approval-inline-card"]') &&
          !document.querySelector(`[data-testid="hub-project-approval-badge-${String(pid)}"]`) &&
          !document.querySelector('[data-testid="req-approval-badge-REQ-001"]'),
        { timeout: 8000 },
        regA.project.id,
      );

      const deadline1 = Date.now() + 8000;
      while (!finishedFirst && Date.now() < deadline1) {
        await delay(20);
      }
      unsub();
      expect(finishedFirst).toBe(true);

      const decisions = JSON.parse(fs.readFileSync(decisionsLog, "utf8")) as Array<{ step: number; decision: string }>;
      expect(decisions).toEqual([
        { step: 1, decision: "accept" },
        { step: 2, decision: "accept" },
        { step: 3, decision: "accept" },
        { step: 4, decision: "decline" },
      ]);
      expect(fs.readFileSync(decisionsLog + ".reason", "utf8")).toContain("禁止重置代码库历史");
      expect(run1.run.id).toBeTruthy();

      // 6. 第二轮：验证多端 409 冲突自动刷新消卡 + 取消任务自动清场
      fs.writeFileSync(modeFlag, "cancel_flow", "utf8");
      const run2 = await executor.startRun({
        root: repoA,
        requirementId: "REQ-001",
        action: "implement",
        harness: "codex",
        model: "gpt-approval",
      });

      await page.waitForFunction(
        () => (document.querySelector('[data-testid="approval-inline-card"]')?.textContent ?? "").includes("rm -rf ./tmp-cancel-1"),
        { timeout: 8000 },
      );
      const apr1Id = await page.evaluate(
        () => document.querySelector('[data-testid="approval-inline-card"]')?.getAttribute("data-approval-id") ?? "",
      );
      expect(apr1Id).toBeTruthy();

      // 通过另一端 HTTP 先行审批该条目，模拟并发冲突并确认 HTTP 409
      const peerRes = await fetch(
        `${server.url}/api/runs/${encodeURIComponent(run2.run.id)}/approvals/${encodeURIComponent(apr1Id)}?project=${encodeURIComponent(regA.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "allow_once" }),
        },
      );
      expect(peerRes.status).toBe(200);
      const conflictRes = await fetch(
        `${server.url}/api/runs/${encodeURIComponent(run2.run.id)}/approvals/${encodeURIComponent(apr1Id)}?project=${encodeURIComponent(regA.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "deny" }),
        },
      );
      expect(conflictRes.status).toBe(409);

      // 等待第二条审批 (git checkout -- .) 出现，验证取消任务自动清场
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="approval-inline-card"]')?.textContent ?? "").includes("git checkout -- ."),
        { timeout: 8000 },
      );
      await page.waitForSelector(`[data-testid="hub-project-approval-badge-${regA.project.id}"]`, { timeout: 5000 });

      // 点击停止按钮取消运行
      let finishedSecond = false;
      const unsub2 = executor.subscribe((ev) => {
        if (ev.type === "agent.run.finished" && ev.runId === run2.run.id) finishedSecond = true;
      });
      await clickReady(page, '[data-testid="workspace-stop-run-btn"]');

      // 卡片、横幅审批按钮、左栏红点与需求红点必须立即清场，不留僵尸卡片
      await page.waitForFunction(
        (pid: unknown) =>
          !document.querySelector('[data-testid="approval-inline-card"]') &&
          !document.querySelector('[data-testid="banner-approval-btn"]') &&
          !document.querySelector(`[data-testid="hub-project-approval-badge-${String(pid)}"]`) &&
          !document.querySelector('[data-testid="req-approval-badge-REQ-001"]'),
        { timeout: 8000 },
        regA.project.id,
      );
      const deadline2 = Date.now() + 8000;
      while (!finishedSecond && Date.now() < deadline2) {
        await delay(20);
      }
      unsub2();
      expect(finishedSecond).toBe(true);
    } catch (error) {
      console.error("审批浏览器失败现场", JSON.stringify({
        pending: executor.listPendingApprovals(),
        decisions: fs.existsSync(decisionsLog) ? fs.readFileSync(decisionsLog, "utf8") : null,
        page: await page.evaluate(() => ({
          cards: [...document.querySelectorAll('[data-testid="approval-inline-card"]')].map((el) => el.textContent),
          drawer: document.querySelector('[data-testid="right-drawer"]')?.className,
          buttons: [...document.querySelectorAll('[data-testid="approval-allow-once-btn"]')].map((el) => ({
            disabled: el.hasAttribute("disabled"), rect: el.getBoundingClientRect().toJSON(),
          })),
        })),
      }));
      throw error;
    } finally {
      await page.close();
    }
  }, 45_000);
});
