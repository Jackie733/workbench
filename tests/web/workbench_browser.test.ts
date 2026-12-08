import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, getTaskDiff, initProject, recordTaskReview } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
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

function waitForPanelWidth(page: Page, id: string, width: number) {
  return page.waitForFunction(
    (panelId, expected) => document.getElementById(panelId)?.getBoundingClientRect().width === expected,
    { timeout: 2000 },
    id,
    width,
  );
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

describe("Workbench v7 Browser E2E", () => {
  const runTest = browserEnv ? test : test.skip;

  runTest("loads minimal v7 UI, runs conversational turn, opens collapsed right Diff panel, and merges to main", async () => {
    let editedWorktree = "";
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7Demo",
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true }),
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
          capabilities: { steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true },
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
      await page.click('[data-testid="composer-send-btn"]');

      // Wait for assistant message to appear in borderless document feed
      await page.waitForSelector('[data-testid="message-feed"]', { timeout: 10_000 });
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
      await page.waitForSelector('[data-testid="composer-send-btn"]');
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
      await page.click('[data-testid="deliver-confirm-btn"]');

      // Verify code actually landed on main!
      await page.waitForFunction(
        () => document.body.innerText.includes("已 Squash 合入本地主干"),
        { timeout: 10_000 },
      );
      expect(fs.readFileSync(path.join(repoRoot, "hello.ts"), "utf8")).toContain("greeting = 'v7'");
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

      // 2. Open Project Settings coss Dialog -> renders Tabs, searchable RoutingModelPicker, and EffortControl
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="project-settings-modal"]');
      expect(await page.$('[data-testid="project-settings-modal"] [data-slot="tabs-list"]')).not.toBeNull();
      await page.waitForSelector('[data-testid="route-select-defaultLead-trigger"]');
      await page.waitForSelector('[data-testid="route-effort-defaultLead"]');

      // Open searchable model picker popover and select agy::gemini-4-neon
      await page.click('[data-testid="route-select-defaultLead-trigger"]');
      await page.waitForSelector('[data-testid="route-select-defaultLead-search"]');
      await page.type('[data-testid="route-select-defaultLead-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="route-select-defaultLead-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="route-select-defaultLead-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="route-select-defaultLead-trigger"]')?.textContent ?? "").includes("gemini-4-neon"),
        { timeout: 5_000 },
      );

      await page.keyboard.press("Escape");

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

  runTest("wraps long permission approval commands without overflow and renders expandable independent execution step rows", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StepsAndApprovalDemo",
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
    });

    const longCommand =
      'cd /home/tsien/.workbench-hub/worktrees/7c60ef609507/task-f81383a1da && grep -rn "sidebarOpen\\|toggleSidebar\\|setSidebarOpen\\|PanelLeft\\|sidebar" src/web/app.tsx src/web/components/workbench/CenterStage.tsx src/web/stores/uiStore.ts src/web/components/workbench/Sidebar.tsx tests/web/workbench_browser.test.ts';

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", interactiveApproval: true, tokenStreaming: true, nativeResume: true }),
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
            summary: longCommand,
            inputText: longCommand,
          });
          options.onDelta("text", "正在检查侧边栏状态定义。");

          const decision = await options.onApprovalRequest?.({
            protocol: "acp",
            kind: "command",
            toolName: longCommand,
            title: longCommand,
            command: longCommand,
            cwd: options.cwd,
          });

          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "step-cmd-2",
            toolName: "bash",
            category: "bash",
            summary: longCommand,
            output: decision?.allowed ? "matched 12 lines" : "denied",
            isError: !decision?.allowed,
            durationMs: 340,
          });
          options.onReplyText("已完成检查，所有步骤均已独立展示并支持展开查看。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", interactiveApproval: true, tokenStreaming: true, nativeResume: true },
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

      // Switch to supervised mode so the command triggers a real interactive approval card.
      await page.click('[data-testid="composer-perm-btn"]');
      await page.waitForSelector('[role="menu"]');
      await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
        const supervised = items.find((el) => el.textContent?.includes("每步确认"));
        supervised?.click();
      });

      await page.type('[data-testid="composer-input"]', "检查侧边栏状态并执行 grep 命令");
      await page.click('[data-testid="composer-send-btn"]');

      // 1. Wait for both the approval card and live independent execution steps to render.
      await page.waitForSelector('[data-testid^="approval-card-"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="live-execution-steps"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-step-step-read-1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-step-step-cmd-2"]', { timeout: 10_000 });

      // 2. Assert zero horizontal overflow on the approval card, its command box, and the viewport.
      const overflowCheck = await page.evaluate(() => {
        const composer = document.querySelector<HTMLElement>('[data-testid="wb-composer"]');
        const card = document.querySelector<HTMLElement>('[data-testid^="approval-card-"]');
        const title = card?.querySelector<HTMLElement>('[data-slot="alert-title"]');
        const pre = card?.querySelector<HTMLElement>('[data-testid^="approval-command-"]');
        if (!composer || !card || !title || !pre) return null;
        const cRect = composer.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const titleRect = title.getBoundingClientRect();
        const preRect = pre.getBoundingClientRect();
        return {
          cardFitsComposer: cardRect.right <= cRect.right + 1 && cardRect.left >= cRect.left - 1,
          titleFitsCard: titleRect.right <= cardRect.right + 1,
          preFitsCard: preRect.right <= cardRect.right + 1,
          preScrollFitsWidth: pre.scrollWidth <= pre.clientWidth + 2,
          viewportNoOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
        };
      });
      expect(overflowCheck).toEqual({
        cardFitsComposer: true,
        titleFitsCard: true,
        preFitsCard: true,
        preScrollFitsWidth: true,
        viewportNoOverflow: true,
      });

      // 3. Verify live execution step row expands & collapses detail, and block collapses & re-expands.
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

      // 4. Approve the command -> run completes and transitions to persisted message with independent step rows.
      await page.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-testid^="approval-card-"]');
        const allowBtn = Array.from(card?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) =>
          b.textContent?.includes("允许本次"),
        );
        allowBtn?.click();
      });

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
      expect(completedDetail).toContain("matched 12 lines");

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
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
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
        interactiveApproval: false,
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
            interactiveApproval: false,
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
});
