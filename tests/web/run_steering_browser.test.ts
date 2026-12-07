import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequirement, initProject, propose } from "../../src/core/engine.ts";
import { getProjectThread, listProjectThreads } from "../../src/core/threads.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  controlledRunScript,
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

async function waitForFile(filePath: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await delay(15);
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 20_000);

afterEach(() => {
  while (executors.length > 0) executors.pop()!.stopAllRuns();
  cleanupE2eResources(servers, tempDirs, origHubDir);
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

suite("REQ-050: Running Steering Dual-Entry Browser E2E", () => {
  test("console bottom steer bar, top banner quick focus, trace steer bubble across reload, thread composer steer, and 409 draft preservation", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-steer-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);

    const codexReady = path.join(hubDir, "codex-ready");
    const codexFinish = path.join(hubDir, "codex-finish");
    const codexRejectSteer = path.join(hubDir, "codex-reject");

    const mockCodex = writeExecScript(
      hubDir,
      "mock-codex-e2e.sh",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      let completed = false;
      let steered = [];
      const finish = () => {
        if (completed) return;
        completed = true;
        const reply = steered.length ? "已按引导完成：" + steered.join(" / ") : "默认完成";
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-e2e-1", turnId: "turn-e2e-1", itemId: "m-final", delta: reply } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-e2e-1", turnId: "turn-e2e-1", item: { id: "m-final", type: "agentMessage", text: reply } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-e2e-1", turn: { id: "turn-e2e-1", status: "completed" } } });
      };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        // 模拟 Codex 对运行内审批钩子的加载状态。
        if (msg.params?.config?.hooks) globalThis.__approvalHooks = msg.params.config.hooks;
        if (msg.method === "hooks/list") {
          const h = globalThis.__approvalHooks;
          const state = Object.values(h?.state || {})[0];
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              data: [
                {
                  hooks: [
                    {
                      command: h?.PreToolUse?.[0]?.hooks?.[0]?.command,
                      enabled: true,
                      trustStatus: "trusted",
                      currentHash: state?.trusted_hash,
                    },
                  ],
                },
              ],
            },
          });
          return;
        }
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {} });
        else if (msg.method === "thread/start" || msg.method === "thread/resume") {
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-e2e-1" } } });
        } else if (msg.method === "turn/start") {
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-e2e-1" } } });
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-e2e-1", turn: { id: "turn-e2e-1" } } });
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-e2e-1", turnId: "turn-e2e-1", itemId: "m-init", delta: "正在起草初始设计…" } });
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-e2e-1", turnId: "turn-e2e-1", item: { id: "m-init", type: "agentMessage", text: "正在起草初始设计…" } } });
          fs.writeFileSync(${JSON.stringify(codexReady)}, "1");
          const iv = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(codexFinish)})) {
              clearInterval(iv);
              finish();
            }
          }, 25);
        } else if (msg.method === "turn/steer") {
          if (fs.existsSync(${JSON.stringify(codexRejectSteer)})) {
            if (fs.readFileSync(${JSON.stringify(codexRejectSteer)}, "utf8") === "finish") finish();
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "turn already completed" } });
            return;
          }
          const text = msg.params?.input?.[0]?.text || "";
          steered.push(text);
          send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn-e2e-1" } });
        }
      });
      `,
    );

    const acpReady = path.join(hubDir, "acp-ready");
    const acpFinish = path.join(hubDir, "acp-finish");
    const mockAcp = writeExecScript(
      hubDir,
      "mock-acp-e2e.sh",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      let activeId = null;
      let round = 0;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === "session/new" || msg.method === "session/resume") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses-e2e-acp", configOptions: [] } });
        } else if (msg.method === "session/set_config_option") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          round += 1;
          activeId = msg.id;
          const promptText = msg.params?.prompt?.[0]?.text || "";
          if (round === 1) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses-e2e-acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一段话题分析" } } } });
            fs.writeFileSync(${JSON.stringify(acpReady)}, "1");
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses-e2e-acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已按话题引导续答：" + promptText } } } });
            const iv = setInterval(() => {
              if (fs.existsSync(${JSON.stringify(acpFinish)})) {
                clearInterval(iv);
                send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
              }
            }, 25);
          }
        } else if (msg.method === "session/cancel") {
          if (activeId !== null) {
            const id = activeId;
            activeId = null;
            send({ jsonrpc: "2.0", id, error: { code: -32800, message: "cancelled" } });
          }
        }
      });
      `,
    );

    await initProject(repo, {
      name: "SteerE2E",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "opencode", model: "acp-e2e" }, fallbacks: [] },
        sotaLead: { primary: { harness: "codex", model: "gpt-e2e" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-e2e" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    registerHubProject(repo, { name: "SteerE2E", activate: true });
    await createRequirement(repo, {
      goal: "验证控制台吸底引导条与话题运行中引导",
      criteria: [{ id: "AC-1", description: "基础验证", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", {
      designMarkdown: "# 初始设计\n\n## 人类速览\n- 初始方案\n",
      actor: "agent",
    });

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("codex", mockCodex, "gpt-e2e"),
        makeHarness("opencode", mockAcp, "acp-e2e"),
      ],
    });
    executors.push(executor);

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    servers.push(server);

    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.setViewport({ width: 1440, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8000 });

      // 1. Start a requirement design run via API -> composer becomes steerable directly with NO redundant banner-steer-btn
      const startRes = await fetch(`${server.url}/api/requirements/REQ-001/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "design", harness: "codex", model: "gpt-e2e" }),
      });
      expect(startRes.status).toBe(202);
      await waitForFile(codexReady);

      await page.waitForSelector('[data-testid="live-agent-banner"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="steer-ask-btn"]', { timeout: 8000 });
      const taskSteerUi = await page.evaluate(() => {
        const steerBtn = document.querySelector('[data-testid="steer-ask-btn"]') as HTMLButtonElement | null;
        const attachBtn = document.querySelector('[data-testid="composer-attach-btn"]') as HTMLButtonElement | null;
        return {
          hasBannerSteer: Boolean(document.querySelector('[data-testid="banner-steer-btn"]')),
          steerText: steerBtn?.textContent?.trim() ?? "",
          steerDisabledWhenEmpty: Boolean(steerBtn?.disabled),
          attachDisabled: Boolean(attachBtn?.disabled),
        };
      });
      expect(taskSteerUi).toEqual({
        hasBannerSteer: false,
        steerText: "",
        steerDisabledWhenEmpty: true,
        attachDisabled: true,
      });

      // 2. Send a valid steer from unified composer -> input clears & trace-user-steer bubble renders live in RunTrackItem
      await page.type("#discuss-input", "控制台实时纠偏：补齐边界说明");
      await clickReady(page, '[data-testid="steer-ask-btn"]');

      await page.waitForFunction(
        () => {
          const inp = document.querySelector("#discuss-input") as HTMLTextAreaElement | null;
          const bubble = document.querySelector('[data-testid="trace-user-steer"]');
          return Boolean(
            inp &&
              inp.value === "" &&
              bubble &&
              bubble.getAttribute("data-steer-mode") === "native_mid_turn" &&
              bubble.textContent?.includes("控制台实时纠偏：补齐边界说明"),
          );
        },
        { timeout: 8000 },
      );

      // 3. Simulate 409 revision_conflict -> draft MUST be preserved and error toast shown
      fs.writeFileSync(codexRejectSteer, "1");
      await page.type("#discuss-input", "冲突时必须保留的草稿文本");
      await clickReady(page, '[data-testid="steer-ask-btn"]');

      await page.waitForFunction(
        () => {
          const inp = document.querySelector("#discuss-input") as HTMLTextAreaElement | null;
          const toastText = document.body.textContent ?? "";
          return Boolean(
            inp &&
              inp.value === "冲突时必须保留的草稿文本" &&
              (toastText.includes("未注入") || toastText.includes("已结束") || toastText.includes("not")),
          );
        },
        { timeout: 8000 },
      );

      // F-1：请求在途时真实结束回合，草稿原样保留在统一输入框并可直接作为普通消息发出。
      fs.writeFileSync(codexRejectSteer, "finish");
      await clickReady(page, '[data-testid="steer-ask-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="live-agent-banner"]'),
        { timeout: 8000 },
      );
      expect(await page.evaluate(() => (document.querySelector("#discuss-input") as HTMLTextAreaElement).value)).toBe(
        "冲突时必须保留的草稿文本",
      );
      await page.type("#discuss-input", "，补充说明");
      const restoredDraft = "冲突时必须保留的草稿文本，补充说明";
      expect(await page.evaluate(() => (document.querySelector("#discuss-input") as HTMLTextAreaElement).value)).toBe(
        restoredDraft,
      );
      await clickReady(page, '[data-testid="run-ask-btn"]');
      await waitForFile(acpReady);
      const sentThread = getProjectThread(repo, listProjectThreads(repo)[0]!.id);
      expect(sentThread.messages.some((m) => m.actor === "human" && m.message === restoredDraft && m.source !== "steer")).toBe(true);

      // 刷新后，展开历史 RunTrack 仍可从持久化 Trace 回放已接受引导。
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8000 });
      await page.waitForSelector('.run-track-summary', { timeout: 8000 });
      await clickReady(page, '.run-track-summary');
      await page.waitForFunction(
        () => {
          const bubble = document.querySelector('[data-testid="trace-user-steer"]');
          return Boolean(bubble && bubble.textContent?.includes("控制台实时纠偏：补齐边界说明"));
        },
        { timeout: 8000 },
      );

      // 4. Project thread steering: when input is empty, only stop-ask-btn is shown (no redundant steer button);
      // typing text switches stop-ask-btn into icon-only steer-ask-btn, and clearing restores stop-ask-btn.
      await page.waitForSelector("#discuss-input", { timeout: 5000 });
      await page.waitForSelector('[data-testid="stop-ask-btn"]', { timeout: 8000 });
      const emptyStreamUi = await page.evaluate(() => {
        const attachBtn = document.querySelector('[data-testid="composer-attach-btn"]') as HTMLButtonElement | null;
        return {
          hasStopBtn: Boolean(document.querySelector('[data-testid="stop-ask-btn"]')),
          hasSteerBtn: Boolean(document.querySelector('[data-testid="steer-ask-btn"]')),
          attachDisabled: Boolean(attachBtn?.disabled),
        };
      });
      expect(emptyStreamUi).toEqual({
        hasStopBtn: true,
        hasSteerBtn: false,
        attachDisabled: true,
      });

      // F-5：等待真实成功响应期间继续输入，响应只能清理未被编辑的提交稿。
      await page.evaluate(() => {
        const gate = window as typeof window & {
          releaseSteerResponse?: () => void;
          steerResponseStatus?: number;
          submittedSteerText?: string;
        };
        const originalFetch = window.fetch.bind(window);
        const released = new Promise<void>((resolve) => { gate.releaseSteerResponse = resolve; });
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await originalFetch(input, init);
          const pathname = new URL(String(input), window.location.href).pathname;
          if (pathname.includes("/project/threads/") && pathname.endsWith("/steer")) {
            gate.submittedSteerText = JSON.parse(String(init?.body)).text;
            gate.steerResponseStatus = response.status;
            await released;
            window.fetch = originalFetch;
          }
          return response;
        }) as typeof window.fetch;
      });
      await page.type("#discuss-input", "话题实时引导：聚焦性能指标");
      await page.waitForSelector('[data-testid="steer-ask-btn"]', { timeout: 5000 });
      const typedStreamUi = await page.evaluate(() => ({
        hasStopBtn: Boolean(document.querySelector('[data-testid="stop-ask-btn"]')),
        hasSteerBtn: Boolean(document.querySelector('[data-testid="steer-ask-btn"]')),
        steerText: document.querySelector('[data-testid="steer-ask-btn"]')?.textContent?.trim() ?? "",
      }));
      expect(typedStreamUi).toEqual({
        hasStopBtn: false,
        hasSteerBtn: true,
        steerText: "",
      });
      await clickReady(page, '[data-testid="steer-ask-btn"]');
      await page.waitForFunction(
        () => (window as typeof window & { steerResponseStatus?: number }).steerResponseStatus === 200,
        { timeout: 8000 },
      );
      await page.type("#discuss-input", "，以及尚未发送的新草稿");
      expect(await page.evaluate(() => (window as typeof window & { submittedSteerText?: string }).submittedSteerText))
        .toBe("话题实时引导：聚焦性能指标");
      await page.evaluate(() => (window as typeof window & { releaseSteerResponse?: () => void }).releaseSteerResponse?.());
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="steer-ask-btn"] .spin'),
        { timeout: 8000 },
      );
      const editedDraft = "话题实时引导：聚焦性能指标，以及尚未发送的新草稿";
      expect(await page.evaluate(() => (document.querySelector("#discuss-input") as HTMLTextAreaElement).value)).toBe(editedDraft);

      // Live stream card renders discuss-stream-steer bubble immediately
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="discuss-stream-steer"]');
          return Boolean(
            el &&
              el.getAttribute("data-steer-mode") === "cancel_and_continue" &&
              el.textContent?.includes("话题实时引导：聚焦性能指标"),
          );
        },
        { timeout: 8000 },
      );

      // 未修改提交稿时仍应正常清空，不能因保护新草稿而重复保留已发送内容。
      await page.click("#discuss-input");
      await page.evaluate(() => (document.querySelector("#discuss-input") as HTMLTextAreaElement).select());
      await page.keyboard.press("Backspace");
      await page.type("#discuss-input", "成功后应清空的引导");
      await page.waitForSelector('[data-testid="steer-ask-btn"]', { timeout: 5000 });
      await clickReady(page, '[data-testid="steer-ask-btn"]');
      await page.waitForFunction(
        () =>
          (document.querySelector("#discuss-input") as HTMLTextAreaElement | null)?.value === "" &&
          Boolean(document.querySelector('[data-testid="stop-ask-btn"]')) &&
          !document.querySelector('[data-testid="steer-ask-btn"]'),
        { timeout: 8000 },
      );

      // Finish thread run -> persisted thread message renders thread-message-steer-badge
      fs.writeFileSync(acpFinish, "1");
      await page.waitForFunction(
        () => {
          const badge = document.querySelector('[data-testid="thread-message-steer-badge"]');
          const agentMsg = document.querySelector('[data-testid="discuss-agent-msg"]');
          return Boolean(badge && agentMsg && agentMsg.textContent?.includes("已按话题引导续答"));
        },
        { timeout: 8000 },
      );
      const finishedThread = getProjectThread(repo, sentThread.id);
      expect(finishedThread.messages.filter((m) => m.source === "steer").map((m) => m.message))
        .toEqual(["话题实时引导：聚焦性能指标", "成功后应清空的引导"]);

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("Headless (steerMode: none) honestly hides banner steer, console steer bar, and discussion steer button", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-steer-none-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);
    await initProject(repo, {
      name: "SteerHeadlessE2E",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-headless" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-headless" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-headless" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    registerHubProject(repo, { name: "SteerHeadlessE2E", activate: true });
    await createRequirement(repo, {
      goal: "验证 Headless 模式下诚实隐藏所有引导入口",
    });

    const reqDoneFile = path.join(hubDir, "req-done");
    const reqCodeFile = path.join(hubDir, "req-code");
    const thrDoneFile = path.join(hubDir, "thr-done");
    const thrCodeFile = path.join(hubDir, "thr-code");

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("agy", "agy", "gemini-headless")],
      commandBuilder: (_target, ctx) => ({
        command: "bash",
        args: [
          "-c",
          ctx.action === "ask"
            ? controlledRunScript(thrDoneFile, thrCodeFile)
            : controlledRunScript(reqDoneFile, reqCodeFile),
        ],
        displayCommand: "mock-headless-hold",
      }),
    });
    executors.push(executor);

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    servers.push(server);

    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.setViewport({ width: 1440, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8000 });

      // 1. Start headless requirement run -> stop buttons appear, NO banner-steer-btn, NO steer-ask-btn
      const startRes = await fetch(`${server.url}/api/requirements/REQ-001/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "design", harness: "agy", model: "gemini-headless" }),
      });
      expect(startRes.status).toBe(202);

      await page.waitForSelector('[data-testid="workspace-stop-run-btn"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="cancel-run-btn"]', { timeout: 8000 });

      const reqSteerUi = await page.evaluate(() => ({
        hasBannerSteer: Boolean(document.querySelector('[data-testid="banner-steer-btn"]')),
        hasSteerAskBtn: Boolean(document.querySelector('[data-testid="steer-ask-btn"]')),
      }));
      expect(reqSteerUi).toEqual({ hasBannerSteer: false, hasSteerAskBtn: false });

      // 2. Start headless thread run -> composer shows stop-ask-btn, NO steer-ask-btn
      await page.waitForSelector("#discuss-input", { timeout: 5000 });
      await page.type("#discuss-input", "Headless 话题测试");
      await clickReady(page, '[data-testid="run-ask-btn"]');
      await page.waitForSelector('[data-testid="stop-ask-btn"]', { timeout: 8000 });

      const thrSteerUi = await page.evaluate(() => ({
        hasSteerAskBtn: Boolean(document.querySelector('[data-testid="steer-ask-btn"]')),
        hasStopAskBtn: Boolean(document.querySelector('[data-testid="stop-ask-btn"]')),
      }));
      expect(thrSteerUi).toEqual({ hasSteerAskBtn: false, hasStopAskBtn: true });

      fs.writeFileSync(reqDoneFile, "1");
      fs.writeFileSync(thrDoneFile, "1");
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="live-agent-banner"]') && !document.querySelector('[data-testid="stop-ask-btn"]'),
        { timeout: 8000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 35_000);
});
