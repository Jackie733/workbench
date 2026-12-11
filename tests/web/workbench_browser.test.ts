import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import {
  appendTaskMessage,
  closeTask,
  createTask,
  createTaskWorktree,
  getTask,
  getTaskDiff,
  initProject,
  recordTaskChecks,
  recordTaskReview,
  saveTaskPlan,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";

const browserEnv = resolveTestBrowser();
const tempDirs: string[] = [];
const handles: WorkbenchServerHandle[] = [];
const prevHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-v7-e2e-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "hello.ts"), "export const greeting = 'v6';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

async function samplePanelMotion(page: Page, id: string, activate: () => Promise<unknown>) {
  const pending = await page.evaluateHandle((panelId) => {
    const panel = document.getElementById(panelId)!;
    const center = document.querySelector('[data-testid="wb-center-stage"]')!;
    const result: { frame?: { width: number; contentWidth: number; gap: number } } = {};
    const onTransition = (event: TransitionEvent) => {
      if (event.target !== panel) return;
      panel.removeEventListener("transitionrun", onTransition);
      // Seek the running CSS transition so the sample does not depend on Chromium's frame rate.
      const reveal = panel.getAnimations().find((animation) => animation instanceof CSSTransition);
      if (!reveal?.effect) return;
      reveal.currentTime = Number(reveal.effect.getTiming().duration) / 2;
      const bounds = panel.getBoundingClientRect();
      const centerBounds = center.getBoundingClientRect();
      result.frame = {
        width: bounds.width,
        contentWidth: panel.firstElementChild!.getBoundingClientRect().width,
        gap: panelId === "wb-sidebar" ? centerBounds.left - bounds.right : bounds.left - centerBounds.right,
      };
    };
    panel.addEventListener("transitionrun", onTransition);
    return result;
  }, id);
  try {
    await activate();
    await page.waitForFunction((sample) => sample.frame !== undefined, { timeout: 2000 }, pending);
    return await pending.evaluate(({ frame }) => frame!);
  } finally {
    await pending.dispose();
  }
}

function waitForComposerSettled(page: Page) {
  return page.waitForFunction(() => {
    const anchor = document.querySelector('[data-testid="composer-anchor"]');
    return anchor && getComputedStyle(anchor).transform === "none";
  });
}

async function sampleComposerMotion(page: Page, activate: () => Promise<unknown>) {
  await waitForComposerSettled(page);
  const pending = await page.evaluateHandle(() => {
    const anchor = document.querySelector<HTMLDivElement>('[data-testid="composer-anchor"]')!;
    const result: { frame?: { before: number; start: number; middle: number; end: number; running: boolean; duration: number } } = {};
    const before = anchor.getBoundingClientRect().top;
    const onTransition = (event: TransitionEvent) => {
      if (event.target !== anchor || event.propertyName !== "transform") return;
      anchor.removeEventListener("transitionrun", onTransition);
      const motion = anchor.getAnimations().find(
        (animation) => animation instanceof CSSTransition && animation.transitionProperty === "transform",
      );
      if (!motion?.effect) return;
      const running = motion.playState === "running";
      const duration = Number(motion.effect.getTiming().duration);
      // Seek the actual transition to verify intermediate geometry without relying on frame rate.
      motion.pause();
      motion.currentTime = 0;
      const start = anchor.getBoundingClientRect().top;
      motion.currentTime = duration / 2;
      const middle = anchor.getBoundingClientRect().top;
      motion.currentTime = duration;
      const end = anchor.getBoundingClientRect().top;
      result.frame = { before, start, middle, end, running, duration };
      motion.finish();
    };
    anchor.addEventListener("transitionrun", onTransition);
    return result;
  });
  try {
    await activate();
    await page.waitForFunction((sample) => sample.frame !== undefined, { timeout: 2000 }, pending);
    const frame = await pending.evaluate(({ frame }) => frame!);
    expect(frame.running).toBe(true);
    expect(frame.duration).toBe(320);
    expect(Math.abs(frame.start - frame.before)).toBeLessThan(4);
    expect(Math.abs(frame.end - frame.start)).toBeGreaterThan(100);
    expect(frame.middle).toBeGreaterThan(Math.min(frame.start, frame.end) + 20);
    expect(frame.middle).toBeLessThan(Math.max(frame.start, frame.end) - 20);
    return frame;
  } finally {
    await pending.dispose();
  }
}

function waitForPanelWidth(page: Page, id: string, width: number) {
  return page.waitForFunction(
    (panelId, expected) => document.getElementById(panelId)?.getBoundingClientRect().width === expected,
    { timeout: 2000 },
    id,
    width,
  );
}

async function waitForRunCount(repoRoot: string, taskId: string, count: number) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const runs = getTask(repoRoot, taskId).state.runs;
    if (runs.length >= count && runs.at(-1)?.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${count} run(s)`);
}

function makeSiblingGitRepo(repoRoot: string, dirName: string): string {
  const sibling = path.join(path.dirname(repoRoot), dirName);
  fs.mkdirSync(sibling, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: sibling, stdio: "ignore" });
  fs.writeFileSync(path.join(sibling, "hello.ts"), "export const greeting = 'sibling';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: sibling, stdio: "ignore" });
  return sibling;
}

async function waitForCompletedTaskRuns(repoRoot: string, count: number) {
  const tasksDir = path.join(repoRoot, ".workbench", "tasks");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const dirs = fs.existsSync(tasksDir)
      ? fs.readdirSync(tasksDir).filter((name) => name.startsWith("task-"))
      : [];
    if (dirs.length >= count) {
      const states = dirs.map(
        (name) =>
          JSON.parse(fs.readFileSync(path.join(tasksDir, name, "task.json"), "utf8")) as {
            runs?: Array<Record<string, unknown>>;
          },
      );
      if (states.every((state) => (state.runs?.length ?? 0) > 0 && state.runs?.at(-1)?.status !== "running")) {
        return states.map((state) => state.runs!);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${count} task(s) with completed runs`);
}

async function waitForCondition(check: () => boolean, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

const FEED_VIEWPORT = '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]';

function readFeedDistance(page: Page) {
  return page.$eval(FEED_VIEWPORT, (el) => {
    const viewport = el as HTMLElement;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  });
}

function readFeedScrollTop(page: Page) {
  return page.$eval(FEED_VIEWPORT, (el) => el.scrollTop);
}

function waitForFeedBottom(page: Page, timeout = 5000) {
  return page.waitForFunction(
    () => {
      const viewport = document.querySelector<HTMLElement>(
        '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
      );
      return Boolean(viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2);
    },
    { timeout },
  );
}

async function seedLongConversation(repoRoot: string, title: string, marker: string, count = 24) {
  const task = await createTask(repoRoot, { title });
  for (let i = 0; i < count; i++) {
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: `${marker} · 第 ${i + 1} 段\n\n${"用于撑高会话的可滚动正文。".repeat(4)}`,
    });
  }
  return task;
}

describe("Workbench v7 Browser E2E", () => {
  const runTest = browserEnv ? test : test.skip;

  runTest("loads minimal v7 UI, runs conversational turn, opens collapsed right Diff panel, and merges to main", async () => {
    let editedWorktree = "";
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7Demo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "c1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 hello.ts",
            filesTouched: ["hello.ts"],
          });
          if (!options.onApprovalRequest({ protocol: "acp", kind: "file_write" })) {
            options.onReplyText("无法写入 hello.ts。");
            return { exitCode: 1 };
          }
          fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'v7';\n", "utf8");
          editedWorktree = options.cwd;
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "c1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 hello.ts",
            filesTouched: ["hello.ts"],
          });
          options.onReplyText("已把 `greeting` 升级为 `v7` 啦。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Minimal v7 shell mounts cleanly, right panel is CLOSED by default!
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await page.waitForSelector('[data-testid="composer-input"]');
      // 新建会话：简化文案 + composer 在舞台中央（不是贴底）。
      const canvasText = await page.$eval('[data-testid="new-task-canvas"]', (el: Element) => el.textContent ?? "");
      expect(canvasText).toContain("开始一个新任务");
      expect(canvasText).not.toContain("沙箱");
      const composerCentered = await page.evaluate(() => {
        const stage = document.querySelector('[data-testid="wb-center-stage"]');
        const composer = document.querySelector('[data-testid="wb-composer"]');
        if (!stage || !composer) return false;
        const stageRect = stage.getBoundingClientRect();
        const composerRect = composer.getBoundingClientRect();
        const stageCenter = stageRect.top + 48 + (stageRect.height - 48) / 2;
        return Math.abs(composerRect.top + composerRect.height / 2 - stageCenter) < 16;
      });
      expect(composerCentered).toBe(true);
      expect(await page.$('[data-testid="composer-perm-btn"]')).toBeNull();
      expect(await page.$eval("#wb-right-panel", (panel) => [panel.hasAttribute("inert"), panel.getBoundingClientRect().width]))
        .toEqual([true, 0]);

      // 2. Test slash command autocomplete menu
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/rev");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");

      // 3. Send real conversational prompt -> creates task + worktree + executes mock driver
      await page.type('[data-testid="composer-input"]', "把 greeting 改成 v7");
      const sendMotion = await sampleComposerMotion(page, () => page.click('[data-testid="composer-send-btn"]'));
      expect(sendMotion.end).toBeGreaterThan(sendMotion.start);

      // Wait for assistant message to appear in borderless document feed
      await page.waitForSelector('[data-testid="message-feed"]', { timeout: 10_000 });
      // 发送首条消息后 composer 已从中央平滑落到底部（FLIP 过渡结束后贴底）。
      await page.waitForFunction(
        () => {
          const composer = document.querySelector('[data-testid="wb-composer"]');
          if (!composer) return false;
          return Math.abs(composer.getBoundingClientRect().bottom - window.innerHeight) < 30;
        },
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("升级为"),
        { timeout: 10_000 },
      );

      // Compact folded step summary line should appear!
      const feedText = await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? "");
      expect(feedText).toContain("编辑 hello.ts");

      // Existing tasks can still reference Worktree files from the keyboard, without a toolbar button.
      expect(await page.$('[data-testid="wb-composer"] button[title="引用 Worktree 文件 (@)"]')).toBeNull();
      await page.type('[data-testid="composer-input"]', "@hello");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-mention-menu"] button')?.textContent === "hello.ts",
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("hello.ts"));

      // The first toolbar button still opens the local file chooser and uploads the selected file.
      const uploadButton = '[data-slot="composer-action-group"][data-align="start"] > button:first-of-type[aria-label="添加附件"]';
      const localFile = path.join(path.dirname(repoRoot), "attachment.txt");
      fs.writeFileSync(localFile, "Local attachment\n");
      const [chooser] = await Promise.all([page.waitForFileChooser(), page.click(uploadButton)]);
      await chooser.accept([localFile]);
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("attachment.txt"));

      // Image attachments render a real thumbnail in the dock and open an in-page lightbox.
      const localImage = path.join(path.dirname(repoRoot), "preview.png");
      fs.writeFileSync(
        localImage,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const [imageChooser] = await Promise.all([page.waitForFileChooser(), page.click(uploadButton)]);
      await imageChooser.accept([localImage]);
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="composer-dock"] [data-testid="attachment-image"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      await page.click('[data-testid="composer-dock"] [data-testid="attachment-image"]');
      await page.waitForSelector('[data-testid="attachment-lightbox"] img', { visible: true });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="attachment-lightbox"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="attachment-lightbox"]', { hidden: true });

      // Sent messages keep the image preview above the user message bubble in the conversation feed.
      await page.type('[data-testid="composer-input"]', "看一下这张预览图");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="message-feed"] [data-testid="attachment-image"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      const imageAboveMessage = await page.evaluate(() => {
        const imgBtn = document.querySelector('[data-testid="message-feed"] [data-testid="attachment-image"]');
        const msgRow = imgBtn?.closest('[data-testid^="msg-user-"]');
        const bubble = msgRow?.querySelector(".rounded-2xl");
        if (!imgBtn || !bubble) return false;
        return imgBtn.getBoundingClientRect().bottom <= bubble.getBoundingClientRect().top;
      });
      expect(imageAboveMessage).toBe(true);
      const worktreePath = { cwd: editedWorktree };
      const longFile = path.join(editedWorktree, "zz docs", "中文 file.md");
      fs.writeFileSync(path.join(editedWorktree, "a-binary.dat"), Buffer.from([0, 1, 2]));
      fs.writeFileSync(path.join(editedWorktree, "b-omitted.txt"), "x".repeat(65 * 1024));
      fs.mkdirSync(path.join(editedWorktree, "notes"));
      for (let i = 0; i < 32; i++) {
        fs.writeFileSync(path.join(editedWorktree, "notes", `change-${String(i).padStart(2, "0")}.txt`), `Change ${i}\n`);
      }
      fs.mkdirSync(path.dirname(longFile));
      fs.writeFileSync(longFile, `${"long line ".repeat(100)}\n${"more lines\n".repeat(80)}`);

      // Open the right panel and track its moving boundary with the conversation.
      await page.setViewport({ width: 2000, height: 900 });
      const center = '[data-testid="wb-center-stage"]';
      const half = (await page.$eval(center, (main) => main.getBoundingClientRect().width)) / 2;
      const rightToggle = '[data-testid="toggle-right-panel-btn"]';
      const opening = await samplePanelMotion(page, "wb-right-panel", () => page.click('[data-testid="header-diff-pill"]'));
      expect(opening.width).toBeGreaterThan(0);
      expect(opening.width).toBeLessThan(half);
      expect(opening.contentWidth).toBe(half);
      expect(opening.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "wb-right-panel", half);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBe(half);
      const nav = '[data-testid="task-diff-nav"]';
      const picker = '[data-testid="task-diff-picker"]';
      const patch = '[data-testid="task-diff-patch"]';
      const selected = '[data-testid="task-diff-selected"]';
      const refresh = '#wb-right-panel button[aria-label="刷新 Diff"]';
      await page.waitForSelector(`${nav} button[aria-label="hello.ts"][aria-current="true"]`, { visible: true });
      expect(await page.$eval('[data-testid="task-diff"]', (view) => {
        const list = view.querySelector("nav")!.getBoundingClientRect();
        const detail = view.querySelector("section")!.getBoundingClientRect();
        return [list.right === detail.left, list.top === detail.top, list.height === detail.height];
      })).toEqual([true, true, true]);
      expect(await page.$eval(`${patch} [data-kind="add"]`, (row) => Array.from(row.children, (el) => el.textContent)))
        .toEqual(["", "1", "+", "export const greeting = 'v7';"]);
      const patchContains = (text: string) =>
        page.waitForFunction((selector, value) => document.querySelector(selector)?.textContent?.includes(value), {}, patch, text);
      await page.click(`${nav} button[aria-label="a-binary.dat"]`);
      await patchContains("二进制文件");
      await page.click(`${nav} button[aria-label="b-omitted.txt"]`);
      await patchContains("文件内容已省略");
      const fileListScroll = `${nav} ul`;
      await page.$eval(fileListScroll, (list) => { list.scrollTop = 100; });
      await page.click(`${nav} button[aria-label="notes/change-06.txt"]`);
      await patchContains("Change 6");
      expect(await page.$eval(fileListScroll, (list) => list.scrollTop)).toBe(100);

      const separator = "#wb-right-panel [role=separator]";
      const grip = await page.waitForSelector(separator, { visible: true });
      const shrink = half - 720;
      const bounds = (await grip!.boundingBox())!;
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Pointer capture keeps resizing after the pointer leaves the handle and reaches either limit.
      await page.mouse.move(x + shrink, y);
      await waitForPanelWidth(page, "wb-right-panel", 720);
      await page.mouse.move(x - 400, y);
      await waitForPanelWidth(page, "wb-right-panel", half);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBe(half);
      await page.mouse.move(x + half - 320, y);
      await waitForPanelWidth(page, "wb-right-panel", 360);
      await page.waitForSelector(picker, { visible: true });
      await page.waitForSelector(nav, { hidden: true });
      await page.mouse.move(x + shrink, y);
      await page.mouse.up();
      await waitForPanelWidth(page, "wb-right-panel", 720);
      await page.keyboard.press("ArrowLeft");
      await waitForPanelWidth(page, "wb-right-panel", 736);
      await page.keyboard.press("ArrowRight");
      await waitForPanelWidth(page, "wb-right-panel", 720);

      const closing = await samplePanelMotion(page, "wb-right-panel", () =>
        page.click('#wb-right-panel button[title="收起面板"]'),
      );
      expect(closing.width).toBeGreaterThan(0);
      expect(closing.width).toBeLessThan(720);
      expect(closing.contentWidth).toBe(720);
      expect(closing.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "wb-right-panel", 0);
      expect(await page.$eval(rightToggle, (button: Element) => document.activeElement === button)).toBe(true);
      await page.keyboard.press("Enter");
      await waitForPanelWidth(page, "wb-right-panel", 720);

      // The compact layout overlays the conversation and leaves it at its available width.
      await page.setViewport({ width: 640, height: 900 });
      await waitForPanelWidth(page, "wb-right-panel", 592);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().right))
        .toBe(640);
      await page.click(picker);
      const popup = '[data-slot="popover-popup"]';
      const search = `${popup} input[aria-label="搜索变更文件"]`;
      await page.waitForFunction((selector) => document.activeElement?.matches(selector), {}, search);
      await page.type(search, "中文");
      await page.keyboard.press("Enter");
      await page.waitForSelector(search, { hidden: true });
      await patchContains("long line");
      expect(await page.$eval(patch, (pane) => pane.scrollWidth > pane.clientWidth && pane.scrollHeight > pane.clientHeight))
        .toBe(true);
      await page.click('#wb-right-panel button[aria-label="自动换行"]');
      expect(await page.$eval(patch, (pane) => pane.scrollWidth === pane.clientWidth)).toBe(true);
      await page.$eval(patch, (pane) => { pane.scrollTop = 220; });
      await page.click('#wb-right-panel button[aria-label="上一个文件"]');
      await patchContains("Change 31");
      expect(await page.$eval(patch, (pane) => pane.scrollTop)).toBe(0);
      await page.click('#wb-right-panel button[aria-label="下一个文件"]');
      fs.appendFileSync(longFile, "after refresh\n");
      await page.click(refresh);
      await patchContains("after refresh");
      expect(await page.$eval(`${selected} [title]`, (name) => name.getAttribute("title"))).toBe("zz docs/中文 file.md");
      await page.click('#wb-right-panel button[aria-label="引用该文件到输入框"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("中文 file.md"));
      fs.unlinkSync(longFile);
      await page.click(refresh);
      await patchContains("greeting = 'v7'");
      const overLimit = "y-over-limit.txt";
      fs.writeFileSync(path.join(editedWorktree, overLimit), `${"x".repeat(180)}\n`.repeat(3000));
      execFileSync("git", ["add", "--", overLimit], worktreePath);
      await page.click(refresh);
      await page.waitForFunction(() => document.querySelector('[data-testid="task-diff"]')?.textContent?.includes("Diff 已截断，预览不完整"));
      await page.click(picker);
      await page.waitForSelector(search, { visible: true });
      await page.type(search, "change-00");
      await page.keyboard.press("Enter");
      await patchContains("此文件的补丁未包含在预览中");
      execFileSync("git", ["restore", "--staged", "--", overLimit], worktreePath);
      fs.unlinkSync(path.join(editedWorktree, overLimit));
      await page.click(refresh);
      await patchContains("Change 0");
      await page.setViewport({ width: 1441, height: 900 });
      await waitForPanelWidth(page, "wb-right-panel", 582.5);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBe(582.5);
      await page.focus(separator);
      await page.keyboard.press("Home");
      await waitForPanelWidth(page, "wb-right-panel", 360);
      await page.keyboard.press("End");
      await waitForPanelWidth(page, "wb-right-panel", 582.5);
      expect(await page.$eval(separator, (grip) => grip.getAttribute("aria-valuenow"))).toBe("582.5");
      await page.click('[data-testid="sidebar-collapse-btn"]');
      await waitForPanelWidth(page, "wb-right-panel", 720.5);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBe(720.5);

      // Merge to main via the reopened panel.
      await page.click('[data-testid="task-diff-delivery"]');
      const checkpointTrigger = '[data-slot="menu-sub-trigger"]';
      await page.waitForSelector(checkpointTrigger, { visible: true });
      await page.hover(checkpointTrigger);
      const checkpoint = '[data-slot="menu-sub-content"] [role="menuitem"]';
      await page.waitForSelector(checkpoint, { visible: true });
      await page.click(checkpoint);
      await page.waitForFunction(() => document.querySelector('[role="alertdialog"]')?.textContent?.includes("确认回滚"));
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="alertdialog"]', { hidden: true });
      await page.click('[data-testid="task-diff-delivery"]');
      await page.waitForSelector('[data-testid="deliver-merge-open-btn"]');
      await page.click('[data-testid="deliver-merge-open-btn"]');
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]');
      // Opening the dialog must not call the model: fields hold the deterministic
      // fallback and generation stays behind the manual button.
      await page.waitForSelector('[data-testid="delivery-generate-btn"]', { visible: true });
      await page.waitForSelector('[data-testid="delivery-summarizer-select-trigger"]', { visible: true });
      expect(await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value.length)).toBeGreaterThan(0);
      expect(await page.$eval('[data-testid="delivery-body-input"]', (el) => (el as HTMLTextAreaElement).value)).toContain("hello.ts");
      expect(await page.$eval('[data-testid="delivery-generate-btn"]', (el) => el.textContent)).toContain("生成提交文本");
      await page.click('[data-testid="delivery-generate-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="delivery-generate-btn"]')?.textContent?.includes("重新生成"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="deliver-confirm-btn"]');

      // Verify code actually landed on main!
      await page.waitForFunction(
        () => document.body.innerText.includes("已 Squash 合入本地主干"),
        { timeout: 10_000 },
      );
      expect(fs.readFileSync(path.join(repoRoot, "hello.ts"), "utf8")).toContain("greeting = 'v7'");
      // Persisted local delivery receipt appears in the CenterStage delivery bar with target branch + short hash.
      const landedShortHash = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=8", "HEAD"], {
        encoding: "utf8",
      }).trim();
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      const receiptText = await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "");
      expect(receiptText).toContain("已合入本地主干");
      expect(receiptText).toContain("main");
      expect(receiptText).toContain(landedShortHash);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("opens coss AddProject and Settings dialogs in Hub mode without crashing", async () => {
    const repoRoot = makeTempGitRepo();
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2-Sol",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "medium",
            },
            {
              id: "gpt-6.1-terra",
              label: "GPT-6.1 Terra",
              tier: "balanced",
              source: "detected",
              supportedEfforts: ["low", "medium", "high"],
            },
          ],
        },
        {
          id: "agy",
          label: "Antigravity",
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "high",
            },
          ],
        },
      ],
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      // Verify coss primitives mounted (SegmentedControl + Composer)
      expect(await page.$('[data-slot="segmented-control"]')).not.toBeNull();
      expect(await page.$('[data-slot="composer"]')).not.toBeNull();

      // 1. Click Add Local Project button -> opens coss Dialog & loads /api/fs/browse cleanly
      await page.click('[data-testid="sidebar-add-project-btn"]');
      await page.waitForSelector('[data-testid="add-project-modal"]');
      await page.waitForSelector('[data-testid="fs-browse-list"]');
      await page.waitForFunction(
        () => {
          const input = document.querySelector<HTMLInputElement>('[data-testid="add-project-path"]');
          return Boolean(input && input.value.trim().length > 0);
        },
        { timeout: 10_000 },
      );

      // Navigate to temp repoRoot and add it
      await page.click('[data-testid="add-project-path"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="add-project-path"]', repoRoot);
      await page.click('[data-testid="add-project-submit-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="add-project-modal"]'),
        { timeout: 10_000 },
      );

      // Bottom-left settings opens Global Settings with left-right sidebar nav (not project settings).
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]');
      expect(await page.$('[data-testid="global-settings-modal"] [data-testid="settings-sidebar-nav"]')).not.toBeNull();
      expect(await page.$('[data-testid="global-settings-modal"] [data-slot="tabs-list"]')).toBeNull();
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-cli"]');
      await page.waitForSelector('[data-testid="global-pane-cli"]');
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-workspace"]');
      await page.waitForSelector('[data-testid="global-pane-workspace"]');
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      // Per-project settings opens via the project menu and uses left-right sidebar nav without legacy routing pickers.
      await page.click('[data-testid^="project-menu-btn-"]');
      await page.waitForSelector('[data-testid^="project-menu-settings-"]', { visible: true });
      await page.click('[data-testid^="project-menu-settings-"]');
      await page.waitForSelector('[data-testid="project-settings-modal"]');
      expect(await page.$('[data-testid="project-settings-modal"] [data-testid="settings-sidebar-nav"]')).not.toBeNull();
      expect(await page.$('[data-testid="project-settings-modal"] [data-slot="tabs-list"]')).toBeNull();
      expect(await page.$('[data-testid="route-select-reviewer-trigger"]')).toBeNull();
      expect(await page.$('[data-testid="route-select-summarizer-trigger"]')).toBeNull();
      expect(await page.$$('[data-field="route-model-select"]')).toHaveLength(0);

      const [saved] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PATCH" && res.url().includes("/api/project"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="project-settings-save"]'),
      ]);
      expect(saved.status(), await saved.text()).toBe(200);
      await page.waitForSelector('[data-testid="project-settings-modal"]', { hidden: true });
      const savedDisk = JSON.parse(fs.readFileSync(path.join(repoRoot, ".workbench/project.json"), "utf8"));
      expect(savedDisk.routing).toBeUndefined();
      expect(savedDisk.automation).toEqual({ autoCheck: true, autoHeal: true });

      // The Composer lists concrete models directly.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      expect(await page.$('[data-testid="composer-model-shortcuts"]')).toBeNull();
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      expect(
        await page.$eval(
          '[data-testid="composer-model-option-agy::gemini-4-neon"]',
          (element: Element) => element.querySelector("[data-vendor]")?.getAttribute("data-vendor"),
        ),
      ).toBe("google");
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes("agy/gemini-4-neon"),
        { timeout: 5_000 },
      );
      expect(
        await page.$eval(
          '[data-testid="composer-model-btn"]',
          (element: Element) => element.querySelector("[data-vendor]")?.getAttribute("data-vendor"),
        ),
      ).toBe("google");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("strips legacy routing on settings save and executes manual review from RightPanel and /review with selected models", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    fs.writeFileSync(
      projectFile,
      JSON.stringify({
        ...project,
        routing: {
          reviewer: {
            primary: { harness: "agy", model: "gemini-4-argon" },
            fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
          },
          summarizer: { harness: "codex", model: "gpt-6.1-terra" },
        },
        automation: { autoCheck: false, autoHeal: false, autoReview: true },
      }),
    );

    const created = await createTask(repoRoot, { title: "Manual review task" });
    await createTaskWorktree(repoRoot, created.id);

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("审查完成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "Antigravity",
          subscription: "CLI",
          installed: true,
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", tier: "sota", source: "detected" }],
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "CLI",
          installed: true,
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" },
            { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tier: "balanced", source: "detected" },
          ],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));
      await page.goto(server.url, { waitUntil: "networkidle0" });

      // Register the already-initialized repo through the Add Project dialog.
      await page.click('[data-testid="sidebar-add-project-btn"]');
      await page.waitForSelector('[data-testid="add-project-modal"]');
      await page.waitForSelector('[data-testid="fs-browse-list"]');
      await page.waitForFunction(
        () => {
          const input = document.querySelector<HTMLInputElement>('[data-testid="add-project-path"]');
          return Boolean(input && input.value.trim().length > 0);
        },
        { timeout: 10_000 },
      );
      await page.click('[data-testid="add-project-path"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="add-project-path"]', repoRoot);
      await page.click('[data-testid="add-project-submit-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="add-project-modal"]'),
        { timeout: 10_000 },
      );

      // Open project settings via project menu, add a Checks command, and save: legacy routing & autoReview are stripped cleanly.
      await page.click('[data-testid^="project-menu-btn-"]');
      await page.waitForSelector('[data-testid^="project-menu-settings-"]', { visible: true });
      await page.click('[data-testid^="project-menu-settings-"]');
      await page.waitForSelector('[data-testid="project-settings-modal"]');
      await page.click('[data-testid="project-settings-modal"] [data-testid="settings-nav-checks"]');
      await page.waitForSelector('[data-testid="project-add-check-btn"]', { visible: true });
      await page.click('[data-testid="project-add-check-btn"]');
      await page.waitForSelector('input[placeholder="名称（如 Typecheck）"]', { visible: true });
      await page.type('input[placeholder="名称（如 Typecheck）"]', "Smoke");
      await page.type('input[placeholder="命令（如 bun run typecheck）"]', "echo ok");

      const [saved] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PATCH" && res.url().includes("/api/project"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="project-settings-save"]'),
      ]);
      expect(saved.status(), await saved.text()).toBe(200);
      await page.waitForSelector('[data-testid="project-settings-modal"]', { hidden: true });

      const afterSave = JSON.parse(fs.readFileSync(projectFile, "utf8"));
      expect(afterSave.checks.commands.some((c: { command: string }) => c.command === "echo ok")).toBe(true);
      expect(afterSave.routing).toBeUndefined();
      expect(afterSave.automation).toEqual({ autoCheck: false, autoHeal: false });

      // Select task, open RightPanel Checks tab, pick codex/gpt-6.1-terra, and trigger manual review.
      await page.waitForSelector(`[data-testid="sidebar-task-${created.id}"]`);
      await page.click(`[data-testid="sidebar-task-${created.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.waitForSelector("#wb-right-panel-toggle");
      await page.click("#wb-right-panel-toggle");
      await page.waitForSelector('[data-testid="right-tab-checks"]');
      await page.click('[data-testid="right-tab-checks"]');
      await page.waitForSelector('[data-testid="manual-review-select-trigger"]');

      await page.click('[data-testid="manual-review-select-trigger"]');
      await page.waitForSelector('[data-testid="manual-review-select-search"]');
      await page.type('[data-testid="manual-review-select-search"]', "gpt-6.1-terra");
      await page.waitForSelector('[data-testid="manual-review-select-option-codex::gpt-6.1-terra"]');
      await page.click('[data-testid="manual-review-select-option-codex::gpt-6.1-terra"]');
      await page.waitForSelector('[data-testid="manual-review-select-search"]', { hidden: true, timeout: 5_000 });

      await page.click('[data-testid="manual-review-btn"]');
      await waitForRunCount(repoRoot, created.id, 1);
      expect(getTask(repoRoot, created.id).state.runs.at(-1)).toMatchObject({
        action: "review",
        harness: "codex",
        model: "gpt-6.1-terra",
      });
      // Choosing a review model saves only to browser localStorage, never to project.json.
      expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toBeUndefined();

      // Now select agy/gemini-4-neon in Composer and run /review: it uses Composer's selected model.
      await waitForComposerSettled(page);
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4-neon");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes("agy/gemini-4-neon"),
        { timeout: 5_000 },
      );
      await page.type('[data-testid="composer-input"]', "/review");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForRunCount(repoRoot, created.id, 2);
      expect(getTask(repoRoot, created.id).state.runs.at(-1)).toMatchObject({
        action: "review",
        harness: "agy",
        model: "gemini-4-neon",
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("dispatches to the latest run's model while task detail is still loading", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7LazyDetail",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const created = await createTask(repoRoot, { title: "Lazy detail task" });
    const taskId = created.id;
    await createTaskWorktree(repoRoot, taskId);

    const spawnedTargets: Array<{ harness: string; model: string }> = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        spawnedTargets.push({ harness: ctx.target.harness, model: ctx.target.model });
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已处理。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "none",
          installed: true,
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
        {
          id: "agy",
          label: "AGY",
          subscription: "none",
          installed: true,
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", tier: "sota", source: "detected" }],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    // Seed the latest conversation run on AGY, distinct from the CLI default (codex).
    await executor.dispatchTaskTurn(repoRoot, taskId, {
      text: "先跑一轮",
      runnerOverride: { harness: "agy", model: "gemini-4-neon" },
    });
    await waitForRunCount(repoRoot, taskId, 1);
    expect(getTask(repoRoot, taskId).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-neon",
    });
    spawnedTargets.length = 0;

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const dispatchBodies: Array<Record<string, unknown>> = [];
    let releaseDispatch: (() => void) | null = null;
    const dispatchSeen = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));
      await page.setRequestInterception(true);
      let delayedDetail = false;
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (request.method() === "POST" && url.pathname === `/api/tasks/${taskId}/turns`) {
          dispatchBodies.push(JSON.parse(request.postData() ?? "{}"));
          releaseDispatch?.();
        }
        if (request.method() === "GET" && url.pathname === `/api/tasks/${taskId}` && !delayedDetail) {
          // Hold the detail response so the Composer sees an empty run history.
          delayedDetail = true;
          setTimeout(() => void request.continue(), 1500);
          return;
        }
        void request.continue();
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`);
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      // Selection is committed while the detail request is still pending.
      await page.waitForFunction(
        (sel: string) => document.querySelector(sel)?.classList.contains("bg-accent") === true,
        { timeout: 5_000 },
        `[data-testid="sidebar-task-${taskId}"]`,
      );
      await page.type('[data-testid="composer-input"]', "详情加载中发送");
      await page.click('[data-testid="composer-send-btn"]');
      await dispatchSeen;
      await waitForRunCount(repoRoot, taskId, 2);

      expect(dispatchBodies.at(-1)?.runnerOverride).toBeUndefined();
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon" });
      expect(getTask(repoRoot, taskId).state.runs.at(-1)).toMatchObject({
        action: "turn",
        harness: "agy",
        model: "gemini-4-neon",
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("keeps sidebar task row heights stable on hover with and without diff stats", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const clean = await createTask(repoRoot, { title: "Clean task" });
    const changed = await createTask(repoRoot, { title: "Changed task" });
    const worktree = await createTaskWorktree(repoRoot, changed.id);
    fs.appendFileSync(path.join(worktree.path!, "hello.ts"), "export const anotherGreeting = 'hello';\n");
    await getTaskDiff(repoRoot, changed.id);

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        // Headless Chromium otherwise reports no hover-capable pointer.
        "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      ],
    });
    try {
      const page = await browser.newPage();
      await page.goto(server.url, { waitUntil: "networkidle0" });

      for (const task of [clean, changed]) {
        const selector = `[data-testid="sidebar-task-${task.id}"]`;
        const row = (await page.waitForSelector(selector))!;
        const readRow = () => row.evaluate((el: HTMLElement) => ({
          height: el.getBoundingClientRect().height,
          showsDiff: el.innerText.includes("+1"),
        }));
        const idle = await readRow();
        expect(idle.showsDiff).toBe(task === changed);

        await row.hover();
        await page.waitForFunction((sel: string) => document.querySelector(sel)?.matches(":hover"), {}, selector);
        expect(await readRow()).toEqual({ height: idle.height, showsDiff: false });
        await page.mouse.move(0, 0);
        await page.waitForFunction((sel: string) => !document.querySelector(sel)?.matches(":hover"), {}, selector);
        expect(await readRow()).toEqual(idle);
      }

      const changedRow = `[data-testid="sidebar-task-${changed.id}"]`;
      await page.hover(changedRow);
      await page.click(`${changedRow} button[aria-label="任务操作"]`);
      await page.waitForSelector('[role="menu"]', { visible: true });
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("refreshes the open Diff panel live while an agent run keeps editing files", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "LiveDiff",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Live diff task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);

    let releaseSecondWrite: () => void = () => {};
    let releaseFinish: () => void = () => {};
    const secondWriteGate = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve;
    });
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const editOnce = (callId: string, marker: string): boolean => {
            options.onTraceEvent({
              type: "tool.start",
              turnIndex: 1,
              callId,
              toolName: "edit_file",
              category: "write",
              summary: `编辑 hello.ts ${marker}`,
              filesTouched: ["hello.ts"],
            });
            if (!options.onApprovalRequest({ protocol: "acp", kind: "file_write" })) return false;
            fs.writeFileSync(path.join(options.cwd, "hello.ts"), `export const greeting = '${marker}';\n`, "utf8");
            options.onTraceEvent({
              type: "tool.end",
              turnIndex: 1,
              callId,
              toolName: "edit_file",
              category: "write",
              summary: `编辑 hello.ts ${marker}`,
              filesTouched: ["hello.ts"],
            });
            return true;
          };
          if (!editOnce("c1", "live-1")) return { exitCode: 1 };
          await secondWriteGate;
          if (!editOnce("c2", "live-2")) return { exitCode: 1 };
          await finishGate;
          options.onReplyText("已动态更新到 live-2。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]');
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();

      // Dispatch a turn through the same API path the composer uses; the mock
      // driver writes live-1, then parks on the second-write gate mid-run.
      const dispatch = await fetch(`${server.url}/api/tasks/${task.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "把 greeting 动态更新到 live-2", mode: "auto", dispatch: "send" }),
      });
      expect(dispatch.ok).toBe(true);

      const helloPath = path.join(worktree.path!, "hello.ts");
      const writeDeadline = Date.now() + 8_000;
      while (Date.now() < writeDeadline && !fs.readFileSync(helloPath, "utf8").includes("live-1")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(fs.readFileSync(helloPath, "utf8")).toContain("live-1");

      // Open the Diff panel mid-run and see the first edit.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("live-1"),
        { timeout: 10_000 },
      );

      // Second edit lands while the run is still gated (no reply, no run.ended):
      // the open panel must refresh on its own, without clicking 刷新 Diff.
      releaseSecondWrite();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("live-2"),
        { timeout: 10_000 },
      );
      expect(
        await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? ""),
      ).not.toContain("已动态更新到 live-2");

      releaseFinish();
      await waitForRunCount(repoRoot, task.id, 1);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseSecondWrite();
      releaseFinish();
      await browser.close();
    }
  }, 30_000);

  runTest("refreshes the open Diff panel and header pill by polling when the agent edits without tool events", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SilentDiff",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Silent diff task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);

    let releaseSecondWrite: () => void = () => {};
    let releaseFinish: () => void = () => {};
    const secondWriteGate = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve;
    });
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });

    // 完全静默的 driver：只写文件，不发送任何 tool.start/tool.end 等结构化
    // 事件，事件驱动刷新无法触发，只能靠运行期轮询兜底。
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const helloPath = path.join(options.cwd, "hello.ts");
          fs.writeFileSync(helloPath, "export const greeting = 'silent-1';\n", "utf8");
          await secondWriteGate;
          fs.writeFileSync(
            helloPath,
            [
              "export const greeting = 'silent-2';",
              "export const silentExtra1 = 1;",
              "export const silentExtra2 = 2;",
              "export const silentExtra3 = 3;",
              "export const silentExtra4 = 4;",
              "",
            ].join("\n"),
            "utf8",
          );
          await finishGate;
          options.onReplyText("已静默更新到 silent-2。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]');
      // 尚未 dispatch 时没有改动，顶栏不显示空的 Diff 胶囊。
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();

      const dispatch = await fetch(`${server.url}/api/tasks/${task.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "把 greeting 静默更新到 silent-2", mode: "auto", dispatch: "send" }),
      });
      expect(dispatch.ok).toBe(true);

      const helloPath = path.join(worktree.path!, "hello.ts");
      const writeDeadline = Date.now() + 8_000;
      while (Date.now() < writeDeadline && !fs.readFileSync(helloPath, "utf8").includes("silent-1")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(fs.readFileSync(helloPath, "utf8")).toContain("silent-1");

      // 打开 Diff 面板：面板内容与工具栏统计都应跟上第一次静默写入（+1 -1），且展开时隐藏顶栏胶囊。
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("silent-1"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      await page.waitForFunction(
        () => (document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+1"),
        { timeout: 10_000 },
      );

      // 第二次静默写入落在门控内、运行未结束、也无任何工具事件：
      // 面板只能靠运行期轮询同步更新到新统计（+5 -1）；收起面板后顶栏胶囊同步展示最新统计。
      releaseSecondWrite();
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="task-diff-patch"]')?.textContent ?? "").includes("silent-2") &&
          (document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+5") &&
          !(document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+1"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="header-diff-pill"]')?.textContent ?? "").includes("+5"),
        { timeout: 10_000 },
      );
      expect(getTask(repoRoot, task.id).state.runs.at(-1)?.status).toBe("running");
      expect(
        await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? ""),
      ).not.toContain("已静默更新到 silent-2");

      releaseFinish();
      await waitForRunCount(repoRoot, task.id, 1);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseSecondWrite();
      releaseFinish();
      await browser.close();
    }
  }, 30_000);

  runTest("keeps keyboard focus on the sidebar toggle button through collapse and re-expand", async () => {
    const repoRoot = makeTempGitRepo();
    const executor = new HubExecutor({ initialHarnesses: [] });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="wb-sidebar"]');

      // Collapse via keyboard: focus must move to the newly rendered expand toggle.
      await page.focus('[data-testid="sidebar-collapse-btn"]');
      const closing = await samplePanelMotion(page, "wb-sidebar", () => page.keyboard.press("Enter"));
      expect(closing.width).toBeGreaterThan(0);
      expect(closing.width).toBeLessThan(closing.contentWidth);
      expect(closing.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "wb-sidebar", 0);
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "sidebar-expand-btn",
      );

      // Re-expand via keyboard: focus must move back to the collapse toggle inside the sidebar.
      const opening = await samplePanelMotion(page, "wb-sidebar", () => page.keyboard.press("Enter"));
      expect(opening.width).toBeGreaterThan(0);
      expect(opening.width).toBeLessThan(opening.contentWidth);
      expect(opening.contentWidth).toBe(closing.contentWidth);
      expect(opening.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "wb-sidebar", opening.contentWidth);
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") === "sidebar-collapse-btn" &&
          Boolean(document.activeElement?.closest('[data-testid="wb-sidebar"]')),
      );

      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.keyboard.press("Enter");
      expect(await page.$eval("#wb-sidebar", (panel: Element) => panel.getBoundingClientRect().width)).toBe(0);
      await page.keyboard.press("Enter");
      expect(await page.$eval("#wb-sidebar", (panel: Element) => panel.getBoundingClientRect().width)).toBe(opening.contentWidth);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("answers an agent question and renders expandable independent execution step rows", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StepsAndElicitationDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const command = "grep -n sidebar src/web/stores/uiStore.ts";

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onDelta("thinking", "先读取 uiStore 并检索相关组件");
          options.onTraceEvent({
            type: "thinking",
            turnIndex: 1,
            text: "先读取 uiStore 并检索相关组件",
          });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "step-read-1",
            toolName: "read_file",
            category: "read",
            summary: "读取 src/web/stores/uiStore.ts",
            inputText: '{"path":"src/web/stores/uiStore.ts"}',
            filesTouched: ["src/web/stores/uiStore.ts"],
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "step-read-1",
            toolName: "read_file",
            category: "read",
            summary: "读取 src/web/stores/uiStore.ts",
            output: "export const useUiStore = create(...);",
            durationMs: 120,
            filesTouched: ["src/web/stores/uiStore.ts"],
          });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "step-cmd-2",
            toolName: "bash",
            category: "bash",
            summary: command,
            inputText: command,
          });
          options.onDelta("text", "正在检查侧边栏状态定义。");

          const response = await options.onElicitationRequest?.({
            message: "要检查哪个侧边栏状态？",
            requestedSchema: {
              type: "object",
              properties: { state: { type: "string", title: "状态", enum: ["sidebarOpen", "sidebarClosed"] } },
              required: ["state"],
            },
          });
          const state = response?.action === "accept" ? response.content?.state : undefined;

          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "step-cmd-2",
            toolName: "bash",
            category: "bash",
            summary: command,
            output: `已检查 ${state}`,
            durationMs: 340,
          });
          options.onReplyText("已完成检查，所有步骤均已独立展示并支持展开查看。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 860 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-input"]');

      await page.type('[data-testid="composer-input"]', "检查侧边栏状态并执行 grep 命令");
      await page.click('[data-testid="composer-send-btn"]');

      // The question and live execution steps are both visible while the run waits for an answer.
      const questionCard = '[data-testid^="elicitation-card-"]';
      const question = await page.waitForSelector(questionCard, { timeout: 10_000 });
      expect(await question!.evaluate((el: Element) => el.textContent)).toContain("要检查哪个侧边栏状态？");
      await page.waitForSelector('[data-testid="live-execution-steps"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-step-step-read-1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-step-step-cmd-2"]', { timeout: 10_000 });

      // Live rows and the block can be expanded and collapsed before answering.
      await page.click('[data-testid="execution-step-toggle-step-read-1"]');
      await page.waitForSelector('[data-testid="execution-step-detail-step-read-1"]');
      const detailText = await page.$eval(
        '[data-testid="execution-step-detail-step-read-1"]',
        (el: Element) => el.textContent ?? "",
      );
      expect(detailText).toContain("useUiStore");

      await page.click('[data-testid="execution-step-toggle-step-read-1"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="execution-step-detail-step-read-1"]'));

      // Collapse entire live steps block, then expand it again.
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        return trigger?.textContent?.includes("展开");
      });
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        return trigger?.textContent?.includes("收起");
      });

      const choose = await page.waitForFunction((selector: string) =>
        Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`))
          .find((button) => button.textContent === "sidebarClosed"), {}, questionCard);
      await choose.asElement()!.click();
      const confirm = await page.waitForFunction((selector: string) =>
        Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`))
          .find((button) => button.textContent === "确认并继续"), {}, questionCard);
      await confirm.asElement()!.click();
      await page.waitForSelector(questionCard, { hidden: true });

      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("所有步骤均已独立展示"),
        { timeout: 10_000 },
      );

      // Latest completed message shows independent step rows and supports expanding detail & folding block.
      await page.waitForSelector('[data-testid="message-execution-steps"]');
      await page.waitForSelector('[data-testid="execution-step-step-cmd-2"]');
      await page.click('[data-testid="execution-step-toggle-step-cmd-2"]');
      await page.waitForSelector('[data-testid="execution-step-detail-step-cmd-2"]');
      const completedDetail = await page.$eval(
        '[data-testid="execution-step-detail-step-cmd-2"]',
        (el: Element) => el.textContent ?? "",
      );
      expect(completedDetail).toContain("已检查 sidebarClosed");

      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="message-execution-steps-trigger"]');
        return trigger?.textContent?.includes("展开");
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("supports selecting multiple heterogeneous review findings and batch sending them to the lead agent", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7ReviewBatchDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const created = await createTask(repoRoot, { title: "Review Batch Task" });
    const taskId = created.id;
    const reviewReport = {
      id: "rev-batch-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5.4",
      verdict: "block" as const,
      summary: "发现 3 处需要处理的问题",
      markdown: "审查发现以下问题，请按优先级修复。",
      findings: [
        {
          id: "F-1",
          severity: "high" as const,
          title: "边界条件未校验",
          detail: "空数组输入会导致越界",
          suggestion: "在入口处提前返回空列表",
          files: ["src/foo.ts"],
        },
        {
          id: "F-2",
          severity: "medium" as const,
          title: "异步错误未捕获",
          detail: "Promise rejection 未处理",
          suggestion: "补充 try/catch 并向上透传错误",
          files: ["src/bar.ts"],
        },
        {
          id: "F-3",
          severity: "low" as const,
          title: "日志文案不清晰",
          detail: "缺少任务 ID 上下文",
          suggestion: "在日志中附带 taskId",
        },
      ],
      reviewedCodeTreeHash: null,
      reviewedAt: Date.now(),
    };
    await recordTaskReview(repoRoot, taskId, reviewReport);
    const { message: reviewMsg } = await appendTaskMessage(repoRoot, taskId, {
      role: "reviewer",
      text: reviewReport.markdown,
      reviewReport,
    });

    const receivedPrompts: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        receivedPrompts.push(options.prompt);
        const reply = `已收到并完成修复（第 ${receivedPrompts.length} 轮）。`;
        const done = (async () => {
          options.onReplyText(reply);
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => reply,
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      hubMode: false,
      writeDiscovery: false,
      port: 0,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`);
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);

      const batchBtnSel = `[data-testid="review-fix-selected-${reviewMsg.id}"]`;
      const selectAllSel = `[data-testid="review-select-all-${reviewMsg.id}"]`;
      const item1CheckboxSel = `[data-testid="review-finding-checkbox-${reviewMsg.id}-1"]`;

      await page.waitForSelector(batchBtnSel);

      // Default: all 3 findings selected -> button offers batch fixing all 3.
      const initialBtnText = await page.$eval(batchBtnSel, (el: Element) => el.textContent?.trim() ?? "");
      expect(initialBtnText).toContain("全部让主程修复 (3)");

      // Uncheck the second finding (F-2) -> indeterminate select-all, button updates to 2 selected.
      await page.click(item1CheckboxSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("让主程修复所选 (2)"),
        {},
        batchBtnSel,
      );
      const isIndeterminate = await page.$eval(selectAllSel, (el: Element) => el.hasAttribute("data-indeterminate"));
      expect(isIndeterminate).toBe(true);

      // Click batch fix -> dispatches a single combined prompt with F-1 and F-3 (without F-2).
      await page.click(batchBtnSel);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已收到并完成修复（第 1 轮）"),
        { timeout: 10_000 },
      );

      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]).toContain("请一并修复异构审查中指出的以下 2 个问题");
      expect(receivedPrompts[0]).toContain("[F-1] 边界条件未校验");
      expect(receivedPrompts[0]).toContain("[F-3] 日志文案不清晰");
      expect(receivedPrompts[0]).not.toContain("[F-2] 异步错误未捕获");

      // Clicking select-all from indeterminate restores all 3 selected, then unchecking all disables batch button.
      await page.$eval(selectAllSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(selectAllSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("全部让主程修复 (3)"),
        {},
        batchBtnSel,
      );
      await page.click(selectAllSel);
      await page.waitForFunction(
        (sel: string) => {
          const btn = document.querySelector<HTMLButtonElement>(sel);
          return Boolean(btn?.disabled && btn.textContent?.includes("让主程修复所选 (0)"));
        },
        {},
        batchBtnSel,
      );

      // Single-item fix button still works independently even when 0 checkboxes are selected.
      const item1FixSel = `[data-testid="review-fix-item-${reviewMsg.id}-1"]`;
      await page.$eval(item1FixSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(item1FixSel);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已收到并完成修复（第 2 轮）"),
        { timeout: 10_000 },
      );
      expect(receivedPrompts.length).toBe(2);
      expect(receivedPrompts[1]).toContain("请修复审查中指出的问题 [F-2] 异步错误未捕获");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("scrolls composer slash and mention menus to keep the active item visible", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    for (let i = 0; i < 14; i++) {
      const name = `demo-skill-${String(i).padStart(2, "0")}`;
      const dir = path.join(repoRoot, ".workbench", "skills", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Demo skill ${i}\n---\n\nDemo body.\n`);
    }
    const task = await createTask(repoRoot, { title: "Scroll menu task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const manyDir = path.join(worktree.path!, "many");
    fs.mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 24; i++) {
      fs.writeFileSync(path.join(manyDir, `file-${String(i).padStart(2, "0")}.ts`), "export {};\n");
    }

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]');

      const readMenu = (testId: string) =>
        page.$eval(`[data-testid="${testId}"]`, (menu: Element) => {
          const viewport = menu.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
          const buttons = Array.from(menu.querySelectorAll("button"));
          const activeIndex = buttons.findIndex((button) => button.classList.contains("bg-accent"));
          const active = buttons[activeIndex];
          if (!active) return { count: buttons.length, activeIndex, visible: false, scrollTop: viewport.scrollTop };
          const viewportRect = viewport.getBoundingClientRect();
          const activeRect = active.getBoundingClientRect();
          return {
            count: buttons.length,
            activeIndex,
            visible: activeRect.top >= viewportRect.top - 0.5 && activeRect.bottom <= viewportRect.bottom + 0.5,
            scrollTop: viewport.scrollTop,
          };
        });

      const pressArrowDown = async (times: number) => {
        for (let i = 0; i < times; i++) await page.keyboard.press("ArrowDown");
      };

      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="composer-slash-menu"] button').length > 9,
      );
      await pressArrowDown(12);
      const slash = await readMenu("composer-slash-menu");
      expect(slash.activeIndex).toBe(12);
      expect(slash.visible).toBe(true);
      expect(slash.scrollTop).toBeGreaterThan(0);
      await page.keyboard.press("Escape");

      await page.click('[data-testid="composer-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="composer-input"]', "@");
      await page.waitForSelector('[data-testid="composer-mention-menu"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="composer-mention-menu"] button').length > 9,
      );
      await pressArrowDown(12);
      const mention = await readMenu("composer-mention-menu");
      expect(mention.activeIndex).toBe(12);
      expect(mention.visible).toBe(true);
      expect(mention.scrollTop).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("snaps to the newest message when switching between cached conversations", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const taskA = await seedLongConversation(repoRoot, "Cached A", "SESSION-ALPHA");
    const taskB = await seedLongConversation(repoRoot, "Cached B", "SESSION-BETA");

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      const openTask = async (id: string, marker: string) => {
        await page.waitForSelector(`[data-testid="sidebar-task-${id}"]`);
        await page.click(`[data-testid="sidebar-task-${id}"]`);
        await page.waitForFunction(
          (text: string) => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(text),
          { timeout: 10_000 },
          marker,
        );
      };

      // Warm both detail caches so the final switch reuses identical-length cached message lists.
      await openTask(taskA.id, "SESSION-ALPHA");
      await openTask(taskB.id, "SESSION-BETA");
      await openTask(taskA.id, "SESSION-ALPHA");

      // Browse history far from the bottom: the jump button must appear.
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedDistance(page)).toBeGreaterThan(500);

      // Switching to the cached, equally sized conversation must land on its newest content.
      await openTask(taskB.id, "SESSION-BETA");
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("lets a small wheel scroll pause following while the reply grows", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await seedLongConversation(repoRoot, "Streaming task", "STREAM-MARKER");
    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "headless_cli",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText("Streaming complete");
            return { exitCode: 0 };
          }),
          cancel: finish.resolve,
          steer: async () => ({ accepted: true, mode: "native_mid_turn" }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.type('[data-testid="composer-input"]', "Stream a reply");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit = await stream.promise;
      emit("Initial streamed text");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Initial streamed text"));
      await waitForFeedBottom(page);

      const { x, y } = await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await page.mouse.move(x, y);
      await page.mouse.wheel({ deltaY: -40 });
      await page.waitForFunction((selector: string) => {
        const viewport = document.querySelector<HTMLElement>(selector)!;
        const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
        return distance >= 39 && distance <= 41;
      }, { timeout: 2000 }, FEED_VIEWPORT);
      const readingTop = await readFeedScrollTop(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      emit("\n\n" + "More streamed text.\n\n".repeat(8) + "Streamed tail marker");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Streamed tail marker"));
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedDistance(page)).toBeGreaterThan(80);
      expect(await readFeedScrollTop(page)).toBeCloseTo(readingTop, 0);

      // Returning to the actual bottom re-enables following for the next streamed block.
      await page.mouse.wheel({ deltaY: 1000 });
      await waitForFeedBottom(page);
      emit("\n\nAnother streamed block.");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Another streamed block."));
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });
    } finally {
      finish.resolve();
      await browser.close();
    }
  }, 30_000);

  runTest("keeps background status visible from main run exit through slow checks and settles without auto-review", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "slow", name: "SlowCheck", command: "sleep 2 && echo ok", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: false },
    });
    const task = await seedLongConversation(repoRoot, "Pipeline visibility", "PIPE-MARKER");
    await createTaskWorktree(repoRoot, task.id);
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities,
        done: (async () => {
          fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'v7';\n", "utf8");
          options.onReplyText("已更新。");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
        flush: () => {},
        readReplyTail: () => "",
      }),
    };
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.type('[data-testid="composer-input"]', "更新 greeting");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');

      // Main run exits: the checks phase banner takes over with no idle gap.
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pipeline-phase-stream"]')?.textContent?.includes("SlowCheck"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="live-run-stream"]')).toBeNull();
      // Composer reflects the busy-but-not-running state: queue hint, no stop button.
      expect(await page.$('[data-testid="composer-stop-btn"]')).toBeNull();
      const placeholder = await page.$eval(
        '[data-testid="composer-input"]',
        (el: Element) => el.getAttribute("placeholder") ?? "",
      );
      expect(placeholder).toContain("待发队列");

      // Once checks complete, the phase banner clears and no automatic review starts.
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("项目 Checks"),
        { timeout: 15_000 },
      );
      await page.waitForFunction(() => !document.querySelector('[data-testid="pipeline-phase-stream"]'), {
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="live-run-stream"]')).toBeNull();
      expect(getTask(repoRoot, task.id).state.latestReview).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("keeps heal preparation visible with a stale task detail until the heal run card takes over", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "healed", name: "HealedCheck", command: "grep -q healed hello.ts", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true },
    });
    const task = await seedLongConversation(repoRoot, "Heal preparation visibility", "HEAL-MARKER");
    await createTaskWorktree(repoRoot, task.id);

    const healProbeGate = Promise.withResolvers<void>();
    const healProbeEntered = Promise.withResolvers<void>();
    const finishHeal = Promise.withResolvers<void>();
    let holdLockPromise: Promise<void> | undefined;
    let attachCount = 0;
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        attachCount += 1;
        const isHeal = attachCount > 1;
        return {
          driverId: "headless_cli",
          capabilities,
          done: (async () => {
            if (isHeal) {
              await finishHeal.promise;
              fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'healed';\n", "utf8");
              options.onReplyText("已修复。");
            } else {
              fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'broken';\n", "utf8");
              options.onReplyText("已更新。");
            }
            return { exitCode: 0 };
          })(),
          cancel: finishHeal.resolve,
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "pipeline.phase" && ev.phase === "heal_prepare" && !holdLockPromise) {
          holdLockPromise = withProjectWriteLock(repoRoot, async () => {
            healProbeEntered.resolve();
            await healProbeGate.promise;
          });
        }
      },
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    // Held detail responses keep the cached detail at its pre-run idle snapshot
    // (isRunning: false), so the heal_prepare phase alone must signal busy.
    let holdDetail = false;
    const heldDetailRequests: HTTPRequest[] = [];
    const releaseHeldDetails = () => {
      holdDetail = false;
      for (const request of heldDetailRequests.splice(0)) {
        void request.continue().catch(() => {});
      }
    };
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.setRequestInterception(true);
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (holdDetail && request.method() === "GET" && url.pathname === `/api/tasks/${task.id}`) {
          heldDetailRequests.push(request);
          return;
        }
        void request.continue();
      });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("HEAL-MARKER"),
        { timeout: 10_000 },
      );

      holdDetail = true;
      await page.type('[data-testid="composer-input"]', "更新 greeting");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');

      // Failing Checks trigger auto-heal; preparation is held open here.
      await Promise.race([
        healProbeEntered.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for heal preparation")), 10_000)),
      ]);

      // No active run and the cached detail still says idle, yet the busy
      // phase must stay visible and the Composer must stay in queue mode.
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pipeline-phase-stream"]')?.textContent?.includes("正在准备自动修复"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="live-run-stream"]')).toBeNull();
      expect(await page.$('[data-testid="composer-stop-btn"]')).toBeNull();
      const placeholder = await page.$eval(
        '[data-testid="composer-input"]',
        (el: Element) => el.getAttribute("placeholder") ?? "",
      );
      expect(placeholder).toContain("待发队列");

      // Releasing preparation lets the heal run card take over from the phase.
      healProbeGate.resolve();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("自动修复中"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(() => !document.querySelector('[data-testid="pipeline-phase-stream"]'), {
        timeout: 5000,
      });

      releaseHeldDetails();
      finishHeal.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("HealedCheck"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(() => !document.querySelector('[data-testid="pipeline-phase-stream"]'), {
        timeout: 10_000,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      healProbeGate.resolve();
      finishHeal.resolve();
      releaseHeldDetails();
      await browser.close();
    }
  }, 30_000);

  runTest("keeps following the bottom when content grows during the jump animation", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Growing task", "GROWTH-MARKER");

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      // Move back to the top as soon as initial layout has pinned the new conversation,
      // before the browser can deliver a separate scroll event for that initial position.
      await page.evaluate((selector: string) => {
        const attached = new MutationObserver(() => {
          const viewport = document.querySelector<HTMLElement>(selector);
          if (!viewport) return;
          attached.disconnect();
          const positioned = new ResizeObserver(() => {
            const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
            if (viewport.scrollTop < 500 || distance > 2) return;
            positioned.disconnect();
            viewport.scrollTo({ top: 0, behavior: "instant" });
          });
          positioned.observe(viewport);
          positioned.observe(viewport.firstElementChild!);
        });
        attached.observe(document.body, { childList: true, subtree: true });
      }, FEED_VIEWPORT);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedScrollTop(page)).toBe(0);

      // Register the growth trigger before clicking: only grow once the viewport has started
      // moving down but is still far from the original bottom, proving the animation is live.
      // A separate evaluate after the click could land after the smooth scroll has finished.
      await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
        );
        const content = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-content"] > div',
        );
        if (!viewport || !content) throw new Error("message feed missing");
        const startTop = viewport.scrollTop;
        const growth = { applied: false };
        (window as unknown as { __feedGrowth?: typeof growth }).__feedGrowth = growth;
        const onScroll = () => {
          const moved = viewport.scrollTop > startTop;
          const remaining = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
          if (!moved || remaining <= 80) return;
          viewport.removeEventListener("scroll", onScroll);
          content.style.minHeight = `${content.getBoundingClientRect().height + 600}px`;
          growth.applied = true;
        };
        viewport.addEventListener("scroll", onScroll, { passive: true });
      });

      await page.click('[data-testid="scroll-to-bottom-btn"]');

      await waitForFeedBottom(page);
      const growthApplied = await page.evaluate(
        () => Boolean((window as unknown as { __feedGrowth?: { applied: boolean } }).__feedGrowth?.applied),
      );
      expect(growthApplied).toBe(true);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("hides the jump button when content shrinks back inside the viewport", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Shrinking task", "SHRINK-MARKER");

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="message-feed"]');
      await waitForFeedBottom(page);

      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });

      // Collapse the conversation so it fits without scrolling. The distance drops to 0 without
      // any scroll event, so the button state must sync from the content resize alone.
      await page.evaluate(() => {
        const content = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-content"] > div',
        );
        if (!content) throw new Error("message content missing");
        content.style.height = "240px";
        content.style.overflow = "hidden";
      });
      await page.waitForFunction(
        (selector: string) => {
          const viewport = document.querySelector<HTMLElement>(selector);
          return Boolean(viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2);
        },
        { timeout: 2000 },
        FEED_VIEWPORT,
      );
      await page.waitForFunction(() => document.querySelector('[data-testid="scroll-to-bottom-btn"]') === null, {
        timeout: 2000,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("stays pinned to the bottom and refreshes the jump button when the viewport shrinks", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Resize task", "RESIZE-MARKER");

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="message-feed"]');
      await waitForFeedBottom(page);

      const originalHeight = await page.$eval(FEED_VIEWPORT, (el: Element) => (el as HTMLElement).clientHeight);
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const viewport = el as HTMLElement;
        viewport.style.maxHeight = `${viewport.clientHeight - 150}px`;
      });
      await page.waitForFunction(
        (previous: number) => {
          const viewport = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          return Boolean(viewport && viewport.clientHeight <= previous - 100);
        },
        { timeout: 2000 },
        originalHeight,
      );

      // Following state: shrinking the viewport keeps the newest content pinned and the button hidden.
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      // Browsing history: shrinking the viewport keeps the jump button visible.
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      const browsingHeight = await page.$eval(FEED_VIEWPORT, (el: Element) => (el as HTMLElement).clientHeight);
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const viewport = el as HTMLElement;
        viewport.style.maxHeight = `${viewport.clientHeight - 80}px`;
      });
      await page.waitForFunction(
        (previous: number) => {
          const viewport = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          return Boolean(viewport && viewport.clientHeight <= previous - 60);
        },
        { timeout: 2000 },
        browsingHeight,
      );
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).not.toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("renders both projects before background model discovery finishes", async () => {
    const workbench = makeTempGitRepo();
    const reader = makeSiblingGitRepo(workbench, "reader");
    await initProject(workbench, { name: "Workbench" });
    await initProject(reader, { name: "Reader" });
    registerHubProject(workbench);
    registerHubProject(reader, { activate: false });

    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<HarnessInfo[]>();
    const executor = new HubExecutor({
      harnessProbe: () => {
        started.resolve();
        return pending.promise;
      },
    });
    const server = await startWorkbenchServer({
      root: workbench,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);
    try {
      await started.promise;
      const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
      const browser = await puppeteer.launch({
        executablePath: browserEnv!.chromePath,
        headless: browserEnv!.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      try {
        const page = await browser.newPage();
        await page.goto(server.url, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => {
          const sidebar = document.getElementById("wb-sidebar")?.innerText.toLowerCase() ?? "";
          return sidebar.includes("workbench") && sidebar.includes("reader");
        }, { timeout: 5000 });
      } finally {
        await browser.close();
      }
    } finally {
      pending.resolve([]);
    }
  }, 15_000);

  runTest("remembers the last explicitly chosen model per project for new tasks", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "Alpha",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const repoRootB = makeSiblingGitRepo(repoRoot, "repo-b");
    await initProject(repoRootB, {
      name: "Beta",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const spawnedTargets: Array<{ harness: string; model: string; reasoningEffort?: string }> = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        spawnedTargets.push({
          harness: ctx.target.harness,
          model: ctx.target.model,
          ...(ctx.target.reasoningEffort ? { reasoningEffort: ctx.target.reasoningEffort } : {}),
        });
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已处理。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2-Sol",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "medium",
            },
          ],
        },
        {
          id: "agy",
          label: "Antigravity",
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "high",
            },
          ],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const addProject = async (root: string, name: string) => {
      const res = await fetch(`${server.url}/api/hub/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root, name, activate: false }),
      });
      const body = (await res.json()) as { project: { id: string } };
      expect(res.status).toBe(201);
      return body.project.id;
    };
    const projectAId = await addProject(repoRoot, "Alpha");
    const projectBId = await addProject(repoRootB, "Beta");
    await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(projectAId)}/activate`, { method: "POST" });

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');

      const modelButtonShows = (label: string) =>
        page.waitForFunction(
          (text: string) => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes(text) === true,
          { timeout: 10_000 },
          label,
        );
      const effortButtonShows = (label: string) =>
        page.waitForFunction(
          (text: string) => document.querySelector('[data-testid="composer-effort-btn"]')?.textContent?.includes(text) === true,
          { timeout: 10_000 },
          label,
        );

      // Project Alpha starts from the installed CLI default before anything was remembered.
      await modelButtonShows("codex/gpt-6.2-sol");

      // Auto/Plan toggle is removed; model + effort controls sit in the right action group next to Send.
      expect(await page.$('[data-testid="composer-mode-toggle"]')).toBeNull();
      const rightGroupLayout = await page.evaluate(() => {
        const endGroup = document.querySelector('[data-slot="composer-action-group"][data-align="end"]');
        const modelBtn = document.querySelector('[data-testid="composer-model-btn"]');
        const effortBtn = document.querySelector('[data-testid="composer-effort-btn"]');
        const sendBtn = document.querySelector('[data-testid="composer-send-btn"]');
        if (!endGroup || !modelBtn || !effortBtn || !sendBtn) return null;
        const m = modelBtn.getBoundingClientRect();
        const e = effortBtn.getBoundingClientRect();
        const s = sendBtn.getBoundingClientRect();
        return {
          inEndGroup: endGroup.contains(modelBtn) && endGroup.contains(effortBtn) && endGroup.contains(sendBtn),
          ordered: m.right <= e.left + 1 && e.right <= s.left + 1,
        };
      });
      expect(rightGroupLayout).toEqual({ inEndGroup: true, ordered: true });

      // Shift+Tab toggles the /plan prefix directly in the composer input.
      await page.focus('[data-testid="composer-input"]');
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      expect(await page.$eval('[data-testid="composer-input"]', (el: Element) => (el as HTMLTextAreaElement).value)).toBe("/plan ");
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      expect(await page.$eval('[data-testid="composer-input"]', (el: Element) => (el as HTMLTextAreaElement).value)).toBe("");

      // Explicitly pick AGY + neon and an xhigh thinking depth on the blank canvas.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await modelButtonShows("agy/gemini-4-neon");

      await page.click('[data-testid="composer-effort-btn"]');
      await page.waitForFunction(() =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((item) =>
          item.textContent?.includes("极高"),
        ),
      );
      await page.evaluate(() => {
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find((item) => item.textContent?.includes("极高"))
          ?.click();
      });
      await effortButtonShows("xhigh");

      // The first task must run the model the Composer showed.
      await page.type('[data-testid="composer-input"]', "记住模型的第一个任务");
      await page.click('[data-testid="composer-send-btn"]');
      const firstRuns = await waitForCompletedTaskRuns(repoRoot, 1);
      expect(firstRuns[0]!.at(-1)).toMatchObject({
        action: "turn",
        harness: "agy",
        model: "gemini-4-neon",
        reasoningEffort: "xhigh",
      });
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });

      // Back on a fresh blank canvas the remembered pick is still shown.
      const newCanvasMotion = await sampleComposerMotion(page, () => page.click(`[data-testid="new-task-btn-${projectAId}"]`));
      expect(newCanvasMotion.end).toBeLessThan(newCanvasMotion.start);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortButtonShows("xhigh");

      // A reload drops in-memory drafts; localStorage must keep the memory alive.
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortButtonShows("xhigh");

      // Without any draft override the submitted task still dispatches the displayed model.
      await page.type('[data-testid="composer-input"]', "沿用项目记忆的模型发送");
      await page.click('[data-testid="composer-send-btn"]');
      const bothRuns = await waitForCompletedTaskRuns(repoRoot, 2);
      for (const runs of bothRuns) {
        expect(runs.at(-1)).toMatchObject({
          action: "turn",
          harness: "agy",
          model: "gemini-4-neon",
          reasoningEffort: "xhigh",
        });
      }
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });

      // Project Beta is not polluted by Alpha's memory and keeps the CLI default.
      await page.click(`[data-testid="new-task-btn-${projectBId}"]`);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortButtonShows("默认深度");

      // Switching back to Alpha restores its own memory.
      await page.click(`[data-testid="new-task-btn-${projectAId}"]`);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortButtonShows("xhigh");

      await waitForComposerSettled(page);

      // Regression: a submitted blank-canvas pick must not shadow a later in-task switch.
      // Pick model A on the blank canvas and create a task with it.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await modelButtonShows("agy/gemini-4-neon");
      await page.type('[data-testid="composer-input"]', "旧模型任务");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCompletedTaskRuns(repoRoot, 3);
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-task-canvas"]'), { timeout: 10_000 });

      // Coordinate clicks must wait until the Composer has reached its destination.
      await waitForComposerSettled(page);
      // Switch to model B inside that existing task; only its own draft and project memory change.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gpt-6.2");
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await page.click('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await page.click('[data-testid="composer-effort-btn"]');
      await page.waitForFunction(() =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((item) =>
          item.textContent?.includes("中 (medium)"),
        ),
      );
      await page.evaluate(() => {
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find((item) => item.textContent?.includes("中 (medium)"))
          ?.click();
      });
      await effortButtonShows("medium");

      // A fresh blank canvas must follow the project's latest pick (B), not the submitted draft A.
      await sampleComposerMotion(page, () => page.click(`[data-testid="new-task-btn-${projectAId}"]`));
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortButtonShows("medium");

      const knownTaskIds = new Set(
        fs.readdirSync(path.join(repoRoot, ".workbench", "tasks")).filter((name) => name.startsWith("task-")),
      );
      await page.type('[data-testid="composer-input"]', "新任务沿用项目内最新切换的模型");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCompletedTaskRuns(repoRoot, 4);
      const newestTaskId = fs
        .readdirSync(path.join(repoRoot, ".workbench", "tasks"))
        .filter((name) => name.startsWith("task-"))
        .find((name) => !knownTaskIds.has(name));
      expect(newestTaskId).toBeDefined();
      expect(getTask(repoRoot, newestTaskId!).state.runs.at(-1)).toMatchObject({
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        reasoningEffort: "medium",
      });
      expect(spawnedTargets.at(-1)).toEqual({ harness: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("keeps plan quoting available during streamed chat scrolling and dismisses it for plan scrolling", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await seedLongConversation(repoRoot, "Streaming plan quotes", "PLAN-STREAM-HISTORY");
    const marker = "流式回复期间仍然可以引用 PLAN-STREAM-QUOTE";
    const codeMarker = "PLAN_STREAM_CODE";
    await saveTaskPlan(
      repoRoot,
      task.id,
      `# 流式引用计划\n\n${marker}\n\n\`\`\`ts\nconst ${codeMarker} = "${"long-code-".repeat(50)}";\n\`\`\`\n\n` +
        Array.from({ length: 40 }, (_, i) => `计划段落 ${i}，用于验证面板滚动。`).join("\n\n"),
    );

    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "headless_cli",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText("流式回复结束。");
            return { exitCode: 0 };
          }),
          cancel: finish.resolve,
          steer: async () => ({ accepted: true, mode: "native_mid_turn" }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);
    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page: Page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1600, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.type('[data-testid="composer-input"]', "持续输出，期间我要引用计划");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit = await stream.promise;
      emit("开始输出。\n\n");
      await page.waitForSelector('[data-testid="header-plan-pill"]');
      await page.click('[data-testid="header-plan-pill"]');
      const preview = '[data-testid="plan-document-preview"]';
      const quoteButton = '[data-testid="plan-quote-add-btn"]';
      const planViewport = '#wb-right-panel [data-slot="scroll-area-viewport"]';
      const codeViewport = `${preview} .console-msg-code-scroll [data-slot="scroll-area-viewport"]`;
      await page.waitForSelector(preview);
      // Settle the panel transition before capturing fixed-position button coordinates.
      await page.waitForFunction(() => document.getElementById("wb-right-panel")!.getAnimations().length === 0);
      await waitForFeedBottom(page);

      const selectText = async (text: string) => {
        await page.evaluate(({ selector, text }) => {
          const root = document.querySelector(selector)!;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const offset = node.textContent!.indexOf(text);
            if (offset < 0) continue;
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.setBaseAndExtent(node, offset, node, offset + text.length);
            return;
          }
          throw new Error(`Missing plan text: ${text}`);
        }, { selector: preview, text });
        await page.waitForSelector(quoteButton, { visible: true });
      };
      await selectText(marker);
      const buttonBefore = await page.$eval(quoteButton, (el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y };
      });
      await page.$eval(FEED_VIEWPORT, (el) => {
        const viewport = el as HTMLElement;
        viewport.dataset.quoteTestScrolls = "0";
        viewport.addEventListener("scroll", () => {
          viewport.dataset.quoteTestScrolls = String(Number(viewport.dataset.quoteTestScrolls) + 1);
        });
      });

      // Emit separate real deltas, waiting for layout and a real auto-scroll each time.
      // The F-4 regression used to remove the quote button on the first feed scroll.
      for (let i = 0; i < 3; i += 1) {
        const previousTop = await readFeedScrollTop(page);
        const tail = `PLAN-STREAM-CHUNK-${i}`;
        emit("新增流式段落。\n\n".repeat(12) + tail + "\n\n");
        await page.waitForFunction((text) =>
          document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes(text), {}, tail);
        await waitForFeedBottom(page);
        await page.waitForFunction(({ selector, top, count }) => {
          const el = document.querySelector<HTMLElement>(selector)!;
          return el.scrollTop > top && Number(el.dataset.quoteTestScrolls) > count;
        }, {}, { selector: FEED_VIEWPORT, top: previousTop, count: i });
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(marker);
        const buttonAfter = await page.$eval(quoteButton, (el) => {
          const rect = el.getBoundingClientRect();
          return { x: rect.x, y: rect.y };
        });
        expect(buttonAfter).toEqual(buttonBefore);
      }
      await page.click(quoteButton);
      await page.waitForFunction((text) =>
        document.querySelector('[data-testid="plan-quote-card"]')?.textContent?.includes(text), {}, marker);
      // The driver is still running: quoting succeeded without waiting for streaming to finish.
      expect(await page.$('[data-testid="live-run-stream"]')).not.toBeNull();

      // A nested code viewport really moves selected code, so it must dismiss the button.
      await selectText(codeMarker);
      await page.$eval(codeViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollLeft = 80;
      }));
      await page.waitForSelector(quoteButton, { hidden: true });

      // The plan's ancestor viewport moves the whole selection and must also dismiss.
      await selectText(marker);
      await page.$eval(planViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollTop = 80;
      }));
      await page.waitForSelector(quoteButton, { hidden: true });
      await page.$eval(planViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollTop = 0;
      }));

      // This app does not normally scroll the page; cover both browser root event targets.
      for (const target of ["document", "window"]) {
        await selectText(marker);
        await page.evaluate((target) => {
          (target === "document" ? document : window).dispatchEvent(new Event("scroll"));
        }, target);
        await page.waitForSelector(quoteButton, { hidden: true });
      }
      await selectText(marker);
      await page.setViewport({ width: 1500, height: 900 });
      await page.waitForSelector(quoteButton, { hidden: true });
      expect(await page.$eval('[data-testid="plan-quote-card"]', (el) => el.textContent)).toContain(marker);
      expect(pageErrors).toEqual([]);
    } finally {
      finish.resolve();
      await browser.close();
    }
  }, 60_000);

  runTest("quotes selected plan text into the composer and sends it with the user opinion", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanQuotes",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Plan quote task" });
    const marker1 = "后台每 5 秒轮询一次任务状态 PLANQUOTEONE";
    const marker2 = "失败时需要自动重试并记录日志 PLANQUOTETWO";
    const markerOld = "旧计划中的约定 PLANQUOTEOLD";
    const markerNew = "改用事件通知并补充失败恢复 PLANQUOTETHREE";
    const markerKeyboard = "键盘扩展选区 PLANQUOTEKEY";
    await saveTaskPlan(
      repoRoot,
      task.id,
      `# 计划标题\n\n${marker1}，并发处理同一任务。\n\n${marker2}，避免重复执行。\n\n${markerOld}，仅作为引用快照。\n`,
    );
    await createTaskWorktree(repoRoot, task.id);

    // The driver holds the turn open until the test adds one more quote from the old
    // plan, then persists an updated plan so the preview refresh can be asserted.
    let releaseRun: () => void = () => {};
    const runReleased = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const receivedPrompts: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        receivedPrompts.push(options.prompt);
        const done = (async () => {
          await runReleased;
          await saveTaskPlan(
            repoRoot,
            task.id,
            `# 计划标题（已更新）\n\n${marker1}，并发处理同一任务。\n\n${markerNew}。\n\n${markerKeyboard}。\n`,
          );
          options.onReplyText("已按引用更新计划。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const dispatchBodies: Array<{ text?: string }> = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1600, height: 900 });
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setRequestInterception(true);
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (request.method() === "POST" && url.pathname === `/api/tasks/${task.id}/turns`) {
          dispatchBodies.push(JSON.parse(request.postData() ?? "{}"));
        }
        void request.continue();
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="header-plan-pill"]');
      await page.click('[data-testid="header-plan-pill"]');
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-document-preview"]')?.textContent ?? "").includes(m),
        { timeout: 10_000 },
        marker1,
      );
      // Wait for the right panel opening animation to settle so drag coordinates stay valid.
      await new Promise((resolve) => setTimeout(resolve, 900));

      const quoteBtn = '[data-testid="plan-quote-add-btn"]';

      // Reversed cross-line drag: press at the end of the second paragraph and release
      // at the start of the first. The quote button must follow the release point (the
      // top line), not the document end of the normalized range.
      const reverseDrag = await page.evaluate(
        ({ topMarker, bottomMarker }: { topMarker: string; bottomMarker: string }) => {
          const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
          const rectFor = (marker: string) => {
            const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
              const idx = node.textContent!.indexOf(marker);
              if (idx >= 0) {
                const range = document.createRange();
                range.setStart(node, idx);
                range.setEnd(node, idx + marker.length);
                const rect = range.getBoundingClientRect();
                return {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  height: rect.height,
                };
              }
            }
            throw new Error(`marker not found: ${marker}`);
          };
          const top = rectFor(topMarker);
          const bottom = rectFor(bottomMarker);
          return {
            x1: bottom.right - 2,
            y1: bottom.top + bottom.height / 2,
            x2: top.left + 2,
            y2: top.top + top.height / 2,
            top,
            bottom,
          };
        },
        { topMarker: marker1, bottomMarker: marker2 },
      );
      await page.mouse.move(reverseDrag.x1, reverseDrag.y1);
      await page.mouse.down();
      await page.mouse.move(reverseDrag.x2, reverseDrag.y2, { steps: 12 });
      await page.mouse.up();
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      // The drag started on the lower line, so the selection anchor is the range end.
      expect(
        await page.evaluate(() => {
          const sel = window.getSelection()!;
          const range = sel.getRangeAt(0);
          return sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset;
        }),
      ).toBe(true);
      const reverseButton = await page.$eval(quoteBtn, (el: Element) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      // F-3 regression: a bottom-up selection releases at the top line, so the button
      // must be anchored to the first client rect, above that line. The pre-fix code
      // used the last rect and floated the button between the two selected lines.
      expect(reverseButton.bottom).toBeLessThanOrEqual(reverseDrag.top.top);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="plan-quote-add-btn"]'),
        { timeout: 5_000 },
      );

      // Real mouse drag over the first plan sentence.
      const dragBox = await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const rect = range.getBoundingClientRect();
            return { x1: rect.left + 2, x2: rect.right - 2, y: rect.top + rect.height / 2 };
          }
        }
        throw new Error("marker not found");
      }, marker1);
      await page.mouse.move(dragBox.x1, dragBox.y);
      await page.mouse.down();
      await page.mouse.move(dragBox.x2, dragBox.y, { steps: 12 });
      await page.mouse.up();
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });

      // Pure icon button: no visible text label, accessible name only.
      expect(await page.$eval(quoteBtn, (el: Element) => (el.textContent ?? "").trim())).toBe("");
      expect(await page.$eval(quoteBtn, (el: Element) => el.getAttribute("aria-label"))).toBe("引用到 Composer");
      await page.click(quoteBtn);
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-quotes"]')?.textContent ?? "").includes(m),
        { timeout: 5_000 },
        marker1,
      );
      await page.waitForFunction(() => document.activeElement?.id === "wb-composer-input");

      // Second quote via a DOM Range selection.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("marker2 not found");
      }, marker2);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="plan-quote-card"]').length === 2,
        { timeout: 5_000 },
      );

      // Re-selecting the first sentence is a duplicate: toast, still two cards.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("marker dup not found");
      }, marker1);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        () => (document.body.innerText ?? "").includes("该内容已添加"),
        { timeout: 5_000 },
      );
      expect(await page.$$eval('[data-testid="plan-quote-card"]', (els) => els.length)).toBe(2);
      await page.keyboard.press("Escape");

      // Quotes alone cannot be sent, and /check with quotes is blocked with a hint.
      await page.type('[data-testid="composer-input"]', "/check");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.body.innerText ?? "").includes("先移除引用"),
        { timeout: 5_000 },
      );
      expect(dispatchBodies).toHaveLength(0);
      await page.click('[data-testid="composer-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");

      await page.type('[data-testid="composer-input"]', "这里改用事件通知，并补充失败恢复");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCondition(() => receivedPrompts.length === 1);

      // The controlled driver must receive the user's opinion plus both quote snapshots.
      // The prompt also embeds the current plan, so scope quote assertions to the appended section.
      const received = receivedPrompts[0] ?? "";
      expect(received).toContain("这里改用事件通知，并补充失败恢复");
      expect(received).toContain("### 引用的计划片段");
      const quotesSection = received.slice(received.indexOf("### 引用的计划片段"));
      expect(quotesSection).toContain(`> ${marker1}`);
      expect(quotesSection).toContain(`> ${marker2}`);
      expect(quotesSection).not.toContain(markerOld);
      // Successful send clears the submitted quote cards while the turn is in flight.
      await page.waitForFunction(() => !document.querySelector('[data-testid="plan-quotes"]'), { timeout: 5_000 });

      // Keep one quote from the old plan alive while the agent finishes and rewrites plan.md.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("old plan marker not found");
      }, markerOld);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-quote-card"]')?.textContent ?? "").includes(m),
        { timeout: 5_000 },
        markerOld,
      );

      releaseRun();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已按引用更新计划"),
        { timeout: 10_000 },
      );
      // The updated plan is re-fetched and replaces the preview...
      await page.waitForFunction(
        (m: string) =>
          (document.querySelector('[data-testid="plan-document-preview"]')?.textContent ?? "").includes(m),
        { timeout: 10_000 },
        markerNew,
      );
      expect(
        await page.$eval('[data-testid="plan-document-preview"]', (el) => el.textContent ?? ""),
      ).not.toContain(markerOld);
      // ...but the quote is a snapshot taken from the old plan, so its card text is unchanged.
      expect(await page.$eval('[data-testid="plan-quote-card"]', (el) => el.textContent ?? "")).toContain(markerOld);

      // Keyboard selection: start from a caret at the marker and feed real Shift+Arrow
      // keydowns while growing the range one character per step. Headless Chromium does
      // not run the native selection command on non-editable content, so the range is
      // applied explicitly; the key events still exercise the component's keyboard path.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            node.parentElement?.scrollIntoView({ block: "center" });
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("keyboard marker not found");
      }, markerKeyboard);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await page.keyboard.down("Shift");
      for (let i = 0; i < [...markerKeyboard].length; i += 1) {
        await page.keyboard.press("ArrowRight");
        await page.evaluate(
          ({ marker, length }: { marker: string; length: number }) => {
            const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
            const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
              const idx = node.textContent!.indexOf(marker);
              if (idx >= 0) {
                window.getSelection()!.setBaseAndExtent(node, idx, node, idx + length);
                return;
              }
            }
            throw new Error("keyboard marker not found while extending");
          },
          { marker: markerKeyboard, length: i + 1 },
        );
      }
      await page.keyboard.up("Shift");
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(markerKeyboard);
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).not.toBe(
        "plan-quote-add-btn",
      );
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "plan-quote-add-btn",
        { timeout: 5_000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (m: string) =>
          [...document.querySelectorAll('[data-testid="plan-quote-card"]')].some((el) =>
            (el.textContent ?? "").includes(m),
          ),
        { timeout: 5_000 },
        markerKeyboard,
      );
      // Keyboard-added quote contains the fully extended marker, not the first Shift+Arrow step.
      expect(await page.$$eval('[data-testid="plan-quote-card"]', (els) => els.length)).toBe(2);

      expect(dispatchBodies).toHaveLength(1);
      const sent = dispatchBodies[0]!.text ?? "";
      expect(sent.startsWith("这里改用事件通知，并补充失败恢复")).toBe(true);
      expect(sent).toContain("### 引用的计划片段");
      expect(sent).toContain(`> ${marker1}`);
      expect(sent).toContain(`> ${marker2}`);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseRun();
      await browser.close();
    }
  }, 60_000);

  const runPlanAutoOpenTest = browserEnv && isOsSandboxAvailable() ? test : test.skip;
  runPlanAutoOpenTest("auto-opens the right Plan panel after a Plan run generates plan.md", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpen",
      automation: { autoCheck: false, autoHeal: false },
    });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /plan document at `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 自动打开的方案\n\nPLAN_AUTO_OPEN_MARKER\n", "utf8");
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "plan-write",
            toolName: "write_file",
            category: "write",
            summary: "写入 plan.md",
            filesTouched: ["plan.md"],
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "plan-write",
            toolName: "write_file",
            category: "write",
            summary: "写入 plan.md",
            filesTouched: ["plan.md"],
          });
          // Hold the run open after the write: the panel must not pop open mid-run.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      // Right panel starts closed.
      expect(await page.$eval("#wb-right-panel", (panel) => [panel.hasAttribute("inert"), panel.getBoundingClientRect().width]))
        .toEqual([true, 0]);

      // Compose a new task with /plan (via Shift+Tab shortcut) and send it.
      expect(await page.$('[data-testid="composer-mode-toggle"]')).toBeNull();
      await page.focus('[data-testid="composer-input"]');
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        () => (document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value ?? "") === "/plan ",
      );
      await page.type('[data-testid="composer-input"]', "分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The mock writes plan.md mid-run; the header pill appears once the
      // detail refresh lands, but the run has not finished generating yet.
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Let the Plan run finish: the right panel auto-opens on the Plan tab
      // showing the generated document.
      releasePlanRun();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("wb-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            panel.getAttribute("data-open") === "true" &&
            (panel.textContent ?? "").includes("PLAN_AUTO_OPEN_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // Closing it manually afterwards stays closed (no reopen loop).
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("wb-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("auto-opens when a Plan run finishes before the first detail response", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenEarlyFinish",
      automation: { autoCheck: false, autoHeal: false },
    });

    let resolvePlanEnded: () => void = () => {};
    const planEnded = new Promise<void>((resolve) => {
      resolvePlanEnded = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /plan document at `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 首屏前完成的方案\n\nPLAN_EARLY_DETAIL_MARKER\n", "utf8");
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const unsubscribe = executor.subscribe((event) => {
      const run = event.run as { action?: string } | undefined;
      if (event.type === "run.ended" && run?.action === "plan") resolvePlanEnded();
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    let holdTaskDetails = true;
    let heldDetailRequests = 0;
    let releaseDetails: () => void = () => {};
    const detailGate = new Promise<void>((resolve) => {
      releaseDetails = () => {
        holdTaskDetails = false;
        resolve();
      };
    });
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (holdTaskDetails && request.method() === "GET" && /^\/api\/tasks\/task-[a-z0-9]{6,24}$/.test(url.pathname)) {
          heldDetailRequests += 1;
          void detailGate.then(() => request.continue()).catch(() => {});
          return;
        }
        void request.continue().catch(() => {});
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Compose a new Plan task via /plan; the mock writes plan.md and exits immediately.
      await page.type('[data-testid="composer-input"]', "/plan 分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // Wait for the Plan run itself to end before any task detail response is
      // allowed through. This is the timing that previously lost the run.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Plan run did not finish")), 10_000);
        void planEnded.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const detailDeadline = Date.now() + 10_000;
      while (heldDetailRequests === 0) {
        if (Date.now() > detailDeadline) throw new Error("The first task detail request never arrived");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Release the delayed detail response: the already-finished Plan run must
      // still auto-open the panel on its generated document.
      releaseDetails();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("wb-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_EARLY_DETAIL_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // Browsing the completed task in a fresh session must stay closed: only
      // dispatch-time registrations may auto-open, never a historical plan.md.
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("wb-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Opening the root URL starts a fresh blank session; clicking the completed task also keeps the right panel closed.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      const taskId = fs
        .readdirSync(path.join(repoRoot, ".workbench", "tasks"))
        .find((name) => name.startsWith("task-"));
      expect(taskId).toBeDefined();
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseDetails();
      unsubscribe();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("auto-opens when a handshake fallback Plan run finishes before the create response", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenFallback",
      automation: { autoCheck: false, autoHeal: false },
    });

    const endedPlanRuns: Array<{
      id: string;
      status: string;
      parentRunId?: string;
    }> = [];
    let releasePlanRunsEnded: () => void = () => {};
    const planRunsEnded = new Promise<void>((resolve) => {
      releasePlanRunsEnded = resolve;
    });

    // The first attempt speaks the RPC transport but fails its handshake before
    // dispatching a turn. The executor then starts a headless fallback run with
    // a new runId that is only linked through `parentRunId`.
    const handshakeFailureDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: (ctx) => !ctx.disableRpcStdio,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-rpc", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: () => {
        const done = (async () => ({ exitCode: 1, handshakeFailed: true }))();
        return {
          driverId: "acp",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const fallbackDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-cli", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /plan document at `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 回退生成的方案\n\nPLAN_FALLBACK_MARKER\n", "utf8");
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([handshakeFailureDriver, fallbackDriver]),
    });
    const unsubscribe = executor.subscribe((event) => {
      if (event.type !== "run.ended") return;
      const run = event.run as { id?: string; action?: string; status?: string; parentRunId?: string } | undefined;
      if (!run || run.action !== "plan" || !run.id || !run.status) return;
      endedPlanRuns.push({
        id: run.id,
        status: run.status,
        ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
      });
      if (endedPlanRuns.length >= 2) releasePlanRunsEnded();
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the create response after the server has dispatched the task. Both
      // runs finish while the UI still awaits the response and has not selected
      // the task yet, so it can only learn about the fallback from task detail.
      await page.evaluateOnNewDocument(() => {
        const originalFetch = window.fetch.bind(window);
        let holdingCreate = true;
        let releaseCreate: (() => void) | null = null;
        (window as unknown as { __wbReleaseCreate: () => void }).__wbReleaseCreate = () => {
          holdingCreate = false;
          releaseCreate?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await originalFetch(input, init);
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          if (holdingCreate && method === "POST" && new URL(rawUrl, window.location.href).pathname === "/api/tasks") {
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
          }
          return response;
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The original handshake failure and the successful fallback both end
      // before the create response is released to the UI.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Plan fallback runs did not finish")), 10_000);
        void planRunsEnded.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      expect(endedPlanRuns.map((run) => run.status)).toEqual(["failed", "succeeded"]);
      expect(endedPlanRuns[1]?.parentRunId).toBe(endedPlanRuns[0]?.id);
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Release the create response. The UI only registered the original runId,
      // so it must follow `parentRunId` in the detail to see the successful run.
      await page.evaluate(() => {
        (window as unknown as { __wbReleaseCreate?: () => void }).__wbReleaseCreate?.();
      });
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("wb-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_FALLBACK_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      const taskId = fs
        .readdirSync(path.join(repoRoot, ".workbench", "tasks"))
        .find((name) => name.startsWith("task-"));
      expect(taskId).toBeDefined();
      const runs = getTask(repoRoot, taskId!).state.runs;
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({ action: "plan", status: "failed" });
      expect(runs[1]).toMatchObject({
        action: "plan",
        status: "succeeded",
        parentRunId: runs[0]!.id,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      unsubscribe();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("keeps the Plan panel closed when a delayed dispatch response returns after the run was consumed", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenLateDispatch",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "已有任务", mode: "plan" });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /plan document at `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 延迟派发的方案\n\nPLAN_LATE_DISPATCH_MARKER\n", "utf8");
          // Keep the run open until the UI has observed it, so the panel opens
          // from the live run/detail path rather than the dispatch response.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the dispatch response after the server has already started the
      // run: live events and detail refreshes reach the UI first.
      await page.evaluateOnNewDocument(() => {
        const originalFetch = window.fetch.bind(window);
        let holdingTurn = true;
        let releaseTurn: (() => void) | null = null;
        (window as unknown as { __wbReleaseTurn: () => void }).__wbReleaseTurn = () => {
          holdingTurn = false;
          releaseTurn?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await originalFetch(input, init);
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          if (holdingTurn && method === "POST" && /^\/api\/tasks\/[^/]+\/turns$/.test(pathname)) {
            await new Promise<void>((resolve) => {
              releaseTurn = () => resolve();
            });
          }
          return response;
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 更新已有任务的技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The run writes plan.md mid-run; the header pill appears, but the held
      // run keeps the panel closed until it actually finishes.
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      releasePlanRun();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("wb-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_LATE_DISPATCH_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // The user closes the auto-opened panel before the dispatch response
      // arrives. The late response must not revive this consumed run.
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("wb-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );

      await page.evaluate(() => {
        (window as unknown as { __wbReleaseTurn?: () => void }).__wbReleaseTurn?.();
      });
      // The composer clears its draft only after the dispatch response resumes,
      // which proves the late registration path has run.
      await page.waitForFunction(
        () => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value === "",
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __wbReleaseTurn?: () => void }).__wbReleaseTurn?.();
        })
        .catch(() => {});
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest.each(["after", "before"] as const)("keeps the Plan panel closed after a late dispatch response when navigating %s observing the run", async (navigate) => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenAbandonedDispatch",
      automation: { autoCheck: false, autoHeal: false },
    });
    const planTask = await createTask(repoRoot, { title: "计划任务 A", mode: "plan" });
    const otherTask = await createTask(repoRoot, { title: "其他任务 B" });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /plan document at `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 后台完成的方案\n\nPLAN_ABANDONED_DISPATCH_MARKER\n", "utf8");
          // Keep the run alive until the UI has switched away from its task,
          // so the run finishes in the background with the observation gone.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the dispatch response until after navigating away and back.
      // To cover leaving before any run can be observed, also hold the request
      // until task B is selected.
      await page.evaluateOnNewDocument((holdRequest) => {
        const controls = window as unknown as { __wbStartTurn?: () => void; __wbReleaseTurn: () => void };
        const originalFetch = window.fetch.bind(window);
        let holdingTurn = true;
        let releaseTurn: (() => void) | null = null;
        controls.__wbReleaseTurn = () => {
          holdingTurn = false;
          releaseTurn?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          const isTurn = method === "POST" && /^\/api\/tasks\/[^/]+\/turns$/.test(pathname);
          if (isTurn && holdRequest) {
            await new Promise<void>((resolve) => {
              controls.__wbStartTurn = () => resolve();
            });
          }
          const response = await originalFetch(input, init);
          if (isTurn && holdingTurn) {
            await new Promise<void>((resolve) => {
              releaseTurn = () => resolve();
            });
          }
          return response;
        }) as typeof fetch;
      }, navigate === "before");

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${planTask.id}"]`, { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${otherTask.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${planTask.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 更新已有任务的技术方案");
      await page.click('[data-testid="composer-send-btn"]');
      if (navigate === "before") {
        await page.waitForFunction(
          () => typeof (window as unknown as { __wbStartTurn?: () => void }).__wbStartTurn === "function",
          { timeout: 10_000 },
        );
        expect(await page.$('[data-testid="header-plan-pill"]')).toBeNull();
      } else {
        await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      }
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Switch away while the Plan run is still gated. Task A finishes in the
      // background; its abandoned observation must not open the panel later.
      await page.click(`[data-testid="sidebar-task-${otherTask.id}"]`);
      await page.waitForFunction(
        (title) =>
          [...document.querySelectorAll('[data-testid="wb-center-stage"] header button')].some(
            (button) => button.textContent?.trim() === title,
          ),
        { timeout: 10_000 },
        "其他任务 B",
      );
      if (navigate === "before") {
        await page.evaluate(() => {
          (window as unknown as { __wbStartTurn: () => void }).__wbStartTurn();
        });
      }
      releasePlanRun();
      await waitForRunCount(repoRoot, planTask.id, 1);
      expect(getTask(repoRoot, planTask.id).state.runs.at(-1)?.status).toBe("succeeded");

      // Return to task A before the held dispatch response is released.
      await page.click(`[data-testid="sidebar-task-${planTask.id}"]`);
      await page.waitForFunction(
        (title) =>
          [...document.querySelectorAll('[data-testid="wb-center-stage"] header button')].some(
            (button) => button.textContent?.trim() === title,
          ),
        { timeout: 10_000 },
        "计划任务 A",
      );
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.evaluate(() => {
        (window as unknown as { __wbReleaseTurn?: () => void }).__wbReleaseTurn?.();
      });
      // Wait for the composer to process the delayed response.
      await page.waitForFunction(
        () => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value === "",
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => button.getAttribute("aria-expanded"))).toBe("false");
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __wbReleaseTurn?: () => void }).__wbReleaseTurn?.();
        })
        .catch(() => {});
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);

  runTest("delivers an approved task from the CenterStage bar with collapsed right panel, long feed, narrow layout, and keyboard focus restoration", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "DeliveryApprovedDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    await updateProjectConfig(repoRoot, {
      github: { repo: "acme/workbench", defaultBaseBranch: "main" },
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'approved-v7';\n", "utf8");
          options.onReplyText("已完成代码修改。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      driverRegistry: new RunDriverRegistry([mockDriver]),
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const deliveryPosts: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });
      page.on("request", (req: HTTPRequest) => {
        if (req.method() === "POST" && /\/api\/tasks\/[^/]+\/deliver\/(merge|pr)$/.test(new URL(req.url()).pathname)) {
          deliveryPosts.push(new URL(req.url()).pathname);
        }
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.type('[data-testid="composer-input"]', "把 greeting 更新为 approved-v7");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已完成代码修改"),
        { timeout: 10_000 },
      );

      const tasksRes = await fetch(`${server.url}/api/tasks?scope=open`).then((r) => r.json() as Promise<{ items: Array<{ id: string }> }>);
      const taskId = tasksRes.items[0]!.id;
      await waitForRunCount(repoRoot, taskId, 1);

      // Seed long conversation + passing review for current fingerprint.
      const diff = await getTaskDiff(repoRoot, taskId);
      expect(diff.observation.fingerprint).toBeTruthy();
      await recordTaskReview(repoRoot, taskId, {
        id: "rev-pass-1",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "pass",
        summary: "代码清晰无问题",
        markdown: "LGTM",
        reviewedCodeTreeHash: diff.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      for (let i = 0; i < 20; i++) {
        await appendTaskMessage(repoRoot, taskId, {
          role: "assistant",
          text: `长对话段落 ${i + 1}\n\n${"用于验证交付条固定在消息列表外部的占位文本。".repeat(4)}`,
        });
      }

      // Reload with right panel collapsed (default).
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="ready"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="delivery-bar-pr-btn"]', { visible: true, timeout: 10_000 });

      expect(await page.$eval("#wb-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(await page.$eval('[data-testid="delivery-bar-status"]', (el) => el.textContent ?? "")).toContain("审核通过 · 待交付");

      // Wide layout: status and actions on one row, PR primary and Merge secondary.
      const wideGeometry = await page.evaluate(() => {
        const status = document.querySelector('[data-testid="delivery-bar-status"]')!.getBoundingClientRect();
        const actions = document.querySelector('[data-testid="delivery-bar-actions"]')!.getBoundingClientRect();
        const mergeBtn = document.querySelector('[data-testid="delivery-bar-merge-btn"]')!.getBoundingClientRect();
        const prBtn = document.querySelector('[data-testid="delivery-bar-pr-btn"]')!.getBoundingClientRect();
        return {
          sameRow: Math.abs(actions.top - status.top) < 16,
          mergeLeftOfPr: mergeBtn.right <= prBtn.left + 2,
          prIsPrimary: document.querySelector('[data-testid="delivery-bar-pr-btn"]')?.className.includes("bg-primary") ?? false,
        };
      });
      expect(wideGeometry).toEqual({ sameRow: true, mergeLeftOfPr: true, prIsPrimary: true });

      // Long conversation scrolling leaves the delivery bar fixed outside the scroll viewport.
      const barTopBeforeScroll = await page.$eval('[data-testid="task-delivery-bar"]', (el) => el.getBoundingClientRect().top);
      const scrollMetrics = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        viewport.scrollTop = 0;
        const atTop = viewport.scrollTop;
        viewport.scrollTop = viewport.scrollHeight;
        return { scrollable: viewport.scrollHeight > viewport.clientHeight, atTop, atBottom: viewport.scrollTop };
      });
      expect(scrollMetrics.scrollable).toBe(true);
      expect(scrollMetrics.atBottom).toBeGreaterThan(scrollMetrics.atTop);
      const barTopAfterScroll = await page.$eval('[data-testid="task-delivery-bar"]', (el) => el.getBoundingClientRect().top);
      expect(barTopAfterScroll).toBeCloseTo(barTopBeforeScroll, 1);

      // Narrow CenterStage: status and actions split cleanly into two rows without clipping.
      await page.setViewport({ width: 720, height: 860 });
      await page.waitForFunction(() => {
        const status = document.querySelector('[data-testid="delivery-bar-status"]')?.getBoundingClientRect();
        const actions = document.querySelector('[data-testid="delivery-bar-actions"]')?.getBoundingClientRect();
        return Boolean(status && actions && actions.top >= status.bottom - 1);
      });
      const narrowCheck = await page.evaluate(() => {
        const center = document.querySelector('[data-testid="wb-center-stage"]')!.getBoundingClientRect();
        const prBtn = document.querySelector('[data-testid="delivery-bar-pr-btn"]')!.getBoundingClientRect();
        const mergeBtn = document.querySelector('[data-testid="delivery-bar-merge-btn"]')!.getBoundingClientRect();
        return prBtn.right <= center.right + 1 && mergeBtn.right <= center.right + 1;
      });
      expect(narrowCheck).toBe(true);
      await page.setViewport({ width: 1360, height: 860 });

      // Keyboard open + cancel restores focus for PR button without firing delivery API.
      await page.focus('[data-testid="delivery-bar-pr-btn"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(deliveryPosts).toEqual([]);
      const prDialogText = await page.$eval('[data-testid="delivery-dialog"]', (el) => el.textContent ?? "");
      expect(prDialogText).toContain("acme/workbench");
      expect(prDialogText).toContain("main");
      expect(prDialogText).toContain("确认推送并创建 PR");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-pr-btn",
        { timeout: 5_000 },
      );

      // Keyboard open + cancel restores focus for Merge button without firing delivery API.
      await page.focus('[data-testid="delivery-bar-merge-btn"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(deliveryPosts).toEqual([]);
      const mergeDialogText = await page.$eval('[data-testid="delivery-dialog"]', (el) => el.textContent ?? "");
      expect(mergeDialogText).toContain("Squash");
      expect(mergeDialogText).toContain("清理 Worktree");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-merge-btn",
        { timeout: 5_000 },
      );

      // Confirm real local merge from CenterStage while right panel remains collapsed.
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(fs.readFileSync(path.join(repoRoot, "hello.ts"), "utf8")).toContain("approved-v7");
      const landedShortHash = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=8", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const receiptText = await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "");
      expect(receiptText).toContain("已合入本地主干");
      expect(receiptText).toContain("main");
      expect(receiptText).toContain(landedShortHash);
      expect(await page.$('[data-testid="delivery-bar-merge-btn"]')).toBeNull();
      // Focus moves to receipt when the trigger button is replaced by the persisted receipt.
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-receipt",
        { timeout: 5_000 },
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("surfaces unreviewed, stale, review/check signals, busy pause, no-change, local-only, and manual-close states accurately", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "DeliverySignalsDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const runningTurn = Promise.withResolvers<void>();
    const gatedDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          await runningTurn.promise;
          options.onReplyText("运行完成");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {
            runningTurn.resolve();
          },
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const task = await createTask(repoRoot, { title: "状态信号验证" });
    await createTaskWorktree(repoRoot, task.id);
    await appendTaskMessage(repoRoot, task.id, { role: "assistant", text: "准备验证交付状态。" });
    const wtPath = getTask(repoRoot, task.id).state.worktree.path!;

    const closedTask = await createTask(repoRoot, { title: "手动关闭的无交付任务" });
    await appendTaskMessage(repoRoot, closedTask.id, { role: "assistant", text: "无需交付。" });
    await closeTask(repoRoot, closedTask.id);

    const executor = new HubExecutor({
      driverRegistry: new RunDriverRegistry([gatedDriver]),
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // 1. No code changes -> delivery bar and empty diff header pill both hidden.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();

      // 2. Changes without review (local-only repo, derivedStatus === ready_to_deliver) -> "待交付" + "未审核", local merge primary, no PR button.
      fs.writeFileSync(path.join(wtPath, "hello.ts"), "export const greeting = 'signal-1';\n", "utf8");
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="ready"]', { visible: true, timeout: 10_000 });
      const unreviewedText = await page.$eval('[data-testid="delivery-bar-status"]', (el) => el.textContent ?? "");
      expect(unreviewedText).toContain("待交付");
      expect(unreviewedText).toContain("未审核");
      expect(unreviewedText).not.toContain("审核通过");
      expect(await page.$('[data-testid="delivery-bar-pr-btn"]')).toBeNull();
      expect(await page.$eval('[data-testid="delivery-bar-merge-btn"]', (el) => el.className)).toContain("bg-primary");

      // 3. Passing review on current fingerprint + failing/stale Checks -> shows "审核通过 · 待交付" + Checks badges; dialog still allows confirm.
      const diffV1 = await getTaskDiff(repoRoot, task.id);
      await recordTaskReview(repoRoot, task.id, {
        id: "rev-pass-v1",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "pass",
        summary: "通过",
        markdown: "通过",
        reviewedCodeTreeHash: diffV1.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      await recordTaskChecks(
        repoRoot,
        task.id,
        {
          id: "chk-fail-1",
          ranAt: Date.now(),
          codeTreeHash: "stale-hash-0",
          allPassed: false,
          results: [
            {
              id: "r-fail",
              checkId: "test",
              name: "unit-test",
              command: "bun test",
              passed: false,
              exitCode: 1,
              timedOut: false,
              durationMs: 120,
              outputPreview: "failed",
              logPath: "checks/r-fail.log",
              ranAt: Date.now(),
            },
          ],
        },
        diffV1.diffStats,
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-status"]')?.textContent ?? "").includes("审核通过 · 待交付"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="delivery-bar-checks-failed"]')).not.toBeNull();
      expect(await page.$('[data-testid="delivery-bar-checks-stale"]')).not.toBeNull();

      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog-signals"]', { visible: true, timeout: 10_000 });
      const dialogSignals = await page.$eval('[data-testid="delivery-dialog-signals"]', (el) => el.textContent ?? "");
      expect(dialogSignals).toContain("Checks 存在失败项");
      expect(dialogSignals).toContain("Checks 已过期");
      expect(await page.$eval('[data-testid="deliver-confirm-btn"]', (el) => (el as HTMLButtonElement).disabled)).toBe(false);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });

      // 4. Fingerprint change immediately withdraws "审核通过" when diff refreshes.
      // Opening the right panel hides the collapsed header pills and surfaces signals in the panel tabs.
      fs.writeFileSync(path.join(wtPath, "hello.ts"), "export const greeting = 'signal-2-changed';\n", "utf8");
      expect(await page.$('[data-testid="header-checks-pill"]')).not.toBeNull();
      await page.click('[data-testid="header-diff-pill"]');
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="delivery-bar-status"]')?.textContent ?? "";
          return text.includes("审核已过期") && !text.includes("审核通过");
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      expect(await page.$('[data-testid="header-checks-pill"]')).toBeNull();
      expect(await page.$eval('[data-testid="right-tab-diff-count"]', (el) => el.textContent?.trim())).toBe("1");
      expect(await page.$eval('[data-testid="right-tab-checks"]', (el) => el.getAttribute("data-checks-status"))).toBe("failed");
      await page.waitForFunction(() => document.getElementById("wb-right-panel")!.getAnimations().length === 0);
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 5_000 });
      expect(await page.$('[data-testid="header-checks-pill"]')).not.toBeNull();

      // 5. Block review finding on current fingerprint -> shows "审核有阻塞发现", dialog still allows confirm.
      const diffV2 = await getTaskDiff(repoRoot, task.id);
      await recordTaskReview(repoRoot, task.id, {
        id: "rev-block-v2",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "block",
        summary: "存在边界缺陷",
        markdown: "存在边界缺陷",
        reviewedCodeTreeHash: diffV2.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-status"]')?.textContent ?? "").includes("审核有阻塞发现"),
        { timeout: 10_000 },
      );

      // 6. While task is executing -> delivery bar pauses/hides new delivery initiation.
      await page.type('[data-testid="composer-input"]', "修复审查发现");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-delivery-bar"]') === null,
        { timeout: 10_000 },
      );
      runningTurn.resolve();
      await waitForRunCount(repoRoot, task.id, 1);
      await page.waitForSelector('[data-testid="task-delivery-bar"]', { visible: true, timeout: 10_000 });

      // 7. Manually closed task without delivery record -> delivery bar hidden.
      await page.click('[data-testid="sidebar-filter-closed"]');
      await page.waitForSelector(`[data-testid="sidebar-task-${closedTask.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${closedTask.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("无需交付"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      runningTurn.resolve();
      await browser.close();
    }
  }, 45_000);

  runTest("supports PR create failure retry, PR update with worktree release, sync to merged, and task-switch isolation", async () => {
    const repoRoot = makeTempGitRepo();
    const bareRemote = path.join(path.dirname(repoRoot), "origin.git");
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "ignore" });

    await initProject(repoRoot, {
      name: "DeliveryPrLifecycleDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    await updateProjectConfig(repoRoot, {
      github: { repo: "acme/workbench", defaultBaseBranch: "main" },
    });

    const taskA = await createTask(repoRoot, { title: "远程 PR 任务 A" });
    await createTaskWorktree(repoRoot, taskA.id);
    await appendTaskMessage(repoRoot, taskA.id, { role: "assistant", text: "任务 A 改动完成。" });
    const wtA = getTask(repoRoot, taskA.id).state.worktree.path!;
    fs.writeFileSync(path.join(wtA, "hello.ts"), "export const greeting = 'pr-v1';\n", "utf8");

    const taskB = await createTask(repoRoot, { title: "本地交付任务 B" });
    await createTaskWorktree(repoRoot, taskB.id);
    await appendTaskMessage(repoRoot, taskB.id, { role: "assistant", text: "任务 B 改动完成。" });
    const wtB = getTask(repoRoot, taskB.id).state.worktree.path!;
    fs.writeFileSync(path.join(wtB, "task-b.ts"), "export const taskB = true;\n", "utf8");

    let failFirstCreate = true;
    let prCreated = false;
    let prState: "OPEN" | "MERGED" | "CLOSED" = "OPEN";
    let prTitle = "远程 PR 任务 A";
    let prEditCalls = 0;

    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "pr" && args[1] === "list") {
          const headIdx = args.indexOf("--head");
          const headBranch = headIdx >= 0 ? args[headIdx + 1] : "";
          const list =
            prCreated && prState === "OPEN"
              ? [
                  {
                    number: 12,
                    url: "https://github.com/acme/workbench/pull/12",
                    title: prTitle,
                    state: prState,
                    baseRefName: "main",
                    headRefName: headBranch,
                  },
                ]
              : [];
          return { code: 0, stdout: JSON.stringify(list), stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "create") {
          if (failFirstCreate) {
            failFirstCreate = false;
            return { code: 1, stdout: "", stderr: "simulated remote rate limit" };
          }
          const titleIdx = args.indexOf("--title");
          if (titleIdx >= 0 && args[titleIdx + 1]) prTitle = args[titleIdx + 1]!;
          prCreated = true;
          prState = "OPEN";
          return { code: 0, stdout: "https://github.com/acme/workbench/pull/12\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          prEditCalls += 1;
          const titleIdx = args.indexOf("--title");
          if (titleIdx >= 0 && args[titleIdx + 1]) prTitle = args[titleIdx + 1]!;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 12,
              url: "https://github.com/acme/workbench/pull/12",
              title: prTitle,
              state: prState,
              mergedAt: prState === "MERGED" ? new Date().toISOString() : null,
              mergeCommit: prState === "MERGED" ? { oid: "deadbeef12345678" } : null,
              baseRefName: "main",
              headRefName: `wb/${taskA.id}`,
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
      githubDeps,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Instrument fetch so we can verify suggest abort and late merge response isolation on task switch.
      await page.evaluateOnNewDocument(() => {
        const controls = window as unknown as {
          __wbHoldSuggest: boolean;
          __wbSuggestAborted: boolean;
          __wbHoldMerge: boolean;
          __wbMergeHeld: boolean;
          __wbReleaseMerge?: () => void;
        };
        controls.__wbHoldSuggest = false;
        controls.__wbSuggestAborted = false;
        controls.__wbHoldMerge = false;
        controls.__wbMergeHeld = false;
        const originalFetch = window.fetch.bind(window);
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          if (controls.__wbHoldSuggest && pathname.endsWith("/deliver/suggest")) {
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () => {
                controls.__wbSuggestAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (init?.signal?.aborted) {
                onAbort();
              } else {
                init?.signal?.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
          if (controls.__wbHoldMerge && pathname.endsWith("/deliver/merge")) {
            const response = await originalFetch(input, init);
            controls.__wbMergeHeld = true;
            await new Promise<void>((resolve) => {
              controls.__wbReleaseMerge = () => resolve();
            });
            return response;
          }
          return originalFetch(input, init);
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForSelector('[data-testid="delivery-bar-pr-btn"]', { visible: true, timeout: 10_000 });

      // 1. Create PR fails first -> inline error inside dialog, form preserved -> retry succeeds!
      await page.click('[data-testid="delivery-bar-pr-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-subject-input"]', { count: 3 });
      await page.type('[data-testid="delivery-subject-input"]', "feat: retryable PR title");
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="delivery-submit-error"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-submit-error"]', (el) => el.textContent ?? "")).toContain(
        "simulated remote rate limit",
      );
      expect(
        await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value),
      ).toBe("feat: retryable PR title");

      // Retry submit -> succeeds and focuses PR link!
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="pr_open"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$eval('[data-testid="delivery-bar-pr-link"]', (el) => el.textContent ?? "")).toContain("查看 PR #12");
      expect(await page.$('[data-testid="delivery-bar-pr-btn"]')).not.toBeNull();
      expect(await page.$eval('[data-testid="delivery-bar-pr-btn"]', (el) => el.textContent ?? "")).toContain("更新 PR");
      expect(await page.$('[data-testid="delivery-bar-sync-pr-btn"]')).not.toBeNull();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-pr-link",
        { timeout: 5_000 },
      );

      // 2. Update PR + release local worktree -> keeps view + sync, removes update button.
      fs.writeFileSync(path.join(wtA, "hello.ts"), "export const greeting = 'pr-v2';\n", "utf8");
      await page.click('[data-testid="delivery-bar-pr-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="deliver-confirm-btn"]', (el) => el.textContent ?? "")).toContain("确认推送并更新 PR");
      await page.click('[data-testid="delivery-release-worktree-checkbox"]');
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      expect(prEditCalls).toBe(1);
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="delivery-bar-pr-btn"]') === null &&
          document.querySelector('[data-testid="delivery-bar-pr-link"]') !== null &&
          document.querySelector('[data-testid="delivery-bar-sync-pr-btn"]') !== null,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-pr-link",
        { timeout: 5_000 },
      );

      // 3. Sync PR state when remote is merged -> transitions to delivered_pr receipt and focuses PR link.
      prState = "MERGED";
      await page.focus('[data-testid="delivery-bar-sync-pr-btn"]');
      await page.click('[data-testid="delivery-bar-sync-pr-btn"]');
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="delivered_pr"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "")).toContain("PR #12 已合并");
      expect(await page.$('[data-testid="delivery-bar-sync-pr-btn"]')).toBeNull();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-pr-link",
        { timeout: 5_000 },
      );

      // 4. Task-switch isolation: uncommitted form & in-flight suggest are cleared/aborted on switch.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.evaluate(() => {
        (window as unknown as { __wbHoldSuggest: boolean }).__wbHoldSuggest = true;
      });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-subject-input"]', { count: 3 });
      await page.type('[data-testid="delivery-subject-input"]', "未提交的任务 B 草稿");
      await page.click('[data-testid="delivery-generate-btn"]');

      // Switch to closed Task A while dialog & suggest are active.
      // Invoke sidebar buttons directly because the open modal dialog backdrop intercepts pointer hits.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-testid="sidebar-filter-closed"]')?.click();
      });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.evaluate((id) => {
        document.querySelector<HTMLElement>(`[data-testid="sidebar-task-${id}"]`)?.click();
      }, taskA.id);
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      expect(
        await page.evaluate(() => (window as unknown as { __wbSuggestAborted: boolean }).__wbSuggestAborted),
      ).toBe(true);

      // Switch back to Task B: uncommitted draft was cleaned up.
      await page.click('[data-testid="sidebar-filter-open"]');
      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      expect(
        await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value),
      ).not.toContain("未提交的任务 B 草稿");

      // 5. Late merge response updates Task B's cache without disturbing Task A.
      await page.evaluate(() => {
        (window as unknown as { __wbHoldMerge: boolean }).__wbHoldMerge = true;
      });
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForFunction(
        () => (window as unknown as { __wbMergeHeld: boolean }).__wbMergeHeld === true,
        { timeout: 10_000 },
      );

      // Switch to Task A while Task B's merge response is still held.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-testid="sidebar-filter-closed"]')?.click();
      });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.evaluate((id) => {
        document.querySelector<HTMLElement>(`[data-testid="sidebar-task-${id}"]`)?.click();
      }, taskA.id);
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="delivered_pr"]', {
        visible: true,
        timeout: 10_000,
      });

      // Release Task B's merge response; Task A stays on delivered_pr, while Task B's cache receives its receipt.
      await page.evaluate(() => {
        (window as unknown as { __wbReleaseMerge?: () => void }).__wbReleaseMerge?.();
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await page.$eval('[data-testid="task-delivery-bar"]', (el) => el.getAttribute("data-delivery-kind"))).toBe(
        "delivered_pr",
      );

      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(fs.existsSync(path.join(repoRoot, "task-b.ts"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __wbReleaseMerge?: () => void }).__wbReleaseMerge?.();
        })
        .catch(() => {});
      await browser.close();
    }
  }, 60_000);

  test("covers diff line windowing, runs usage summary, lightbox zoom/rotate, and notification toggle", async () => {
    if (!browserEnv) {
      throw new Error("Chromium browser required for UI QA");
    }
    const repoRoot = makeTempGitRepo();
    initProject(repoRoot, { privacyMode: "local" });
    const created = await createTask(repoRoot, { title: "UI 增强验证任务" });
    const wt = await createTaskWorktree(repoRoot, created.id);

    // Create a large (>650 lines) file change to exercise DIFF_LINE_WINDOW truncation & per-file stats.
    const bigLines = Array.from({ length: 650 }, (_, idx) => `export const line_${idx} = ${idx};`).join("\n") + "\n";
    fs.writeFileSync(path.join(wt.path!, "big.ts"), bigLines, "utf8");

    // Seed a completed run with usage/cost and a raw log file so RunsTab KPI strip & log toggle can be verified.
    const runId = "run-ui-qa-1";
    const runsDir = path.join(repoRoot, ".workbench", "tasks", created.id, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, `${runId}.log`), "hello from raw run log\n", "utf8");
    const taskPath = path.join(repoRoot, ".workbench", "tasks", created.id, "task.json");
    const taskJson = JSON.parse(fs.readFileSync(taskPath, "utf8")) as { runs: unknown[] };
    taskJson.runs.push({
      id: runId,
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: Date.now() - 4500,
      endedAt: Date.now(),
      exitCode: 0,
      durationMs: 4500,
      logPath: `runs/${runId}.log`,
      usage: {
        inputTokens: 10000,
        uncachedInputTokens: 4000,
        cacheReadTokens: 6000,
        cacheWriteTokens: 0,
        outputTokens: 2000,
        reasoningTokens: 0,
        totalTokens: 12000,
      },
      cost: {
        apiCostUsd: 0.05,
        equivalentCostUsd: 0.05,
        billingMode: "api",
        costSource: "reported",
        quotaPool: "default",
        currency: "USD",
      },
    });
    fs.writeFileSync(taskPath, JSON.stringify(taskJson, null, 2), "utf8");

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startWorkbenchServer({
      root: repoRoot,
      hubMode: false,
      port: 0,
      writeDiscovery: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv.chromePath,
      headless: browserEnv.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-notifications-btn"]', { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${created.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${created.id}"]`);
      await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 10_000 });

      // 1. Open Diff panel and verify per-file +650 stat + 600-line truncation button
      await page.click('[data-testid="header-diff-pill"]');
      await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { timeout: 10_000 });
      const navText = await page.$eval('[data-testid="task-diff-nav"]', (el) => el.textContent ?? "");
      expect(navText).toContain("+650");
      await page.click('[data-testid="task-diff-expand-lines"]');
      await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { hidden: true });

      // 2. Switch to Runs tab and verify KPI summary + expandable raw log view
      await page.click('[data-testid="right-tab-runs"]');
      await page.waitForSelector('[data-testid="runs-usage-summary"]', { timeout: 10_000 });
      const summaryText = await page.$eval('[data-testid="runs-usage-summary"]', (el) => el.textContent ?? "");
      expect(summaryText).toContain("4.5s");
      expect(summaryText).toContain("12.0k");
      expect(summaryText).toContain("60%");
      expect(summaryText).toContain("$0.05");

      await page.click(`[data-testid="run-tree-row-${runId}"] button`);
      await page.waitForSelector(`[data-testid="run-mode-log-${runId}"]`, { timeout: 10_000 });
      await page.waitForFunction(
        (id: string) =>
          (document.querySelector(`[data-testid="run-tree-row-${id}"] pre`)?.textContent ?? "").includes(
            "hello from raw run log",
          ),
        { timeout: 10_000 },
        runId,
      );

      // 3. Upload an image attachment and verify lightbox zoom + rotate + reset controls
      const localImage = path.join(repoRoot, "zoom-test.png");
      fs.writeFileSync(
        localImage,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const uploadButton = '[data-slot="composer-action-group"][data-align="start"] > button:first-of-type[aria-label="添加附件"]';
      const [chooser] = await Promise.all([
        page.waitForFileChooser(),
        page.click(uploadButton),
      ]);
      await chooser.accept([localImage]);
      await page.waitForSelector('[data-testid="composer-dock"] [data-testid="attachment-image"]', { timeout: 10_000 });
      await page.click('[data-testid="composer-dock"] [data-testid="attachment-image"]');
      await page.waitForSelector('[data-testid="lightbox-controls"]', { visible: true });

      const lightboxFullViewport = await page.evaluate(() => {
        const lightbox = document.querySelector('[data-testid="attachment-lightbox"]');
        if (!lightbox) return false;
        const rect = lightbox.getBoundingClientRect();
        return Math.round(rect.width) === window.innerWidth && Math.round(rect.height) === window.innerHeight;
      });
      expect(lightboxFullViewport).toBe(true);

      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("100%");
      await page.click('[data-testid="lightbox-zoom-in"]');
      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("125%");
      await page.click('[data-testid="lightbox-rotate"]');
      const rotatedTransform = await page.$eval(
        '[data-testid="lightbox-image"]',
        (el) => (el as HTMLElement).style.transform,
      );
      expect(rotatedTransform).toContain("rotate(90deg)");
      await page.click('[data-testid="lightbox-zoom-reset"]');
      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("100%");
      // Clicking the empty backdrop stage outside the image closes the full-screen preview.
      await page.mouse.click(24, 240);
      await page.waitForSelector('[data-testid="attachment-lightbox"]', { hidden: true });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  const runReloadPersistenceTest = browserEnv ? test : test.skip;
  runReloadPersistenceTest("reloading on a task detail page preserves the current task, Hub project, and history navigation", async () => {
    const repoA = makeTempGitRepo();
    const repoB = makeSiblingGitRepo(repoA, "repo-b");
    await initProject(repoA, { name: "Reload Alpha" });
    await initProject(repoB, { name: "Reload Beta" });

    const taskA = await createTask(repoA, { title: "Alpha 刷新保留测试" });
    await appendTaskMessage(repoA, taskA.id, { role: "user", text: "Alpha 用户消息内容" });
    await appendTaskMessage(repoA, taskA.id, { role: "assistant", text: "Alpha 助手回复内容" });

    const taskB = await createTask(repoB, { title: "Beta 跨项目刷新测试" });
    await appendTaskMessage(repoB, taskB.id, { role: "user", text: "Beta 用户消息内容" });
    await appendTaskMessage(repoB, taskB.id, { role: "assistant", text: "Beta 助手回复内容" });

    const projectA = registerHubProject(repoA, { name: "Reload Alpha", activate: true }).project;
    const projectB = registerHubProject(repoB, { name: "Reload Beta", activate: false }).project;

    const executor = new HubExecutor({
      initialHarnesses: [],
    });
    const server = await startWorkbenchServer({
      root: repoA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      // 1. Open root URL -> blank canvas on default project A.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');

      // 2. Select task in non-default project B -> URL tracks both project and task.
      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      const urlBeforeReload = new URL(page.url());
      expect(urlBeforeReload.searchParams.get("project")).toBe(projectB.id);
      expect(urlBeforeReload.searchParams.get("task")).toBe(taskB.id);

      // 3. Reloading on task detail must keep task B content instead of resetting to new-task-canvas.
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="new-task-canvas"]')).toBeNull();
      expect(await page.$eval("header", (el) => el.textContent ?? "")).toContain("Beta 跨项目刷新测试");

      // 4. Switch to task A, reload, then use browser Back/Forward to navigate between tasks.
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );

      await page.goBack();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      await page.goForward();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );

      // 5. Missing task id shows error state with a button to return to new task canvas; stale project id auto-recovers.
      await page.goto(`${server.url}/?project=${encodeURIComponent(projectA.id)}&task=task-nonexistent`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="task-detail-error"]', { timeout: 10_000 });
      await page.click('[data-testid="task-detail-reset-btn"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 10_000 });
      expect(new URL(page.url()).searchParams.get("task")).toBeNull();

      await page.goto(`${server.url}/?project=proj-removed&task=${encodeURIComponent(taskB.id)}`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 10_000 });
      const recoveredUrl = new URL(page.url());
      expect(recoveredUrl.searchParams.get("project")).toBe(projectA.id);
      expect(recoveredUrl.searchParams.get("task")).toBeNull();

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("clicking AI/review/plan file links opens the matching Diff file or Plan tab in the right panel", async () => {
    const repoRoot = makeTempGitRepo();
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "src", "beta.ts"), "export const betaA = 1;\nexport const betaB = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "unchanged.ts"), "export const stable = true;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add fixture files"], { cwd: repoRoot, stdio: "ignore" });

    initProject(repoRoot, { name: "file-links-demo" });
    const created = await createTask(repoRoot, { title: "文件链接联动右侧边栏测试" });
    const taskId = created.id;
    const wt = await createTaskWorktree(repoRoot, taskId);
    const wtRoot = wt.path!;

    fs.writeFileSync(path.join(wtRoot, "alpha.ts"), "export const alpha = 100;\n", "utf8");
    fs.writeFileSync(
      path.join(wtRoot, "src", "beta.ts"),
      "export const betaA = 1;\nexport const betaB = 200;\nexport const betaC = 300;\n",
      "utf8",
    );

    await saveTaskPlan(
      repoRoot,
      taskId,
      `# 实施计划\n\n重点修改 [beta.ts](src/beta.ts#L3) 并检查相关逻辑。\n`,
    );

    const betaFileUrl = `file://${path.join(wtRoot, "src", "beta.ts")}#L2`;
    const alphaFileUrl = `file://${path.join(wtRoot, "alpha.ts")}`;
    const unchangedFileUrl = `file://${path.join(wtRoot, "unchanged.ts")}`;
    const planFileUrl = `file://${path.join(repoRoot, ".workbench", "tasks", taskId, "plan.md")}`;

    await appendTaskMessage(repoRoot, taskId, {
      role: "assistant",
      text: [
        `已完成修改：`,
        `- [beta.ts](${betaFileUrl})`,
        `- [alpha.ts](${alphaFileUrl})`,
        `- [unchanged.ts](${unchangedFileUrl})`,
        `- [blocked](javascript:alert(1))`,
      ].join("\n"),
    });

    const diff = await getTaskDiff(repoRoot, taskId);
    const reviewReport = {
      id: "rev-links-1",
      reviewerHarness: "codex" as const,
      reviewerModel: "gpt-6.2-sol",
      verdict: "concern" as const,
      summary: "请核对方案与改动",
      markdown: `请对照 [plan.md](plan.md) 和 [完整方案](${planFileUrl}) 核对改动。`,
      reviewedCodeTreeHash: diff.observation.fingerprint,
      reviewedAt: Date.now(),
      findings: [
        {
          id: "f-1",
          severity: "medium" as const,
          title: "alpha 数值变更需确认",
          detail: "检查 alpha.ts 常量更新",
          files: ["alpha.ts:1"],
        },
        {
          id: "f-2",
          severity: "low" as const,
          title: "beta 边界补充说明",
          detail: "检查 src/beta.ts",
          files: ["src/beta.ts:2"],
        },
      ],
    };
    await recordTaskReview(repoRoot, taskId, reviewReport);
    const { message: reviewMsg } = await appendTaskMessage(repoRoot, taskId, {
      role: "reviewer",
      text: reviewReport.markdown,
      reviewReport,
    });

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: [],
      }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const openedTargetUrls: string[] = [];
    browser.on("targetcreated", (target: { type: () => string; url: () => string }) => {
      if (target.type() === "page") {
        openedTargetUrls.push(target.url());
      }
    });

    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector(`[data-testid="msg-reviewer-${reviewMsg.id}"]`, { timeout: 10_000 });

      const initialPageUrl = page.url();
      openedTargetUrls.length = 0;

      // Dangerous javascript: link must render as plain text span, never an anchor with href.
      const blockedCheck = await page.evaluate(() => {
        const feed = document.querySelector('[data-testid="message-feed"]');
        const anchor = Array.from(feed?.querySelectorAll("a") ?? []).find((a) => a.textContent === "blocked");
        return { hasAnchor: Boolean(anchor), feedHasBlockedText: (feed?.textContent ?? "").includes("blocked") };
      });
      expect(blockedCheck).toEqual({ hasAnchor: false, feedHasBlockedText: true });

      // 1. Click file:// link for src/beta.ts#L2 while right panel is collapsed -> opens Diff on src/beta.ts & highlights line 2.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/src/beta.ts"]',
        );
        if (!link) throw new Error("beta file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("wb-right-panel");
          const selected = document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "";
          const targeted = document.querySelector('.task-diff-line[data-targeted="true"]')?.textContent ?? "";
          return (
            panel?.getAttribute("data-open") === "true" &&
            selected.includes("beta.ts") &&
            targeted.includes("betaB = 200")
          );
        },
        { timeout: 10_000 },
      );

      // 2. Click bare [plan.md](plan.md) in reviewer message -> opens Plan tab without opening any new browser tab.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link="plan.md"]',
        );
        if (!link) throw new Error("plan.md link not found");
        link.click();
      });
      await page.waitForSelector('[data-testid="plan-document-preview"]', { visible: true, timeout: 10_000 });
      expect(page.url()).toBe(initialPageUrl);
      expect(openedTargetUrls).toEqual([]);

      // 3. Click [beta.ts](src/beta.ts#L3) INSIDE plan.md preview -> switches right panel to Diff on src/beta.ts line 3.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="plan-document-preview"] a[data-file-link="src/beta.ts"]',
        );
        if (!link) throw new Error("plan beta link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const selected = document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "";
          const targeted = document.querySelector('.task-diff-line[data-targeted="true"]')?.textContent ?? "";
          return selected.includes("beta.ts") && targeted.includes("betaC = 300");
        },
        { timeout: 10_000 },
      );

      // 4. Click alpha.ts:1 inside ReviewFindingsList -> switches Diff to alpha.ts WITHOUT unchecking the finding checkbox.
      const checkboxSelector = `[data-testid="review-finding-checkbox-${reviewMsg.id}-0"]`;
      const checkedBefore = await page.$eval(checkboxSelector, (el) => el.getAttribute("aria-checked"));
      expect(checkedBefore).toBe("true");
      await page.evaluate((msgId) => {
        const btn = document.querySelector<HTMLElement>(
          `[data-testid="review-findings-${msgId}"] button[data-file-link="alpha.ts"]`,
        );
        if (!btn) throw new Error("finding file button not found");
        btn.click();
      }, reviewMsg.id);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "").includes("alpha.ts"),
        { timeout: 10_000 },
      );
      const checkedAfter = await page.$eval(checkboxSelector, (el) => el.getAttribute("aria-checked"));
      expect(checkedAfter).toBe("true");

      // 5. Click unchanged.ts (not in diff) -> shows toast and keeps alpha.ts selected without navigating.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/unchanged.ts"]',
        );
        if (!link) throw new Error("unchanged file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("当前 Diff 中无此文件变更"),
        { timeout: 10_000 },
      );
      expect(
        await page.$eval('[data-testid="task-diff-selected"]', (el) => el.textContent ?? ""),
      ).toContain("alpha.ts");

      // 6. Click explicit .workbench/tasks/<id>/plan.md file:// link -> switches back to Plan tab.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/plan.md"]',
        );
        if (!link) throw new Error("explicit plan file link not found");
        link.click();
      });
      await page.waitForSelector('[data-testid="plan-document-preview"]', { visible: true, timeout: 10_000 });

      expect(page.url()).toBe(initialPageUrl);
      expect(openedTargetUrls).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("manages visible models and disabled CLI/sub-providers from Global Settings and filters model pickers", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const mockHarnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex CLI",
        subscription: "ChatGPT Plus",
        installed: true,
        executable: "/usr/local/bin/codex",
        defaultModel: "gpt-6.2-sol",
        detectedAt: Date.now(),
        models: [
          { id: "gpt-6.2-sol", provider: "openai-codex", tier: "sota", source: "detected" },
          { id: "gpt-6.1-terra", provider: "openai-codex", tier: "balanced", source: "detected", isLegacy: true },
        ],
      },
      {
        id: "agy",
        label: "Antigravity (agy)",
        subscription: "Google AI Pro",
        installed: true,
        executable: "/usr/local/bin/agy",
        defaultModel: "gemini-4-argon",
        detectedAt: Date.now(),
        models: [
          { id: "gemini-4-argon", provider: "google-antigravity", tier: "sota", source: "detected" },
        ],
      },
      {
        id: "omp",
        label: "oh-my-pi (omp)",
        subscription: "OMP Multi-Provider",
        installed: true,
        executable: "/usr/local/bin/omp",
        defaultModel: "anthropic/claude-opus-5-5",
        detectedAt: Date.now(),
        models: [
          { id: "anthropic/claude-opus-5-5", provider: "anthropic", tier: "sota", source: "detected" },
          { id: "qoder-cn/Qwen4-Max", provider: "qoder-cn", tier: "sota", source: "detected" },
        ],
      },
    ];

    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: mockHarnesses,
      }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();

    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-model-btn"]', { timeout: 10_000 });

      // 1. Open Composer model picker and jump directly into Global Settings -> CLI & Models via footer link.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-argon"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-omp::qoder-cn/Qwen4-Max"]', { timeout: 5_000 });
      await page.click('[data-testid="composer-model-manage-models"]');

      await page.waitForSelector('[data-testid="global-pane-cli"]', { timeout: 5_000 });

      // 2. Disable the entire agy CLI via its switch.
      await page.click('[data-testid="cli-toggle-agy"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-agy"]')?.textContent?.includes("已关闭"),
        { timeout: 5_000 },
      );

      // 3. Expand codex and uncheck gpt-6.1-terra (switches codex into allowlist mode automatically).
      await page.click('[data-testid="cli-expand-codex"]');
      await page.waitForSelector('[data-testid="cli-model-check-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-model-check-codex::gpt-6.1-terra"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-codex"]')?.textContent?.includes("仅显示 1 / 2"),
        { timeout: 5_000 },
      );

      // 4. Expand multi-provider omp and disable its qoder-cn sub-provider.
      await page.click('[data-testid="cli-expand-omp"]');
      await page.waitForSelector('[data-testid="cli-provider-toggle-omp-qoder-cn"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-provider-toggle-omp-qoder-cn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-omp"]')?.textContent?.includes("1/2 Provider"),
        { timeout: 5_000 },
      );

      // 5. Save global preferences and verify persistence + immediate Composer filtering.
      const [saveRes] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PUT" && res.url().includes("/api/hub/preferences"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="global-settings-save"]'),
      ]);
      expect(saveRes.status()).toBe(200);
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.2-sol"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-omp::anthropic/claude-opus-5-5"]', {
        timeout: 5_000,
      });
      expect(await page.$('[data-testid="composer-model-option-agy::gemini-4-argon"]')).toBeNull();
      expect(await page.$('[data-testid="composer-model-option-codex::gpt-6.1-terra"]')).toBeNull();
      expect(await page.$('[data-testid="composer-model-option-omp::qoder-cn/Qwen4-Max"]')).toBeNull();

      // 6. Re-open Global Settings via footer link, reset all, save, and verify models are restored.
      await page.click('[data-testid="composer-model-manage-models"]');
      await page.waitForSelector('[data-testid="cli-visibility-reset-all"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-visibility-reset-all"]');
      await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PUT" && res.url().includes("/api/hub/preferences"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="global-settings-save"]'),
      ]);
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-argon"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-omp::qoder-cn/Qwen4-Max"]', { timeout: 5_000 });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
