import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { createRequirement, initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";
import { selectUiOption } from "./coss_select_helper.ts";

const browserEnv = resolveTestBrowser();
const HAS_BROWSER = browserEnv !== null;

interface BrowserPage {
  setViewport(vp: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForFunction(
    fn: string | ((...args: any[]) => boolean),
    opts?: { timeout?: number },
    ...args: unknown[]
  ): Promise<unknown>;
  click(sel: string): Promise<void>;
  select(sel: string, ...values: string[]): Promise<string[]>;
  evaluate<T>(fn: (...args: any[]) => T, ...args: any[]): Promise<T>;
  on(ev: string, fn: (...args: any[]) => void): void;
  close(): Promise<void>;
}

interface BrowserInstance {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-runner-align-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "calc.ts"), "export const add = (a: number, b: number) => a + b;\n");
  execFileSync("git", ["add", "calc.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

const HARNESSES: HarnessInfo[] = [
  {
    id: "codex",
    label: "Codex CLI",
    subscription: "ChatGPT Plus",
    installed: true,
    executable: "codex",
    models: [
      { id: "gpt-6-astra", tier: "sota", source: "detected" },
      // 锁定强度模型：单一下拉项进入 effortCap.mode === "locked" 分支。
      {
        id: "gpt-6-astra-high",
        tier: "sota",
        source: "detected",
        effortLocked: true,
        supportedEfforts: ["high"],
        defaultEffort: "high",
      },
    ],
    defaultModel: "gpt-6-astra",
    detectedAt: Date.now(),
  },
];

async function startScenario(): Promise<{
  page: BrowserPage;
  server: WorkbenchServerHandle;
  pageErrors: string[];
}> {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-runner-align-hub-"));
  tempDirs.push(hubDir);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  const repo = initGitRepo();
  await initProject(repo, {
    name: "AlignRepo",
    privacyMode: "local",
    routing: {
      defaultLead: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
      sotaLead: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
      reviewer: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
      autoReview: false,
      autoHeal: false,
    },
  });
  await createRequirement(repo, {
    goal: "验证模型与思考强度控件尺寸一致",
    criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
  });

  const executor = new HubExecutor({ initialHarnesses: structuredClone(HARNESSES) });
  const server = await startWorkbenchServer({
    root: repo,
    port: 0,
    writeDiscovery: false,
    hubMode: true,
    executor,
  });
  servers.push(server);

  const page = await browser!.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err: Error) => pageErrors.push(err.message));
  await page.setViewport({ width: 1360, height: 900 });
  return { page, server, pageErrors };
}

interface ControlMetrics {
  height: number;
  top: number;
  radius: number;
  fontSize: number;
  /** 前置图标（模型 Cpu / 思考强度 Gauge）是否渲染在触发器内部 */
  leadingIconInside: boolean;
  leadingIconSize: number;
  /** 触发器之外（同一父级）是否还有游离图标，历史上思考强度图标就渲染在组件外 */
  externalIconCount: number;
}

async function readControlMetrics(page: BrowserPage, testId: string, compact: boolean): Promise<ControlMetrics> {
  return page.evaluate(
    (id: string, isCompact: boolean) => {
      const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      if (!el) throw new Error(`missing ${id}`);
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      // 锁定态 Badge 是 <span><svg/><span>文本</span></span>，没有 select-value，
      // 用内部第一个 span 作为字号取样节点。
      const label = isCompact
        ? (el.querySelector(".font-mono") ?? el.querySelector('[data-slot="select-value"]') ?? el.querySelector("span"))
        : (el.querySelector('[data-slot="select-value"]') ?? el.querySelector(".font-mono") ?? el.querySelector("span"));
      const fontSize = label ? Number.parseFloat(getComputedStyle(label as HTMLElement).fontSize) : -1;
      const leadingIcon =
        (el.querySelector('[data-slot="select-leading-icon"] svg') as SVGSVGElement | null) ??
        (el.querySelector("svg") as SVGSVGElement | null);
      const iconRect = leadingIcon?.getBoundingClientRect();
      return {
        height: Math.round(rect.height * 100) / 100,
        top: Math.round(rect.top * 100) / 100,
        radius: Number.parseFloat(style.borderTopLeftRadius),
        fontSize,
        leadingIconInside: Boolean(
          iconRect && iconRect.left >= rect.left - 0.5 && iconRect.right <= rect.right + 0.5,
        ),
        leadingIconSize: iconRect ? Math.round(iconRect.width * 100) / 100 : -1,
        externalIconCount: el.parentElement
          ? el.parentElement.querySelectorAll("svg").length - el.querySelectorAll("svg").length
          : 0,
      };
    },
    testId,
    compact,
  );
}

function expectAligned(
  model: ControlMetrics,
  effort: ControlMetrics,
  expected: { height: number; fontSize: number; iconSize: number },
): void {
  expect(model.height).toBe(expected.height);
  expect(effort.height).toBe(expected.height);
  expect(model.top).toBe(effort.top);
  expect(model.radius).toBe(effort.radius);
  expect(model.fontSize).toBe(expected.fontSize);
  expect(effort.fontSize).toBe(expected.fontSize);
  expect(model.leadingIconInside).toBe(true);
  expect(effort.leadingIconInside).toBe(true);
  expect(model.leadingIconSize).toBe(expected.iconSize);
  expect(effort.leadingIconSize).toBe(expected.iconSize);
  expect(model.externalIconCount).toBe(0);
  expect(effort.externalIconCount).toBe(0);
}

function expectLockedAligned(
  model: ControlMetrics,
  locked: ControlMetrics,
  expected: { height: number; fontSize: number; iconSize: number },
): void {
  expect(model.height).toBe(expected.height);
  expect(locked.height).toBe(expected.height);
  expect(model.top).toBe(locked.top);
  expect(model.radius).toBe(locked.radius);
  expect(model.fontSize).toBe(expected.fontSize);
  expect(locked.fontSize).toBe(expected.fontSize);
  expect(model.leadingIconInside).toBe(true);
  expect(locked.leadingIconInside).toBe(true);
  expect(model.leadingIconSize).toBe(expected.iconSize);
  expect(locked.leadingIconSize).toBe(expected.iconSize);
  expect(model.externalIconCount).toBe(0);
  // 锁定态 Badge 与模型触发器共享父级，父级的 svg 统计天然包含模型控件图标，
  // 图标内嵌已由 leadingIconInside 覆盖，因此不在此断言 externalIconCount。
}

beforeAll(async () => {
  if (!browserEnv) return;
  const mod = (await import(browserEnv.puppeteerPath)) as {
    default: { launch(opts: Record<string, unknown>): Promise<BrowserInstance> };
  };
  browser = await mod.default.launch({
    executablePath: browserEnv.chromePath,
    headless: browserEnv.headless,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
}, 15_000);

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop();
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

afterAll(async () => {
  if (browser) {
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 2000))]);
  }
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

suite("REQ-030 模型选择与思考强度控件尺寸一致", () => {
  test("横幅与抽屉中的两个控件高度、字号、圆角一致且图标都内嵌在触发器内", async () => {
    const { page, server, pageErrors } = await startScenario();
    try {
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="hub-sidebar"]', { timeout: 5000 });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="banner-runner-select-trigger"]', { timeout: 5000 });
      await page.waitForSelector('[data-testid="banner-runner-select-effort"]', { timeout: 5000 });

      // 标准密度（横幅）：与同排 sm 尺寸按钮一致，都是 28px / 11.5px / 16px 图标。
      expectAligned(
        await readControlMetrics(page, "banner-runner-select-trigger", false),
        await readControlMetrics(page, "banner-runner-select-effort", false),
        { height: 28, fontSize: 11.5, iconSize: 16 },
      );

      // 内嵌前置图标不能吞掉触发器自身的点击区域。
      await selectUiOption(page, '[data-testid="banner-runner-select-effort"]', "high");
      expect(
        await page.evaluate(() =>
          document.querySelector('[data-testid="banner-runner-select-effort"]')?.getAttribute("data-value"),
        ),
      ).toBe("high");

      // 紧凑密度（右侧抽屉）：模型触发器此前被 sm:h-6 压到 24px，思考强度却是 28px。
      await page.click('[data-testid="toggle-drawer-btn"]');
      await page.waitForSelector('[data-testid="drawer-runner-select-trigger"]', { timeout: 5000 });
      await page.waitForSelector('[data-testid="drawer-runner-select-effort"]', { timeout: 5000 });
      expectAligned(
        await readControlMetrics(page, "drawer-runner-select-trigger", true),
        await readControlMetrics(page, "drawer-runner-select-effort", true),
        { height: 28, fontSize: 11, iconSize: 14 },
      );

      // 内嵌图标后抽屉内的操作行仍保持单行，不被控件撑破。
      const composerOverflow = await page.evaluate(() => {
        const row = document.querySelector('[data-slot="composer-actions"]') as HTMLElement | null;
        return row ? row.scrollWidth - row.clientWidth : -1;
      });
      expect(composerOverflow).toBeGreaterThanOrEqual(0);
      expect(composerOverflow).toBeLessThanOrEqual(1);

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  test("锁定态思考强度标签在标准与紧凑密度下与模型控件等高、同字号、同圆角", async () => {
    const { page, server, pageErrors } = await startScenario();
    try {
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="hub-sidebar"]', { timeout: 5000 });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="banner-runner-select-trigger"]', { timeout: 5000 });

      // 选中固定推理强度的模型，进入 effortCap.mode === "locked" 分支。
      await page.select('[data-testid="banner-runner-select"]', "codex::gpt-6-astra-high");
      await page.waitForSelector('[data-testid="banner-runner-select-effort-locked"]', { timeout: 5000 });

      // 桌面标准密度：Badge 默认的 sm:h-4.5 / sm:text-xs 曾把高度压到 18px。
      expectLockedAligned(
        await readControlMetrics(page, "banner-runner-select-trigger", false),
        await readControlMetrics(page, "banner-runner-select-effort-locked", false),
        { height: 28, fontSize: 11.5, iconSize: 16 },
      );

      // 窄屏（<640px）标准密度：模型按钮为 32px，锁定标签也必须保持 32px。
      await page.setViewport({ width: 600, height: 900 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="banner-runner-select-trigger"]');
          return el ? Math.round(el.getBoundingClientRect().height) === 32 : false;
        },
        { timeout: 3000 },
      );
      expectLockedAligned(
        await readControlMetrics(page, "banner-runner-select-trigger", false),
        await readControlMetrics(page, "banner-runner-select-effort-locked", false),
        { height: 32, fontSize: 11.5, iconSize: 16 },
      );

      // 紧凑密度（右侧抽屉）：锁定标签同样为 28px / 11px / 14px 图标。
      await page.setViewport({ width: 1360, height: 900 });
      await page.click('[data-testid="toggle-drawer-btn"]');
      await page.waitForSelector('[data-testid="drawer-runner-select-trigger"]', { timeout: 5000 });
      await page.select('[data-testid="drawer-runner-select"]', "codex::gpt-6-astra-high");
      await page.waitForSelector('[data-testid="drawer-runner-select-effort-locked"]', { timeout: 5000 });
      expectLockedAligned(
        await readControlMetrics(page, "drawer-runner-select-trigger", true),
        await readControlMetrics(page, "drawer-runner-select-effort-locked", true),
        { height: 28, fontSize: 11, iconSize: 14 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
