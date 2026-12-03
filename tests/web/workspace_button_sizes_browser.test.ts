import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { approveDesign, createRequirement, initProject, propose } from "../../src/core/engine.ts";
import { runVerification } from "../../src/core/runner.ts";
import { createOrReuseWorktree } from "../../src/core/worktree.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  type BrowserPage,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  controlledRunScript,
  HAS_BROWSER,
  initGitRepoIn,
  installedCodexHarness,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

interface ControlMetrics {
  selector: string;
  height: number;
  top: number;
  radius: string;
  fontSize: string;
}

/** 读取同一行内各控件的外框尺寸，用于断言视觉高度一致。 */
async function measureControls(page: BrowserPage, selectors: string[]): Promise<ControlMetrics[]> {
  return page.evaluate((items: string[]) =>
    items.map((selector) => {
      const el = document.querySelector(selector) as HTMLElement | null;
      if (!el) return { selector, height: -1, top: -1, radius: "", fontSize: "" };
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        selector,
        height: Math.round(rect.height * 100) / 100,
        top: Math.round(rect.top * 100) / 100,
        radius: style.borderTopLeftRadius,
        fontSize: style.fontSize,
      };
    }),
  selectors);
}

function expectSameSize(controls: ControlMetrics[], expectedHeight: number): void {
  for (const control of controls) {
    expect(control.height, `${control.selector} must be rendered`).toBeGreaterThan(0);
    expect(Math.abs(control.height - expectedHeight), `${control.selector} height`).toBeLessThanOrEqual(1);
  }
  const tops = controls.map((control) => control.top);
  const radii = new Set(controls.map((control) => control.radius));
  const fontSizes = new Set(controls.map((control) => control.fontSize));
  expect(Math.max(...tops) - Math.min(...tops), "controls must share one row top").toBeLessThanOrEqual(1);
  expect(radii.size, `radii must match: ${[...radii].join(", ")}`).toBe(1);
  expect(fontSizes.size, `font sizes must match: ${[...fontSizes].join(", ")}`).toBe(1);
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 15_000);

afterEach(() => {
  cleanupE2eResources(servers, tempDirs, origHubDir);
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

suite("REQ-031 工作区按钮尺寸一致", () => {
  test("标题行沙箱/更多/抽屉按钮与运行横幅的终止按钮保持同一尺寸且无重复入口", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-btn-size-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);
    await initProject(repo, { name: "ButtonSize", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "验证工作区按钮尺寸一致",
      criteria: [{ id: "AC-1", description: "echo ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# 方案\n验证按钮尺寸。", actor: "agent" });
    await approveDesign(repo, "REQ-001", {});
    // 建立 Worktree 沙箱，标题行才会渲染沙箱状态按钮。
    await createOrReuseWorktree(repo, "REQ-001", { branchPrefix: "feat" });

    const doneFile = path.join(hubDir, "run-done");
    const codeFile = path.join(hubDir, "run-code");
    const executor = new HubExecutor({
      initialHarnesses: [installedCodexHarness()],
      commandBuilder: () => ({
        command: "bash",
        args: ["-c", controlledRunScript(doneFile, codeFile)],
        displayCommand: "controlled-agent",
      }),
    });
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    servers.push(server);

    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8000 });
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="sandbox-status-btn"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="toggle-drawer-btn"]', { timeout: 8000 });

      // 标题行：沙箱、更多、抽屉切换此前混用 xs(24px) 与 sm(28px)。
      expectSameSize(
        await measureControls(page, [
          '[data-testid="sandbox-status-btn"]',
          '[data-testid="more-menu-btn"]',
          '[data-testid="toggle-drawer-btn"]',
        ]),
        28,
      );

      // 启动受控运行，让运行横幅只保留终止按钮，不再出现重复的终端/阶段操作入口。
      await clickReady(page, '[data-testid="action-dispatch_implement"]');
      await page.waitForSelector('[data-testid="live-agent-banner"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="live-banner-preview"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="workspace-stop-run-btn"]', { timeout: 8000 });

      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="open-console-tab-btn"]'))),
        "运行横幅不应再渲染重复的查看终端流按钮",
      ).toBe(false);
      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="workspace-action-details-btn"]'))),
        "运行横幅不应再渲染重复的阶段操作按钮",
      ).toBe(false);

      // 运行横幅：终止按钮与标题行控件同为 28px，且不出现上下叠放的两个溢出菜单。
      expectSameSize(await measureControls(page, ['[data-testid="workspace-stop-run-btn"]']), 28);
      expect(
        await page.evaluate(() => document.querySelectorAll('[data-testid="more-menu-btn"]').length),
      ).toBe(1);

      // 主动终止并等待运行收尾，避免清理临时项目时仍有运行在写回。
      await clickReady(page, '[data-testid="workspace-stop-run-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="live-agent-banner"]'), { timeout: 8000 });

      expect(pageErrors).toEqual([]);
    } finally {
      // 释放受控运行，避免测试结束后仍残留 bash 轮询进程。
      fs.writeFileSync(codeFile, "0\n");
      fs.writeFileSync(doneFile, "1\n");
      await page.close();
    }
  }, 45_000);

  test("阶段动作去重：横幅内联动作不再重复出现在「更多」菜单", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-btn-dedup-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);
    await initProject(repo, { name: "ButtonDedup", privacyMode: "local" });
    // 草稿态：横幅已内联「快速通道」，菜单不应再重复。
    await createRequirement(repo, {
      goal: "验证草稿态快速通道去重",
      criteria: [{ id: "AC-1", description: "echo ok", required: true, command: "echo ok" }],
    });
    // 待审查态：横幅主按钮已是「发起跨模型审查」，第二行不应再出现审查按钮。
    await createRequirement(repo, {
      goal: "验证待审查态交叉审查去重",
      criteria: [{ id: "AC-1", description: "echo ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-002", { designMarkdown: "# 方案\n验证去重。", actor: "agent" });
    await approveDesign(repo, "REQ-002", {});
    await runVerification(repo, "REQ-002", { command: "echo ok", criterionIds: ["AC-1"] });

    const executor = new HubExecutor({ initialHarnesses: [installedCodexHarness()] });
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    servers.push(server);

    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8000 });

      // 草稿态：内联快速通道唯一可见，菜单中不再出现同名项，也不再有第二个溢出按钮。
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="action-authorize_fast_track"]', { timeout: 8000 });
      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="workspace-action-details-btn"]'))),
      ).toBe(false);
      await clickReady(page, '[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5000 });
      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="menu-fast-track-btn"]'))),
      ).toBe(false);
      await page.keyboard.press("Escape");

      // 待审查态：主按钮已内联审查，第二行与菜单均不得重复。
      await clickReady(page, '[data-testid="req-row-REQ-002"]');
      await page.waitForSelector('[data-testid="action-dispatch_review"]', { timeout: 8000 });
      expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="run-review-btn"]')))).toBe(false);
      await clickReady(page, '[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5000 });
      expect(
        await page.evaluate(() =>
          document.querySelectorAll('[data-testid="more-menu"] [data-testid="action-dispatch_review"]').length,
        ),
      ).toBe(0);
      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="action-request_changes"]'))),
      ).toBe(true);
      await page.keyboard.press("Escape");

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);
});
