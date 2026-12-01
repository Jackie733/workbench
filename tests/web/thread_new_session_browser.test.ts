import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import { initProject } from "../../src/core/engine.ts";
import { appendThreadMessage, createProjectThread, listProjectThreads } from "../../src/core/threads.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  HAS_BROWSER,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  initGitRepoIn,
  launchE2eBrowser,
  type BrowserInstance,
  type BrowserPage,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

const OLD_HISTORY = "旧话题的历史回复文字";
const NEW_MESSAGE = "全新的用户消息";
const NEW_REPLY = "新会话回复";

beforeEach(() => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-new-thread-e2e-hub-"));
  tempDirs.push(hubDir);
  process.env.WORKBENCH_HUB_DIR = hubDir;
});

afterEach(() => {
  cleanupE2eResources(servers, tempDirs, origHubDir);
});

afterAll(async () => {
  await closeE2eBrowser(browser);
  browser = null;
});

function mockAgyReplyScript(): string {
  return [
    `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(NEW_REPLY)}}}));`,
    `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
  ].join("");
}

async function startFixture(name: string): Promise<{ repo: string; server: WorkbenchServerHandle; oldThreadId: string }> {
  const repo = fs.realpathSync(initGitRepoIn(tempDirs));
  await initProject(repo, {
    name,
    privacyMode: "local",
    routing: {
      defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
      sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
      reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
      autoReview: false,
      autoHeal: false,
    },
  });
  const oldThread = await createProjectThread(repo, { title: "旧话题" });
  await appendThreadMessage(repo, oldThread.id, { actor: "human", message: "旧话题的历史提问文字" });
  await appendThreadMessage(repo, oldThread.id, { actor: "agent", message: OLD_HISTORY });
  registerHubProject(repo, { name, activate: true });

  const executor = new HubExecutor({
    initialHarnesses: [
      {
        id: "agy",
        label: "AGY",
        subscription: "Pro",
        installed: true,
        executable: "agy",
        models: [{ id: "gemini-4-argon", tier: "sota", source: "detected" }],
        defaultModel: "gemini-4-argon",
        detectedAt: Date.now(),
      },
    ],
    commandBuilder: () => ({
      command: process.execPath,
      args: ["-e", mockAgyReplyScript()],
      displayCommand: "mock-agy-new-thread",
    }),
  });
  const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
  servers.push(server);
  return { repo, server, oldThreadId: oldThread.id };
}

async function freshPage(): Promise<BrowserPage> {
  if (!browser) browser = await launchE2eBrowser();
  const page = await browser!.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  return page;
}

async function startFrameRecorder(page: BrowserPage): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: Array<{ thread: string; select: string }> };
    w.__frames = [];
    const read = () => ({
      thread: (document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "").replace(/\s+/g, " ").trim(),
      select: (document.querySelector('[data-testid="thread-select"]')?.textContent ?? "").trim(),
    });
    let last = JSON.stringify(read());
    const record = () => {
      const next = read();
      const line = JSON.stringify(next);
      if (line !== last) {
        last = line;
        w.__frames.push(next);
      }
    };
    record();
    new MutationObserver(record).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

async function readFrames(page: BrowserPage): Promise<Array<{ thread: string; select: string }>> {
  return page.evaluate(() => (window as unknown as { __frames: Array<{ thread: string; select: string }> }).__frames);
}

describe.skipIf(!HAS_BROWSER)("新建会话不闪现历史消息", () => {
  test(
    "主页「新对话」直接进入未发送草稿，发送后只显示新消息并由服务端新建话题",
    async () => {
      const { repo, server } = await startFixture("NewThreadHome");
      const page = await freshPage();
      try {
        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="empty-discuss-btn"]', { timeout: 10_000 });
        await startFrameRecorder(page);

        await clickReady(page, '[data-testid="empty-discuss-btn"]');
        await page.waitForSelector("#discuss-input", { timeout: 5_000 });
        await page.waitForFunction(
          () => Boolean(document.querySelector('[data-testid="thread-select"]')?.textContent?.includes("新对话（未发送）")),
          { timeout: 5_000 },
        );

        await page.type("#discuss-input", NEW_MESSAGE);
        await clickReady(page, '[data-testid="run-ask-btn"]');
        await page.waitForFunction(
          (reply: unknown, message: unknown) => {
            const text = document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "";
            return text.includes(String(reply)) && text.includes(String(message));
          },
          { timeout: 15_000 },
          NEW_REPLY,
          NEW_MESSAGE,
        );

        const frames = await readFrames(page);
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.filter((f) => f.thread.includes(OLD_HISTORY))).toEqual([]);
        expect(frames.filter((f) => f.select.includes("旧话题"))).toEqual([]);

        const threads = listProjectThreads(repo);
        expect(threads).toHaveLength(2);
        expect(threads[0]!.title).toContain(NEW_MESSAGE);
      } finally {
        await page.close();
      }
    },
    45_000,
  );

  test(
    "首屏话题列表迟到时，发送消息在创建话题期间也不会回落显示旧话题历史",
    async () => {
      const { repo, server } = await startFixture("NewThreadRace");
      const staleThreads = listProjectThreads(repo);
      const page = (await freshPage()) as unknown as Page;
      let heldList: HTTPRequest | null = null;
      let heldCreate: HTTPRequest | null = null;
      try {
        await page.setRequestInterception(true);
        page.on("request", (request) => {
          const url = new URL(request.url());
          if (request.method() === "GET" && url.pathname === "/api/project/threads" && !heldList) {
            heldList = request;
            return;
          }
          if (request.method() === "POST" && url.pathname === "/api/project/threads" && !heldCreate) {
            heldCreate = request;
            return;
          }
          void request.continue();
        });

        await page.goto(server.url, { waitUntil: "domcontentloaded" });
        await clickReady(page as unknown as BrowserPage, '[data-testid="toggle-drawer-btn"]');
        const browserPage = page as unknown as BrowserPage;
        await browserPage.waitForSelector("#discuss-input", { timeout: 10_000 });
        await startFrameRecorder(browserPage);

        await browserPage.type("#discuss-input", NEW_MESSAGE);
        await clickReady(browserPage, '[data-testid="run-ask-btn"]');

        // 创建话题请求未返回前，话题列表（只含旧话题）先到达：修复前会短暂回落到旧话题历史。
        await new Promise((r) => setTimeout(r, 250));
        expect(heldList).not.toBeNull();
        expect(heldCreate).not.toBeNull();
        await heldList!.respond({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ threads: staleThreads }),
        });
        heldList = null;
        await new Promise((r) => setTimeout(r, 350));
        await heldCreate!.continue();
        heldCreate = null;

        await browserPage.waitForFunction(
          (reply: unknown, message: unknown) => {
            const text = document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "";
            return text.includes(String(reply)) && text.includes(String(message));
          },
          { timeout: 15_000 },
          NEW_REPLY,
          NEW_MESSAGE,
        );

        const frames = await readFrames(browserPage);
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.filter((f) => f.thread.includes(OLD_HISTORY))).toEqual([]);
        expect(frames.filter((f) => f.select.includes("旧话题"))).toEqual([]);
        expect(frames.some((f) => f.thread.includes(NEW_MESSAGE))).toBe(true);
      } finally {
        await page.close();
      }
    },
    45_000,
  );
});
