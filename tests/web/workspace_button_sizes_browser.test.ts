import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { approveDesign, createRequirement, initProject, propose } from "../../src/core/engine.ts";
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
  test("标题行沙箱/更多/抽屉按钮与运行横幅的终端/终止/阶段操作按钮保持同一尺寸", async () => {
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

      // 启动受控运行，让运行横幅渲染终端/终止/阶段操作三个按钮。
      await clickReady(page, '[data-testid="action-dispatch_implement"]');
      await page.waitForSelector('[data-testid="live-agent-banner"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="open-console-tab-btn"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="workspace-stop-run-btn"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="workspace-action-details-btn"]', { timeout: 8000 });

      // 运行横幅：终端与终止曾为 xs(24px)，阶段操作是 sm(28px)。
      expectSameSize(
        await measureControls(page, [
          '[data-testid="open-console-tab-btn"]',
          '[data-testid="workspace-stop-run-btn"]',
          '[data-testid="workspace-action-details-btn"]',
        ]),
        28,
      );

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
});
