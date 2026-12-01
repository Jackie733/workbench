import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequirement, initProject } from "../../src/core/engine.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";

const browserEnv = resolveTestBrowser();

interface BrowserPage {
  on(event: string, listener: (...args: any[]) => void): void;
  setViewport(vp: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForFunction(
    fn: string | ((...args: unknown[]) => boolean),
    opts?: { timeout?: number },
    ...args: unknown[]
  ): Promise<unknown>;
  click(sel: string): Promise<void>;
  type(sel: string, text: string): Promise<void>;
  evaluate<T>(fn: (...args: any[]) => T, ...args: any[]): Promise<T>;
  close(): Promise<void>;
}

interface BrowserInstance {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

const TOAST_SEL = '[data-slot="toast-root"]:not([data-ending-style])';

function makeGitRepo(prefix = "wb-create-nav-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeTempHub(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-create-nav-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
}

async function startServer(repo: string): Promise<WorkbenchServerHandle> {
  const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
  servers.push(server);
  return server;
}

async function openPage(server: WorkbenchServerHandle): Promise<BrowserPage> {
  const page = await browser!.newPage();
  await page.setViewport({ width: 1360, height: 900 });
  await page.goto(server.url, { waitUntil: "networkidle2" });
  return page;
}

async function createThroughModal(page: BrowserPage, goal: string, bug = false): Promise<void> {
  await page.click('[data-testid="new-req-btn"]');
  await page.waitForSelector('[data-testid="new-req-goal"]', { timeout: 10_000 });
  if (bug) {
    await page.click('[data-testid="new-req-kind-bug"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="save-draft-btn"]')?.textContent ?? "").includes("仅登记 Bug"),
      { timeout: 5_000 },
    );
  }
  await page.type('[data-testid="new-req-goal"]', goal);
  await page.click('[data-testid="save-draft-btn"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'), { timeout: 10_000 });
}

async function waitToastContains(page: BrowserPage, text: string): Promise<void> {
  await page.waitForFunction(
    (sel: unknown, expected: unknown) =>
      Array.from(document.querySelectorAll(String(sel))).some((el) =>
        (el.textContent ?? "").includes(String(expected)),
      ),
    { timeout: 10_000 },
    TOAST_SEL,
    text,
  );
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
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

afterAll(async () => {
  await browser?.close();
});

const suite = browserEnv ? describe : describe.skip;

suite("REQ-037 创建需求/Bug 后不默认进入详情", () => {
  test("空项目创建第一条需求后停留在列表引导态，点击新行再进入详情", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-create-nav-empty-");
    await initProject(repo, { name: "CreateNavEmpty", privacyMode: "local" });
    const server = await startServer(repo);
    const page = await openPage(server);
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.waitForSelector('[data-testid="new-req-btn"]', { timeout: 10_000 });
      await createThroughModal(page, "空项目第一条需求");

      await waitToastContains(page, "已创建需求 REQ-001");
      await page.waitForSelector('[data-testid="list-home-card"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });

      expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="ws-stage-badge"]')))).toBe(false);
      const rowSelected = await page.evaluate(
        () => document.querySelector('[data-testid="req-row-REQ-001"]')?.getAttribute("aria-current"),
      );
      expect(rowSelected).toBeNull();

      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="ws-stage-badge"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="req-row-REQ-001"]')?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
      );
      expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="list-home-card"]')))).toBe(false);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 40_000);

  test("已有 REQ-001 详情时创建 REQ-002，仍停留原详情且列表刷新", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-create-nav-existing-");
    await initProject(repo, { name: "CreateNavExisting", privacyMode: "local" });
    await createRequirement(repo, { goal: "已有需求保持选中" });
    const server = await startServer(repo);
    const page = await openPage(server);
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="ws-stage-badge"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="req-row-REQ-001"]')?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
      );

      await createThroughModal(page, "第二个需求不应自动打开");
      await waitToastContains(page, "已创建需求 REQ-002");
      await page.waitForSelector('[data-testid="req-row-REQ-002"]', { timeout: 10_000 });

      const afterCreate = await page.evaluate(() => ({
        firstSelected: document.querySelector('[data-testid="req-row-REQ-001"]')?.getAttribute("aria-current"),
        secondSelected: document.querySelector('[data-testid="req-row-REQ-002"]')?.getAttribute("aria-current"),
        topbarReqId: document.querySelector(".app-req-id")?.textContent ?? "",
        hasStageBadge: Boolean(document.querySelector('[data-testid="ws-stage-badge"]')),
        hasListHomeCard: Boolean(document.querySelector('[data-testid="list-home-card"]')),
      }));
      expect(afterCreate.firstSelected).toBe("true");
      expect(afterCreate.secondSelected).toBeNull();
      expect(afterCreate.topbarReqId).toContain("REQ-001");
      expect(afterCreate.hasStageBadge).toBe(true);
      expect(afterCreate.hasListHomeCard).toBe(false);

      await page.click('[data-testid="req-row-REQ-002"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="req-row-REQ-002"]')?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
      );
      await page.waitForFunction(
        () => (document.querySelector(".app-req-id")?.textContent ?? "").includes("REQ-002"),
        { timeout: 5_000 },
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 40_000);

  test("已有 REQ-001 详情时创建 Bug，不自动进入 Bug 详情", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-create-nav-bug-");
    await initProject(repo, { name: "CreateNavBug", privacyMode: "local" });
    await createRequirement(repo, { goal: "已有需求保持选中用于创建 Bug" });
    const server = await startServer(repo);
    const page = await openPage(server);
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="ws-stage-badge"]', { timeout: 10_000 });

      await createThroughModal(page, "登记一个不自动打开的 Bug", true);
      await waitToastContains(page, "已创建需求 REQ-002");
      await page.waitForSelector('[data-testid="req-row-REQ-002"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="req-bug-badge-REQ-002"]', { timeout: 10_000 });

      const afterCreate = await page.evaluate(() => ({
        firstSelected: document.querySelector('[data-testid="req-row-REQ-001"]')?.getAttribute("aria-current"),
        secondSelected: document.querySelector('[data-testid="req-row-REQ-002"]')?.getAttribute("aria-current"),
        bugDetailBadge: Boolean(document.querySelector('[data-testid="bug-kind-badge"]')),
        topbarReqId: document.querySelector(".app-req-id")?.textContent ?? "",
      }));
      expect(afterCreate.firstSelected).toBe("true");
      expect(afterCreate.secondSelected).toBeNull();
      expect(afterCreate.bugDetailBadge).toBe(false);
      expect(afterCreate.topbarReqId).toContain("REQ-001");

      await page.click('[data-testid="req-row-REQ-002"]');
      await page.waitForSelector('[data-testid="bug-kind-badge"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="req-row-REQ-002"]')?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 40_000);
});
