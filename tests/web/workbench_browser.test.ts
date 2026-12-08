import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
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
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Minimal v7 shell mounts cleanly, right panel is CLOSED by default!
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await page.waitForSelector('[data-testid="composer-input"]');
      const rightPanelInitially = await page.$('[data-testid="wb-right-panel"]');
      expect(rightPanelInitially).toBeNull();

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

      // 4. Open default-collapsed RightPanel via top Diff pill and merge to main
      await page.waitForSelector('[data-testid="header-diff-pill"]');
      await page.click('[data-testid="header-diff-pill"]');
      await page.waitForSelector('[data-testid="wb-right-panel"]');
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
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => !document.querySelector('[data-testid="wb-sidebar"]'));
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "sidebar-expand-btn",
      );

      // Re-expand via keyboard: focus must move back to the collapse toggle inside the sidebar.
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="wb-sidebar"]');
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") === "sidebar-collapse-btn" &&
          Boolean(document.activeElement?.closest('[data-testid="wb-sidebar"]')),
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
