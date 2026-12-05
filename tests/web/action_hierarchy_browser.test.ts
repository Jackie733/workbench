import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  cancelRequirement,
  createRequirement,
  initProject,
  linkRequirementGitHubIssue,
  propose,
  recordDeliverySettlement,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runVerification } from "../../src/core/runner.ts";
import { inspectSandboxDrift } from "../../src/core/worktree/drift.ts";
import { createOrReuseWorktree } from "../../src/core/worktree/setup.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  type BrowserPage,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  HAS_BROWSER,
  initGitRepoIn,
  installedCodexHarness,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const originalHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

interface HierarchyRequirements {
  active: string;
  activeSandboxPath: string;
  decision: string;
  coding: string;
  done: string;
  complete: string;
  cancelled: string;
}

async function createRequirementWithCriterion(root: string, goal: string): Promise<string> {
  const created = await createRequirement(root, {
    goal,
    criteria: [{ id: "AC-1", description: "浏览器层级回归可通过", required: true, command: "echo ok" }],
  });
  return created.state.id;
}

async function approveRequirementDesign(root: string, id: string): Promise<void> {
  await propose(root, id, { designMarkdown: `# ${id} 方案\n用于操作层级回归。`, actor: "agent" });
  await approveDesign(root, id, { baseline: await observeGitSnapshot(root) });
}

async function seedHierarchyRequirements(root: string): Promise<HierarchyRequirements> {
  const active = await createRequirementWithCriterion(root, "当前活跃需求：明确主操作");
  const activeSandbox = await createOrReuseWorktree(root, active);
  fs.writeFileSync(path.join(root, "home-sync-base.ts"), "export const homeSyncBase = true;\n");
  execFileSync("git", ["add", "home-sync-base.ts"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "advance base for Home sandbox sync"], { cwd: root, stdio: "ignore" });
  const activeDrift = await inspectSandboxDrift(root, active, { includeSiblings: false, fetchRemote: false });
  if (!activeDrift?.canAutoSync) throw new Error("Home sandbox sync fixture must be cleanly behind main.");

  const decision = await createRequirementWithCriterion(root, "待审批需求：检查次级操作");
  await propose(root, decision, { designMarkdown: `# ${decision} 方案\n等待用户审批。`, actor: "agent" });

  const coding = await createRequirementWithCriterion(root, "研发中需求：验证运行反馈与上下文");
  await approveRequirementDesign(root, coding);

  const complete = await createRequirementWithCriterion(root, "已完成需求：验证 Done scope");
  await approveRequirementDesign(root, complete);
  fs.writeFileSync(path.join(root, "calc.ts"), "export const add = (a: number, b: number) => a + b;\nexport const hierarchyReady = true;\n");
  await runVerification(root, complete, { command: "echo ok", criterionIds: ["AC-1"] });
  const completeSnapshot = await observeGitSnapshot(root);
  const completeAcceptance = await acceptRequirement(root, complete, { currentCodeSnapshotHash: completeSnapshot!.fingerprint });

  execFileSync("git", ["add", "calc.ts"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "deliver completed fixture"], { cwd: root, stdio: "ignore" });
  await recordDeliverySettlement(root, complete, {
    settlement: {
      acceptedAt: completeAcceptance.state.acceptance!.acceptedAt,
      mode: "local",
      targetBranch: execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim(),
      landedCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      landedAt: Date.now(),
      mainSync: "not_required",
      sandboxCleanup: "not_required",
      reason: null,
    },
  });

  const done = await createRequirementWithCriterion(root, "已验收待交付需求：验证交付操作层级");
  await approveRequirementDesign(root, done);
  fs.writeFileSync(path.join(root, "calc.ts"), "export const add = (a: number, b: number) => a + b;\nexport const hierarchyReady = true;\nexport const pendingDelivery = true;\n");
  await runVerification(root, done, { command: "echo ok", criterionIds: ["AC-1"] });
  const acceptedSnapshot = await observeGitSnapshot(root);
  await acceptRequirement(root, done, { currentCodeSnapshotHash: acceptedSnapshot!.fingerprint });

  const cancelled = await createRequirementWithCriterion(root, "已取消需求：验证破坏性操作确认");
  await cancelRequirement(root, cancelled, { reason: "初始取消态回归数据" });

  await linkRequirementGitHubIssue(root, decision, {
    repo: "acme/workbench",
    issue: {
      number: 17,
      url: "https://github.com/acme/workbench/issues/17",
      title: "Action hierarchy regression fixture",
      state: "open",
      lastSyncedAt: Date.now(),
    },
  });

  return { active, activeSandboxPath: activeSandbox.worktreePath, decision, coding, done, complete, cancelled };
}

async function readRowIds(page: BrowserPage): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-testid^='req-row-']"))
      .filter((element) => element.classList.contains("req-row"))
      .map((element) => element.dataset.testid ?? ""),
  );
}

async function focusMenuItem(page: BrowserPage, testId: string): Promise<boolean> {
  for (let index = 0; index < 40; index += 1) {
    const current = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");
    if (current === testId) return true;
    await page.keyboard.press("ArrowDown");
  }
  return (await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "")) === testId;
}

async function captureIssue17Screenshots(page: BrowserPage): Promise<void> {
  const directory = process.env.WORKBENCH_ISSUE17_SCREENSHOT_DIR;
  const sha = process.env.WORKBENCH_ISSUE17_SCREENSHOT_SHA;
  if (!directory && !sha) return;
  if (!directory || !sha || !/^[a-f0-9]{40}$/i.test(sha)) {
    throw new Error("Set WORKBENCH_ISSUE17_SCREENSHOT_DIR and the exact 40-character WORKBENCH_ISSUE17_SCREENSHOT_SHA together.");
  }
  fs.mkdirSync(directory, { recursive: true });
  for (const width of [1000, 2000]) {
    await page.setViewport({ width, height: width === 1000 ? 960 : 1200 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const layout = await page.evaluate(() => ({
      viewportWidth: window.innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      selected: document.querySelector('[data-testid="ws-stage-badge"]')?.textContent?.trim() ?? "",
    }));
    expect(layout.viewportWidth).toBe(width);
    expect(layout.pageWidth, `page must not overflow at ${width}px`).toBeLessThanOrEqual(width);
    expect(layout.selected).toContain("研发中");
    await page.screenshot({
      path: path.join(directory, `issue-17-${width}px-${sha}.png`),
      fullPage: false,
    });
  }
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 15_000);

afterEach(() => {
  cleanupE2eResources(servers, tempDirs, originalHubDir);
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;
suite("Issue #17 Home 与工作区主次操作层级", () => {
  test("Home 空态、四个 scope、搜索及需求行键盘进入详情", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-issue17-home-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const root = initGitRepoIn(tempDirs);
    await initProject(root, { name: "操作层级回归", privacyMode: "local" });
    const server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false });
    servers.push(server);
    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    try {
      await page.setViewport({ width: 1000, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 8_000 });
      await page.waitForSelector('[data-testid="sb-empty-state"]', { timeout: 8_000 });

      const emptyHome = await page.evaluate(() => {
        const create = document.querySelector('[data-testid="new-req-btn"]') as HTMLButtonElement | null;
        const search = document.querySelector('[data-testid="search-input"]') as HTMLInputElement | null;
        const scopes = Array.from(document.querySelectorAll<HTMLElement>('[data-action="set-scope"]'));
        const createRect = create?.getBoundingClientRect();
        return {
          createVisible: Boolean(create && createRect && createRect.width > 0 && createRect.height > 0 && getComputedStyle(create).visibility !== "hidden"),
          createEnabled: Boolean(create && !create.disabled),
          createPrimary: Boolean(create?.className.includes("bg-primary")),
          createLabel: create?.innerText.trim() ?? "",
          scopes: scopes.length,
          visibleScopes: scopes.filter((scope) => {
            const rect = scope.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && getComputedStyle(scope).visibility !== "hidden";
          }).length,
          searchVisible: Boolean(search && search.getBoundingClientRect().width > 0 && search.getBoundingClientRect().height > 0),
        };
      });
      expect(emptyHome).toMatchObject({ createVisible: true, createEnabled: true, createPrimary: true, scopes: 4, visibleScopes: 4, searchVisible: true });
      expect(emptyHome.createLabel).toBeTruthy();
      await clickReady(page, '[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-modal"]', { timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'), { timeout: 5_000 });

      const requirements = await seedHierarchyRequirements(root);
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="req-row-${requirements.active}"]`, { timeout: 8_000 });
      await page.waitForSelector(`[data-testid="req-sync-sandbox-btn-${requirements.active}"]`, { timeout: 8_000 });
      const homeSyncState = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="req-sync-sandbox-btn-"]'));
        return {
          ids: buttons.map((button) => button.dataset.testid ?? ""),
          allSecondary: buttons.every((button) => button.className.includes("bg-popover")),
          allVisible: buttons.every((button) => {
            const rect = button.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden";
          }),
          allEnabled: buttons.every((button) => !(button as HTMLButtonElement).disabled),
          allLabeled: buttons.every((button) => Boolean(button.textContent?.trim())),
        };
      });
      expect(homeSyncState).toEqual({
        ids: [`req-sync-sandbox-btn-${requirements.active}`],
        allSecondary: true,
        allVisible: true,
        allEnabled: true,
        allLabeled: true,
      });
      const populatedHomePrimaryActions = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="home-view"] button'))
          .filter((button) => {
            const rect = button.getBoundingClientRect();
            return button.classList.contains("bg-primary") && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden";
          })
          .map((button) => button.dataset.testid ?? ""),
      );
      expect(populatedHomePrimaryActions).toEqual(["new-req-btn"]);
      await clickReady(page, '[data-testid="back-home-btn"]');

      const expectedByScope: Array<[string, string[]]> = [
        ["active", [requirements.active, requirements.decision, requirements.coding, requirements.done]],
        ["decisions", [requirements.decision]],
        ["done", [requirements.complete]],
        ["all", [requirements.active, requirements.decision, requirements.coding, requirements.done, requirements.complete, requirements.cancelled]],
      ];
      for (const [scope, expected] of expectedByScope) {
        await clickReady(page, `[data-action="set-scope"][data-value="${scope}"]`);
        const ids = await readRowIds(page);
        expect(ids.sort()).toEqual(expected.map((id) => `req-row-${id}`).sort());
      }

      await clickReady(page, '[data-action="set-scope"][data-value="all"]');
      await clickReady(page, '[data-testid="search-input"]');
      await page.type('[data-testid="search-input"]', requirements.coding);
      await page.waitForFunction(() => document.querySelectorAll(".req-row").length === 1, { timeout: 5_000 });
      expect(await readRowIds(page)).toEqual([`req-row-${requirements.coding}`]);
      await page.evaluate(() => (document.querySelector('[data-testid="search-input"]') as HTMLInputElement).select());
      await page.keyboard.press("Backspace");
      await page.waitForFunction(() => document.querySelectorAll(".req-row").length === 6, { timeout: 5_000 });

      await page.evaluate((id: string) => {
        (document.querySelector(`[data-testid="req-row-${id}"]`) as HTMLElement).focus();
      }, requirements.coding);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (id: unknown) => document.querySelector(`[data-testid="req-row-${String(id)}"]`)?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
        requirements.coding,
      );
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 5_000 });
      await page.evaluate(() => (document.querySelector('[data-testid="back-home-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="workspace-detail"]') && document.querySelectorAll('.req-row[aria-current="true"]').length === 0,
        { timeout: 5_000 },
      );
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 5_000 });
      await page.evaluate((id: string) => {
        (document.querySelector(`[data-testid="req-row-${id}"]`) as HTMLElement).focus();
      }, requirements.active);
      await page.keyboard.press(" ");
      await page.waitForFunction(
        (id: unknown) => document.querySelector(`[data-testid="req-row-${String(id)}"]`)?.getAttribute("aria-current") === "true",
        { timeout: 5_000 },
        requirements.active,
      );

      await clickReady(page, '[data-testid="toggle-sidebar-btn"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="toggle-sidebar-btn"]')?.getAttribute("aria-expanded") === "false", { timeout: 5_000 });
      await page.evaluate(() => (document.querySelector('[data-testid="back-home-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-testid="toggle-sidebar-btn"]')?.getAttribute("aria-expanded") === "true", { timeout: 5_000 });
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("工作区各阶段的主次样式、低频与破坏性菜单、Topbar 键盘及 1k/2k 截图", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-issue17-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const root = initGitRepoIn(tempDirs);
    await initProject(root, { name: "操作层级回归", privacyMode: "local" });
    const requirements = await seedHierarchyRequirements(root);
    const githubIssueSyncCommands: string[][] = [];
    const executor = new HubExecutor({
      initialHarnesses: [installedCodexHarness()],
      commandBuilder: () => ({
        command: "bash",
        args: ["-c", "printf '%s\\n' '```json' '{\"verdict\":\"pass\",\"summary\":\"Issue #17 browser fixture\"}' '```'"],
        displayCommand: "issue-17-run",
      }),
    });
    const server = await startWorkbenchServer({
      root,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
      githubDeps: {
        whichGh: () => "/test/gh",
        runGh: async (_ghBin, args) => {
          githubIssueSyncCommands.push(args);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    servers.push(server);
    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error: Error) => pageErrors.push(error.message));
    try {
      await page.setViewport({ width: 1000, height: 960 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="req-row-${requirements.coding}"]`, { timeout: 8_000 });
      await clickReady(page, `[data-testid="req-row-${requirements.coding}"]`);
      await page.waitForSelector('[data-testid="action-dispatch_implement"]', { timeout: 8_000 });
      const codingActions = await page.evaluate(() => {
        const report = (testId: string) => {
          const button = document.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
          const rect = button?.getBoundingClientRect();
          return {
            className: button?.className ?? "",
            visible: Boolean(button && rect && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden"),
            enabled: Boolean(button && !button.disabled),
            label: button?.innerText.trim() ?? "",
            width: rect?.width ?? 0,
            height: rect?.height ?? 0,
          };
        };
        return {
          primary: report("action-dispatch_implement"),
          paired: report("action-run_all_verifications"),
        };
      });
      expect(codingActions.primary.className).toContain("bg-primary");
      expect(codingActions.primary.visible).toBe(true);
      expect(codingActions.primary.enabled).toBe(true);
      expect(codingActions.primary.label).toBeTruthy();
      expect(codingActions.primary.width).toBeGreaterThan(0);
      expect(codingActions.primary.height).toBeGreaterThan(0);
      expect(codingActions.paired.className).toContain("bg-popover");
      expect(codingActions.paired.visible).toBe(true);
      expect(codingActions.paired.enabled).toBe(true);
      expect(codingActions.paired.label).toBeTruthy();
      expect(codingActions.paired.width).toBeGreaterThan(0);
      expect(codingActions.paired.height).toBeGreaterThan(0);
      await captureIssue17Screenshots(page);
      await page.setViewport({ width: 1000, height: 960 });

      await clickReady(page, '[data-testid="action-dispatch_implement"]');
      await page.waitForSelector('[data-testid="workspace-run-result"]', { timeout: 15_000 });
      expect(await page.evaluate((id: string) => ({
        selected: document.querySelector(`[data-testid="req-row-${id}"]`)?.getAttribute("aria-current"),
        stage: document.querySelector('[data-testid="ws-stage-badge"]')?.textContent ?? "",
        feedback: document.querySelector('[data-testid="workspace-run-result"]')?.textContent?.trim() ?? "",
      }), requirements.coding)).toMatchObject({ selected: "true" });
      expect(await page.evaluate(() => document.querySelector('[data-testid="workspace-run-result"]')?.textContent?.trim())).toBeTruthy();

      await page.click(".drawer-backdrop");
      await page.waitForFunction(() => document.querySelector(".drawer-backdrop")?.classList.contains("open") === false, { timeout: 5_000 });
      await clickReady(page, '[data-testid="back-home-btn"]');
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 5_000 });
      await clickReady(page, '[data-action="set-scope"][data-value="all"]');
      await clickReady(page, `[data-testid="req-row-${requirements.decision}"]`);
      await page.waitForSelector('[data-testid="action-banner"]', { timeout: 5_000 });
      const planningHierarchy = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="action-banner"] [data-testid^="action-"]'));
        const visible = buttons.filter((button) => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden";
        });
        return {
          primaryCount: visible.filter((button) => button.className.includes("bg-primary")).length,
          secondaryCount: visible.filter((button) => button.className.includes("bg-popover")).length,
          enabledPrimaryCount: visible.filter((button) => button.className.includes("bg-primary") && !(button as HTMLButtonElement).disabled).length,
          enabledSecondaryCount: visible.filter((button) => button.className.includes("bg-popover") && !(button as HTMLButtonElement).disabled).length,
          labeledCount: visible.filter((button) => Boolean(button.textContent?.trim())).length,
          visibleCount: visible.length,
        };
      });
      expect(planningHierarchy.primaryCount).toBe(1);
      expect(planningHierarchy.secondaryCount).toBeGreaterThanOrEqual(1);
      expect(planningHierarchy.enabledPrimaryCount).toBe(1);
      expect(planningHierarchy.enabledSecondaryCount).toBeGreaterThanOrEqual(1);
      expect(planningHierarchy.labeledCount).toBe(planningHierarchy.visibleCount);

      await clickReady(page, '[data-testid="back-home-btn"]');
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 5_000 });
      await clickReady(page, '[data-action="set-scope"][data-value="all"]');
      await clickReady(page, `[data-testid="req-row-${requirements.done}"]`);
      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 8_000 });
      const donePrimaryActions = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="action-banner"] button'))
          .filter((button) => {
            const rect = button.getBoundingClientRect();
            return button.classList.contains("bg-primary") && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden";
          })
          .map((button) => button.dataset.testid ?? ""),
      );
      expect(donePrimaryActions).toHaveLength(1);
      const deliveryHierarchy = await page.evaluate(() => {
        const report = (testId: string) => {
          const button = document.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
          const rect = button?.getBoundingClientRect();
          return {
            present: Boolean(button),
            className: button?.className ?? "",
            visible: Boolean(button && rect && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden"),
            enabled: Boolean(button && !button.disabled),
            label: button?.innerText.trim() ?? "",
            width: rect?.width ?? 0,
            height: rect?.height ?? 0,
          };
        };
        return {
          deliver: report("open-deliver-btn"),
          sync: report("sync-wrapup-btn"),
          reopen: report("action-reopen"),
        };
      });
      expect(deliveryHierarchy.deliver.className).toContain("bg-primary");
      expect(deliveryHierarchy.deliver.visible).toBe(true);
      expect(deliveryHierarchy.deliver.enabled).toBe(true);
      expect(deliveryHierarchy.deliver.label).toBeTruthy();
      expect(deliveryHierarchy.deliver.width).toBeGreaterThan(0);
      expect(deliveryHierarchy.deliver.height).toBeGreaterThan(0);
      if (deliveryHierarchy.sync.present) {
        expect(deliveryHierarchy.sync.className).toContain("bg-popover");
        expect(deliveryHierarchy.sync.visible).toBe(true);
        expect(deliveryHierarchy.sync.enabled).toBe(true);
        expect(deliveryHierarchy.sync.label).toBeTruthy();
      }
      expect(deliveryHierarchy.reopen.className).toContain("bg-popover");
      expect(deliveryHierarchy.reopen.visible).toBe(true);
      expect(deliveryHierarchy.reopen.enabled).toBe(true);
      expect(deliveryHierarchy.reopen.label).toBeTruthy();
      await clickReady(page, '[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-modal"]', { timeout: 5_000 });
      await clickReady(page, '[data-testid="submit-deliver-btn"]');
      await page.waitForSelector('[data-testid="delivery-summary-line"]', { timeout: 10_000 });
      expect(await page.evaluate((id: string) => ({
        selected: document.querySelector(`[data-testid="req-row-${id}"]`)?.getAttribute("aria-current"),
        summary: document.querySelector('[data-testid="delivery-summary-line"]')?.textContent?.trim() ?? "",
      }), requirements.done)).toMatchObject({ selected: "true" });
      expect(await page.evaluate(() => document.querySelector('[data-testid="delivery-summary-line"]')?.textContent)).toContain("已交付提交");

      await clickReady(page, '[data-testid="back-home-btn"]');
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 5_000 });
      await clickReady(page, '[data-action="set-scope"][data-value="all"]');
      await clickReady(page, `[data-testid="req-row-${requirements.decision}"]`);
      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 5_000 });
      await page.evaluate(() => (document.querySelector('[data-testid="more-menu-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5_000 });
      const menuHierarchy = await page.evaluate(() => {
        const cancel = document.querySelector('[data-testid="menu-cancel-btn"]') as HTMLButtonElement | null;
        const item = cancel?.closest('[data-slot="menu-item"]');
        const external = document.querySelector('[data-testid="ws-github-issue-link"]') as HTMLAnchorElement | null;
        const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="more-menu"] [role="menuitem"]'))
          .map((menuItem) => menuItem.textContent?.trim() ?? "");
        const cancelRect = cancel?.getBoundingClientRect();
        return {
          editInMenu: Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="menu-edit-req-btn"]')),
          sandboxInMenu: Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="menu-enable-sandbox-btn"]')),
          issueSyncInMenu: Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="menu-sync-issue-btn"]')),
          handoffInMenu: menuItems.some((label) => label.includes("handoff.md")),
          debugInMenu: menuItems.some((label) => /debug|调试/i.test(label)),
          issueOpenUrl: external?.getAttribute("href") ?? "",
          cancelVariant: item?.getAttribute("data-variant") ?? "",
          cancelVisible: Boolean(cancel && cancelRect && cancelRect.width > 0 && cancelRect.height > 0 && getComputedStyle(cancel).visibility !== "hidden"),
          cancelEnabled: Boolean(cancel && !cancel.disabled),
          cancelLabel: cancel?.innerText.trim() ?? "",
          cancelAfterSeparator: item?.previousElementSibling?.getAttribute("data-slot") === "menu-separator",
          cancelOutsideMenu: Boolean(document.querySelector('[data-testid="workspace-detail"] > [data-testid="menu-cancel-btn"]')),
        };
      });
      expect(menuHierarchy.editInMenu).toBe(true);
      expect(menuHierarchy.sandboxInMenu).toBe(true);
      expect(menuHierarchy.issueSyncInMenu).toBe(true);
      expect(menuHierarchy.handoffInMenu).toBe(true);
      expect(menuHierarchy.debugInMenu).toBe(true);
      expect(menuHierarchy.issueOpenUrl).toBe("https://github.com/acme/workbench/issues/17");
      expect(menuHierarchy.cancelVariant).toBe("destructive");
      expect(menuHierarchy.cancelVisible).toBe(true);
      expect(menuHierarchy.cancelEnabled).toBe(true);
      expect(menuHierarchy.cancelLabel).toBeTruthy();
      expect(menuHierarchy.cancelAfterSeparator).toBe(true);
      expect(menuHierarchy.cancelOutsideMenu).toBe(false);
      await page.setViewport({ width: 390, height: 844 });
      const narrowMenuState = await page.evaluate(() => {
        const withinViewport = (element: Element | null) => {
          if (!(element instanceof HTMLElement)) return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== "hidden" && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight;
        };
        const banner = document.querySelector('[data-testid="action-banner"]');
        const menuButton = document.querySelector('[data-testid="more-menu-btn"]');
        const menu = document.querySelector('[data-testid="more-menu"]');
        const sync = document.querySelector('[data-testid="menu-sync-issue-btn"]') as HTMLButtonElement | null;
        const primaryActions = Array.from(banner?.querySelectorAll<HTMLButtonElement>("button") ?? [])
          .filter((button) => button.classList.contains("bg-primary") && withinViewport(button));
        return {
          primaryCount: primaryActions.length,
          primaryInBounds: primaryActions.every(withinViewport),
          menuButtonInBounds: withinViewport(menuButton),
          menuButtonEnabled: Boolean(menuButton && !(menuButton as HTMLButtonElement).disabled),
          menuInBounds: withinViewport(menu),
          syncInBounds: withinViewport(sync),
          syncEnabled: Boolean(sync && !sync.disabled),
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      expect(narrowMenuState.primaryCount).toBe(1);
      expect(narrowMenuState.primaryInBounds).toBe(true);
      expect(narrowMenuState.menuButtonInBounds).toBe(true);
      expect(narrowMenuState.menuButtonEnabled).toBe(true);
      expect(narrowMenuState.menuInBounds).toBe(true);
      expect(narrowMenuState.syncInBounds).toBe(true);
      expect(narrowMenuState.syncEnabled).toBe(true);
      expect(narrowMenuState.pageWidth).toBeLessThanOrEqual(390);
      expect(await focusMenuItem(page, "menu-sync-issue-btn")).toBe(true);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => Array.from(document.querySelectorAll('[data-slot="toast-title"]')).some((toast) => toast.textContent?.includes("已同步状态至 Issue #17")),
        { timeout: 10_000 },
      );
      expect(githubIssueSyncCommands.some((args) => args.includes("comment") && args.includes("17") && args.includes("--repo") && args.includes("acme/workbench"))).toBe(true);

      await page.setViewport({ width: 1000, height: 960 });
      await clickReady(page, '[data-testid="back-home-btn"]');
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 5_000 });
      await clickReady(page, '[data-action="set-scope"][data-value="all"]');
      await clickReady(page, `[data-testid="req-row-${requirements.active}"] .req-title`);
      await page.waitForSelector('[data-testid="sandbox-status-btn"]', { timeout: 5_000 });
      fs.writeFileSync(path.join(requirements.activeSandboxPath, "issue-17-cancel-retained.ts"), "export const retainedForReview = true;\n");
      await clickReady(page, '[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5_000 });
      await clickReady(page, '[data-testid="menu-cancel-btn"]');
      await page.waitForSelector('[data-testid="lifecycle-confirm-btn"]', { timeout: 5_000 });
      const cancelDialogText = await page.evaluate(() => {
        const confirm = document.querySelector('[data-testid="lifecycle-confirm-btn"]');
        return confirm?.closest('[role="dialog"]')?.textContent ?? "";
      });
      expect(cancelDialogText).toContain("取消");
      await clickReady(page, "#lifecycle-reason");
      await page.type("#lifecycle-reason", "验证 Issue #17 破坏性操作确认");
      await clickReady(page, '[data-testid="lifecycle-confirm-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="ws-stage-badge"]')?.textContent?.includes("已取消") === true,
        { timeout: 8_000 },
      );
      await clickReady(page, '[data-testid="sandbox-status-btn"]');
      await page.waitForSelector('[data-testid="cancelled-sandbox-callout"]', { timeout: 5_000 });
      const cancelledState = await page.evaluate(() => {
        const reopen = document.querySelector('[data-testid="action-reopen"]') as HTMLButtonElement | null;
        const discard = document.querySelector('[data-testid="discard-sandbox-btn"]') as HTMLButtonElement | null;
        const reopenRect = reopen?.getBoundingClientRect();
        const discardRect = discard?.getBoundingClientRect();
        return {
          stage: document.querySelector('[data-testid="ws-stage-badge"]')?.textContent?.trim() ?? "",
          primaryCount: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="action-banner"] button'))
            .filter((button) => {
              const rect = button.getBoundingClientRect();
              return button.classList.contains("bg-primary") && rect.width > 0 && rect.height > 0 && getComputedStyle(button).visibility !== "hidden";
            }).length,
          reopenVisible: Boolean(reopen && reopenRect && reopenRect.width > 0 && reopenRect.height > 0 && getComputedStyle(reopen).visibility !== "hidden"),
          reopenEnabled: Boolean(reopen && !reopen.disabled),
          reopenPrimary: Boolean(reopen?.className.includes("bg-primary")),
          reopenLabel: reopen?.innerText.trim() ?? "",
          discardVisible: Boolean(discard && discardRect && discardRect.width > 0 && discardRect.height > 0 && getComputedStyle(discard).visibility !== "hidden"),
          discardEnabled: Boolean(discard && !discard.disabled),
          discardSecondary: Boolean(discard?.className.includes("bg-popover")),
          discardLabel: discard?.innerText.trim() ?? "",
          retainedCallout: document.querySelector('[data-testid="cancelled-sandbox-callout"]')?.textContent?.trim() ?? "",
        };
      });
      expect(cancelledState.stage).toContain("已取消");
      expect(cancelledState.primaryCount).toBe(1);
      expect(cancelledState.reopenVisible).toBe(true);
      expect(cancelledState.reopenEnabled).toBe(true);
      expect(cancelledState.reopenPrimary).toBe(true);
      expect(cancelledState.reopenLabel).toBeTruthy();
      expect(cancelledState.discardVisible).toBe(true);
      expect(cancelledState.discardEnabled).toBe(true);
      expect(cancelledState.discardSecondary).toBe(true);
      expect(cancelledState.discardLabel).toBeTruthy();
      expect(cancelledState.retainedCallout).toBeTruthy();
      await clickReady(page, '[data-testid="sandbox-status-btn"]');
      await clickReady(page, '[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5_000 });
      const cancelledMenu = await page.evaluate(() => ({
        cancelAvailable: Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="menu-cancel-btn"]')),
        reopenAvailableInMenu: Boolean(document.querySelector('[data-testid="more-menu"] [data-testid="menu-reopen-btn"]')),
        reopenAvailableInDetail: Boolean(document.querySelector('[data-testid="action-reopen"]')),
      }));
      expect(cancelledMenu.cancelAvailable).toBe(false);
      expect(cancelledMenu.reopenAvailableInMenu || cancelledMenu.reopenAvailableInDetail).toBe(true);
      await page.keyboard.press("Escape");
      await clickReady(page, '[data-testid="action-reopen"]');
      await page.waitForSelector('[data-testid="lifecycle-confirm-btn"]', { timeout: 5_000 });
      await clickReady(page, "#lifecycle-reason");
      await page.type("#lifecycle-reason", "验证需求重新打开路径");
      await clickReady(page, '[data-testid="lifecycle-confirm-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="ws-stage-badge"]')?.textContent?.includes("规划") === true,
        { timeout: 8_000 },
      );

      await page.setViewport({ width: 390, height: 844 });
      const narrowTopbar = await page.evaluate(() => {
        const workspace = document.querySelector('[data-testid="topbar-workspace-btn"]') as HTMLButtonElement | null;
        const label = workspace?.querySelector(".header-btn-label");
        return {
          workspaceLabel: workspace?.getAttribute("aria-label") ?? "",
          workspaceTitle: workspace?.title ?? "",
          visibleTextDisplay: label ? getComputedStyle(label).display : "",
          insightsLabel: document.querySelector('[data-testid="topbar-insights-btn"]')?.getAttribute("aria-label") ?? "",
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      expect(narrowTopbar.workspaceLabel).toBeTruthy();
      expect(narrowTopbar.workspaceTitle).toBe(narrowTopbar.workspaceLabel);
      expect(narrowTopbar.visibleTextDisplay).toBe("none");
      expect(narrowTopbar.insightsLabel).toBeTruthy();
      expect(narrowTopbar.pageWidth).toBeLessThanOrEqual(390);

      await page.evaluate(() => (document.querySelector('[data-testid="topbar-insights-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="topbar-insights-btn"]')?.getAttribute("aria-pressed") === "true",
        { timeout: 5_000 },
      );
      await page.evaluate(() => (document.querySelector('[data-testid="topbar-workspace-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="topbar-workspace-btn"]')?.getAttribute("aria-pressed") === "true",
        { timeout: 5_000 },
      );

      await page.evaluate(() => (document.querySelector('[data-testid="toggle-drawer-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded") === "true",
        { timeout: 5_000 },
      );
      await page.evaluate(() => (document.querySelector('[data-testid="toggle-drawer-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded") === "false",
        { timeout: 5_000 },
      );

      await page.evaluate(() => (document.querySelector('[data-testid="more-menu-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => {
          const menu = document.querySelector('[data-testid="more-menu"]');
          return Boolean(menu && document.activeElement && menu.contains(document.activeElement));
        },
        { timeout: 5_000 },
      );
      expect(await focusMenuItem(page, "menu-edit-req-btn")).toBe(true);
      await page.keyboard.press("Escape");
      await page.evaluate(() => (document.querySelector('[data-testid="back-home-btn"]') as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-testid="toggle-sidebar-btn"]')?.getAttribute("aria-expanded") === "true", { timeout: 5_000 });
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
