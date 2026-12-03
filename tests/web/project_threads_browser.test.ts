import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequirement, initProject, listRequirements } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { selectUiOption } from "./coss_select_helper.ts";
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

beforeEach(() => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thr-e2e-hub-"));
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

async function scrollAndClick(page: BrowserPage, selector: string): Promise<void> {
  await page.waitForSelector(selector, { timeout: 10_000 });
  await page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (el) el.scrollIntoView({ block: "center" });
  }, selector);
  await clickReady(page, selector);
}

async function replaceEditableValue(page: BrowserPage, selector: string, nextValue: string): Promise<void> {
  await scrollAndClick(page, selector);
  await page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) throw new Error(`Missing editable field: ${sel}`);
    el.focus();
    el.setSelectionRange(0, el.value.length);
  }, selector);
  await page.keyboard.press("Backspace");
  await page.type(selector, nextValue);
}

function buildMockAgyScript(replyText: string): string {
  return [
    `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-thr",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(replyText)}}}));`,
    `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-thr",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.3}}));`,
  ].join("");
}

const ONE_PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const FIRST_TURN_REPLY = [
  "已为你梳理出两条需求与一条批注建议：",
  "",
  "```workbench-actions",
  JSON.stringify(
    [
      {
        kind: "create_requirement",
        rationale: "先落地核心模块",
        payload: {
          title: "原始需求一",
          kind: "feature",
          tier: "standard",
          spec: "原始规格一：需要支持基础创建流程。",
        },
      },
      {
        kind: "create_requirement",
        rationale: "补充统计看板",
        payload: {
          title: "需求二：统计面板",
          kind: "feature",
          tier: "standard",
          spec: "展示关键统计指标与趋势。",
        },
      },
      {
        kind: "add_annotation",
        rationale: "补充创建流程细节",
        payload: {
          requirementId: "REQ-001",
          message: "线程讨论产出的关键卡片需先经人工确认",
        },
      },
    ],
    null,
    2,
  ),
  "```",
].join("\n");

const SECOND_TURN_REPLY = "第二话题回复：建议使用 TTL 与版本号双检机制防止陈旧覆盖。";

describe.skipIf(!HAS_BROWSER)("web project threads E2E", () => {
  test(
    "empty-project drawer, streaming action cards, inline edit + batch/single apply, cross-req continuity, reload persistence, and 360px dark layout",
    async () => {
      if (!browser) {
        browser = await launchE2eBrowser();
      }
      expect(browser).not.toBeNull();

      const repo = fs.realpathSync(initGitRepoIn(tempDirs));
      await initProject(repo, {
        name: "ThreadsBrowserDemo",
        privacyMode: "local",
        routing: {
          defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          autoReview: false,
          autoHeal: false,
        },
      });
      registerHubProject(repo, { name: "ThreadsBrowserDemo", activate: true });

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
        commandBuilder: (_target, ctx) => {
          if (ctx.action !== "ask") {
            return {
              command: process.execPath,
              args: ["-e", "console.log('ok');"],
              displayCommand: "mock-noop",
            };
          }
          const reply = ctx.prompt.includes("第二话题问题") ? SECOND_TURN_REPLY : FIRST_TURN_REPLY;
          return {
            command: process.execPath,
            args: ["-e", buildMockAgyScript(reply)],
            displayCommand: "mock-agy-thread",
          };
        },
      });

      const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
      servers.push(server);

      const page = await browser!.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      try {
        // 1. Empty project (0 requirements): open drawer from Topbar & verify discuss-only tabs
        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="empty-discuss-btn"]', { timeout: 10_000 });
        await clickReady(page, '[data-testid="toggle-drawer-btn"]');
        await page.waitForSelector('[data-testid="drawer-tab-discuss"]', { timeout: 5_000 });

        const tabsEmptyState = await page.evaluate(() => ({
          hasDiscuss: Boolean(document.querySelector('[data-testid="drawer-tab-discuss"]')),
          hasConsole: Boolean(document.querySelector('[data-testid="drawer-tab-console"]')),
          hasDiff: Boolean(document.querySelector('[data-testid="drawer-tab-diff"]')),
        }));
        expect(tabsEmptyState).toEqual({ hasDiscuss: true, hasConsole: false, hasDiff: false });

        // 2. Send first message -> stream reply + 3 structured action cards
        await page.waitForSelector("#discuss-input", { timeout: 5_000 });
        await page.type("#discuss-input", "请拆分为两个需求并沉淀规范");
        await clickReady(page, '[data-testid="run-ask-btn"]');

        await page.waitForFunction(
          () => {
            const thread = document.querySelector('[data-testid="discuss-thread"]');
            const cards = document.querySelectorAll('[data-testid="thread-action-card"]');
            return (
              Boolean(thread?.textContent?.includes("已为你梳理出两条需求与一条批注建议：")) &&
              cards.length === 3
            );
          },
          { timeout: 15_000 },
        );

        const threadsResp = await fetch(`${server.url}/api/project/threads`);
        const threadsJson = (await threadsResp.json()) as { threads: Array<{ id: string }> };
        expect(threadsJson.threads.length).toBe(1);
        const firstThreadId = threadsJson.threads[0]!.id;

        // 3. Inline edit first create_requirement card -> batch apply -> single apply add_annotation
        await scrollAndClick(
          page,
          '[data-testid="thread-action-card"][data-action-kind="create_requirement"] [data-testid="thread-action-edit-btn"]',
        );
        await page.waitForSelector('[data-testid="thread-action-input-title"]', { timeout: 5_000 });
        await replaceEditableValue(page, '[data-testid="thread-action-input-title"]', "调整后需求一");
        await replaceEditableValue(page, '[data-testid="thread-action-input-spec"]', "调整后的规格一：支持自定义参数。");

        await scrollAndClick(page, '[data-testid="thread-action-batch-apply-btn"]');

        await page.waitForFunction(
          () => {
            const jumps = document.querySelectorAll('[data-testid="thread-action-jump-req"]');
            const pendingCreates = document.querySelectorAll(
              '[data-testid="thread-action-card"][data-action-kind="create_requirement"]',
            );
            return jumps.length === 2 && pendingCreates.length === 0;
          },
          { timeout: 10_000 },
        );

        const reqsAfterBatch = await listRequirements(repo);
        expect(reqsAfterBatch.map((r) => r.id).sort()).toEqual(["REQ-001", "REQ-002"]);
        const req1 = reqsAfterBatch.find((r) => r.id === "REQ-001")!;
        expect(req1.title).toBe("调整后需求一");
        expect(fs.readFileSync(path.join(repo, ".workbench", "items", "REQ-001", "spec.md"), "utf8")).toContain(
          "调整后的规格一：支持自定义参数。",
        );

        // Apply add_annotation card
        await scrollAndClick(
          page,
          '[data-testid="thread-action-card"][data-action-kind="add_annotation"] [data-testid="thread-action-apply-btn"]',
        );
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="thread-action-card"][data-action-kind="add_annotation"]'),
          { timeout: 10_000 },
        );
        const req1State = JSON.parse(fs.readFileSync(path.join(repo, ".workbench", "items", "REQ-001", "state.json"), "utf8")) as {
          discussions?: Array<{ message: string }>;
        };
        expect(req1State.discussions?.some((d) => d.message.includes("线程讨论产出的关键卡片需先经人工确认"))).toBe(true);

        // 4. Jump to REQ-001 and verify cross-requirement thread continuity to REQ-002
        await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll('[data-testid^="thread-action-applied-"]'));
          const req1Card = cards.find((c) => c.textContent?.includes("REQ-001"));
          const btn = req1Card?.querySelector('[data-testid="thread-action-jump-req"]') as HTMLButtonElement | null;
          if (!btn) throw new Error("Missing jump button for REQ-001");
          btn.click();
        });

        await page.waitForFunction(
          () => Boolean(document.querySelector('[data-testid="composer-focus-chip"]')?.textContent?.includes("REQ-001")),
          { timeout: 10_000 },
        );
        expect(
          await page.evaluate(() =>
            Boolean(document.querySelector('[data-testid="discuss-thread"]')?.textContent?.includes("已为你梳理出两条需求")),
          ),
        ).toBe(true);

        // Navigate back to Home and open REQ-002 -> thread stays intact, focus chip updates
        await clickReady(page, '[data-testid="back-home-btn"]');
        await clickReady(page, '[data-testid="req-row-REQ-002"]');
        await page.waitForFunction(
          () => Boolean(document.querySelector('[data-testid="composer-focus-chip"]')?.textContent?.includes("REQ-002")),
          { timeout: 10_000 },
        );
        expect(
          await page.evaluate(() =>
            Boolean(document.querySelector('[data-testid="discuss-thread"]')?.textContent?.includes("已为你梳理出两条需求")),
          ),
        ).toBe(true);

        // 5. Create second thread, send message, reload page, and switch back to first thread
        await clickReady(page, '[data-testid="new-thread-btn"]');
        await page.waitForSelector("#discuss-input", { timeout: 5_000 });
        await page.type("#discuss-input", "第二话题问题：缓存过期策略如何设计？");
        await clickReady(page, '[data-testid="run-ask-btn"]');

        await page.waitForFunction(
          () => {
            const text = document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "";
            return (
              text.includes("第二话题回复：建议使用 TTL 与版本号双检机制防止陈旧覆盖。") &&
              !text.includes("已为你梳理出两条需求")
            );
          },
          { timeout: 15_000 },
        );

        // Reload page and confirm persistence + switching via thread-select
        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="toggle-drawer-btn"]', { timeout: 10_000 });
        const drawerExpanded = await page.evaluate(
          () => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded") === "true",
        );
        if (!drawerExpanded) {
          await clickReady(page, '[data-testid="toggle-drawer-btn"]');
        }
        await page.waitForSelector('[data-testid="thread-select"]', { timeout: 10_000 });
        await page.waitForFunction(
          () =>
            Boolean(
              document
                .querySelector('[data-testid="discuss-thread"]')
                ?.textContent?.includes("第二话题回复：建议使用 TTL 与版本号双检机制防止陈旧覆盖。"),
            ),
          { timeout: 10_000 },
        );

        await selectUiOption(page, '[data-testid="thread-select"]', firstThreadId);
        await page.waitForFunction(
          () => {
            const text = document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "";
            const applied = document.querySelectorAll('[data-testid^="thread-action-applied-"]');
            return text.includes("已为你梳理出两条需求与一条批注建议：") && applied.length === 3;
          },
          { timeout: 10_000 },
        );

        // 6. Narrow 360px + dark theme layout overflow check
        await page.evaluate(() => {
          document.documentElement.setAttribute("data-theme", "dark");
          const hubWs = document.querySelector(".hub-workspace") as HTMLElement | null;
          if (hubWs) hubWs.style.setProperty("--drawer-w", "360px");
          const legacyWs = document.querySelector(".workspace-shell") as HTMLElement | null;
          if (legacyWs) legacyWs.style.setProperty("--drawer-w", "360px");
        });
        await new Promise((r) => setTimeout(r, 100));

        const overflow = await page.evaluate(() => {
          const pane = document.querySelector('[data-testid="discuss-pane"]') as HTMLElement | null;
          const actions = document.querySelector('[data-slot="composer-actions"]') as HTMLElement | null;
          const threadBar = document.querySelector('[data-testid="thread-bar"]') as HTMLElement | null;
          if (!pane || !actions || !threadBar) {
            return { missing: true, actionsOverflow: true, threadBarOverflow: true };
          }
          return {
            missing: false,
            actionsOverflow: actions.scrollWidth > pane.clientWidth + 2,
            threadBarOverflow: threadBar.scrollWidth > pane.clientWidth + 2,
          };
        });
        expect(overflow).toEqual({
          missing: false,
          actionsOverflow: false,
          threadBarOverflow: false,
        });

        // 7. Delete thread requires inline confirmation and cancel preserves thread
        await clickReady(page, '[data-testid="thread-menu-trigger"]');
        await clickReady(page, '[data-testid="thread-delete-btn"]');
        await page.waitForSelector('[data-testid="thread-delete-confirm-btn"]', { timeout: 5_000 });
        await clickReady(page, '[data-testid="thread-delete-cancel-btn"]');
        await page.waitForSelector('[data-testid="thread-select"]', { timeout: 5_000 });

        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    { timeout: 45_000 },
  );

  test(
    "composer attachment click/drag/paste, chip removal, only-attachment send, gallery lightbox/download, and no attachment leakage to requirement/annotation",
    async () => {
      if (!browser) browser = await launchE2eBrowser();
      expect(browser).not.toBeNull();

      const repo = fs.realpathSync(initGitRepoIn(tempDirs));
      await initProject(repo, {
        name: "ThreadAttachmentBrowser",
        privacyMode: "local",
        routing: {
          defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          autoReview: false,
          autoHeal: false,
        },
      });
      await createRequirement(repo, { title: "附件隔离验证", goal: "验证会话附件不进入需求附件" });
      registerHubProject(repo, { name: "ThreadAttachmentBrowser", activate: true });

      const reply = [
        "已收到并查看本轮附件。",
        "",
        "```workbench-actions",
        '[{"kind":"create_requirement","payload":{"title":"由附件会话创建","spec":"该需求不应携带会话附件"}}]',
        "```",
      ].join("\n");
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
        commandBuilder: (_target, ctx) => {
          if (ctx.action !== "ask") {
            return { command: process.execPath, args: ["-e", "console.log('ok');"], displayCommand: "mock-noop" };
          }
          return {
            command: process.execPath,
            args: ["-e", buildMockAgyScript(reply)],
            displayCommand: "mock-attachment-browser",
          };
        },
      });
      const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
      servers.push(server);

      const page = await browser!.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      const setFilesOnInput = async (name: string, type: string, bytesBase64: string) => {
        await page.evaluate(
          (fileName: string, mime: string, b64: string) => {
            const input = document.querySelector('[data-testid="composer-attachment-input"]') as HTMLInputElement | null;
            if (!input) throw new Error("missing composer attachment input");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const dt = new DataTransfer();
            dt.items.add(new File([bytes], fileName, { type: mime }));
            input.files = dt.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
          },
          name,
          type,
          bytesBase64,
        );
      };

      const dropFileOnComposer = async (name: string, type: string, bytesBase64: string) => {
        await page.evaluate(
          (fileName: string, mime: string, b64: string) => {
            const form = document.querySelector('form[data-slot="composer"]') as HTMLFormElement | null;
            if (!form) throw new Error("missing composer");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const dt = new DataTransfer();
            dt.items.add(new File([bytes], fileName, { type: mime }));
            for (const typeName of ["dragenter", "dragover", "drop"]) {
              form.dispatchEvent(
                new DragEvent(typeName, { bubbles: true, cancelable: true, dataTransfer: dt }),
              );
            }
          },
          name,
          type,
          bytesBase64,
        );
      };

      const pasteFileOnInput = async (name: string, type: string, bytesBase64: string) => {
        await page.evaluate(
          (fileName: string, mime: string, b64: string) => {
            const input = document.querySelector("#discuss-input") as HTMLTextAreaElement | null;
            if (!input) throw new Error("missing composer textarea");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const dt = new DataTransfer();
            dt.items.add(new File([bytes], fileName, { type: mime }));
            const event = new Event("paste", { bubbles: true, cancelable: true });
            Object.defineProperty(event, "clipboardData", { value: dt });
            input.dispatchEvent(event);
          },
          name,
          type,
          bytesBase64,
        );
      };

      try {
        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
        await clickReady(page, '[data-testid="req-row-REQ-001"]');
        const drawerExpanded = await page.evaluate(
          () => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded") === "true",
        );
        if (!drawerExpanded) await clickReady(page, '[data-testid="toggle-drawer-btn"]');
        await page.waitForSelector('[data-testid="run-ask-btn"]', { timeout: 10_000 });

        // 1. 点击附件按钮后，通过文件选择 input 上传图片。
        await clickReady(page, '[data-testid="composer-attach-btn"]');
        await setFilesOnInput("click-shot.png", "image/png", ONE_PX_PNG_BASE64);
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length === 1,
          { timeout: 10_000 },
        );

        // 2. 拖拽日志文件到 composer。
        await dropFileOnComposer("drag-error.log", "text/plain", Buffer.from("ERROR drag\n").toString("base64"));
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length === 2,
          { timeout: 10_000 },
        );

        // 3. 粘贴通用剪贴板截图，自动生成截图名并加入 chip。
        await pasteFileOnInput("image.png", "image/png", ONE_PX_PNG_BASE64);
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length === 3,
          { timeout: 10_000 },
        );
        const pastedChipName = await page.evaluate(() => {
          const chips = document.querySelectorAll('[data-testid="composer-attachment-chip"]');
          return chips[2]?.getAttribute("title") ?? "";
        });
        expect(pastedChipName).toContain("截图-");

        // 4. 删除粘贴的截图 chip；非法 svg 被前端拒绝并提示。
        await page.evaluate(() => {
          const chips = document.querySelectorAll('[data-testid="composer-attachment-chip"]');
          const remove = chips[2]?.querySelector('[data-testid="composer-attachment-remove"]') as HTMLButtonElement | null;
          if (!remove) throw new Error("missing remove button");
          remove.click();
        });
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length === 2,
          { timeout: 5_000 },
        );
        await dropFileOnComposer("evil.svg", "image/svg+xml", Buffer.from("<svg/>").toString("base64"));
        await page.waitForSelector('[data-testid="composer-attachment-error"]', { timeout: 5_000 });
        expect(await page.evaluate(() => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length)).toBe(2);

        // 5. 不输入文字，仅附件发送也能触发 AI 回复。
        expect(await page.evaluate(() => (document.querySelector("#discuss-input") as HTMLTextAreaElement | null)?.value ?? "")).toBe("");
        await clickReady(page, '[data-testid="run-ask-btn"]');
        await page.waitForFunction(
          () => {
            const text = document.querySelector('[data-testid="discuss-thread"]')?.textContent ?? "";
            return text.includes("已收到并查看本轮附件。");
          },
          { timeout: 15_000 },
        );
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="composer-attachment-chip"]').length === 0,
          { timeout: 10_000 },
        );

        const threadJson = (await (
          await fetch(`${server.url}/api/project/threads`)
        ).json()) as { threads: Array<{ id: string }> };
        const threadId = threadJson.threads[0]!.id;
        const detailJson = (await (await fetch(`${server.url}/api/project/threads/${threadId}`)).json()) as {
          thread: {
            messages: Array<{
              id: string;
              actor: string;
              message: string;
              attachments?: Array<{ id: string; name: string }>;
            }>;
          };
        };
        const human = detailJson.thread.messages.find((m) => m.actor === "human")!;
        expect(human.message).toBe("");
        expect(human.attachments?.map((a) => a.name).sort()).toEqual(["click-shot.png", "drag-error.log"]);

        // 6. 消息内图片可点开灯箱，文件行带有效下载链接。
        await page.waitForSelector('[data-testid="attachment-gallery"]', { timeout: 5_000 });
        const gallery = await page.evaluate(() => {
          const galleryEl = document.querySelector('[data-testid="attachment-gallery"]');
          const fileRow = galleryEl?.querySelector('[data-testid="attachment-file"]');
          const download = fileRow?.querySelector("a") as HTMLAnchorElement | null;
          return {
            images: galleryEl?.querySelectorAll('[data-testid="attachment-open"]').length ?? 0,
            files: galleryEl?.querySelectorAll('[data-testid="attachment-file"]').length ?? 0,
            downloadHref: download?.getAttribute("href") ?? "",
            downloadAttr: download?.getAttribute("download") ?? "",
          };
        });
        expect(gallery.images).toBe(1);
        expect(gallery.files).toBe(1);
        expect(gallery.downloadHref).toContain(`/messages/${human.id}/attachments/`);
        expect(gallery.downloadAttr).toBe("drag-error.log");

        await clickReady(page, '[data-testid="attachment-open"]');
        await page.waitForSelector('[data-testid="attachment-lightbox-image"]', { timeout: 5_000 });
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector('[data-testid="attachment-lightbox-image"]'), {
          timeout: 5_000,
        });

        // 7. 应用新建需求卡片：目标需求不携带会话附件。
        await scrollAndClick(
          page,
          '[data-testid="thread-action-card"][data-action-kind="create_requirement"] [data-testid="thread-action-apply-btn"]',
        );
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="thread-action-jump-req"]').length >= 1,
          { timeout: 10_000 },
        );
        const reqs = listRequirements(repo);
        const createdReq = reqs.find((r) => r.id !== "REQ-001")!;
        expect(createdReq).toBeDefined();
        const createdState = JSON.parse(
          fs.readFileSync(path.join(repo, ".workbench", "items", createdReq.id, "state.json"), "utf8"),
        ) as { attachments?: unknown[] };
        expect(createdState.attachments).toBeUndefined();

        // 8. 转为批注：批注内容进入需求讨论，但仍不携带会话附件。
        await scrollAndClick(page, '[data-testid="discussion-to-annotation-btn"]');
        await page.waitForSelector('[data-testid="annotate-modal"]', { timeout: 5_000 });
        await clickReady(page, '[data-testid="annotate-queue-btn"]');
        await page.waitForFunction(() => !document.querySelector('[data-testid="annotate-modal"]'), { timeout: 10_000 });
        const req1State = JSON.parse(
          fs.readFileSync(path.join(repo, ".workbench", "items", "REQ-001", "state.json"), "utf8"),
        ) as { discussions?: Array<{ message: string }>; attachments?: unknown[] };
        expect(req1State.discussions?.some((d) => d.message.includes("已收到并查看本轮附件。"))).toBe(true);
        expect(req1State.attachments).toBeUndefined();

        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    { timeout: 45_000 },
  );
});
