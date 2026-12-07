import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveDesign,
  createRequirement,
  getRequirement,
  initProject,
  recordReviewReport,
  updateDesign,
  updateSpec,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { mutateRequirement } from "../../src/core/store.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";

const browserEnv = resolveTestBrowser();
const describeBrowser = browserEnv ? describe : describe.skip;

interface BrowserPage {
  setViewport(vp: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForFunction(fn: string | ((...args: unknown[]) => boolean), opts?: { timeout?: number }, ...args: unknown[]): Promise<unknown>;
  click(sel: string): Promise<void>;
  type(sel: string, text: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  evaluate<T>(fn: (...args: any[]) => T, ...args: any[]): Promise<T>;
  on(event: string, cb: (...args: any[]) => void): void;
  close(): Promise<void>;
}

interface BrowserInstance {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
}

let browser: BrowserInstance | null = null;
const cleanups: Array<() => Promise<void> | void> = [];
const servers: WorkbenchServerHandle[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-refactor-ui-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Refactor UI Test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function clickReady(page: BrowserPage, selector: string): Promise<void> {
  await page.waitForSelector(selector, { timeout: 5000 });
  await page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) throw new Error(`Missing element: ${sel}`);
    el.click();
  }, selector);
}

describeBrowser("CenterStage & RightInspector architecture refactor (real Chromium)", () => {
  let prevHubDir: string | undefined;
  let tempHubDir: string;

  beforeAll(async () => {
    prevHubDir = process.env.WORKBENCH_HUB_DIR;
    tempHubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-refactor-hub-"));
    process.env.WORKBENCH_HUB_DIR = tempHubDir;
    const mod = (await import(browserEnv!.puppeteerPath)) as {
      default: { launch(opts: Record<string, unknown>): Promise<BrowserInstance> };
    };
    browser = await mod.default.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
  }, 30_000);

  afterEach(async () => {
    while (servers.length > 0) servers.pop()!.stop();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  afterAll(async () => {
    if (browser) await browser.close();
    fs.rmSync(tempHubDir, { recursive: true, force: true });
    if (prevHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
    else process.env.WORKBENCH_HUB_DIR = prevHubDir;
  });

  test("统一主程模型、独立异构审查切换、极简顶部菜单、常驻五 Tab 检查器与零弹窗内联修改", async () => {
    const repo = createTempRepo();
    await initProject(repo, {
      name: "RefactorDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "codex", model: "gpt-lead-default" }, fallbacks: [] },
        sotaLead: { primary: { harness: "codex", model: "gpt-lead-sota" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "codex-reviewer-default" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });

    const created = await createRequirement(repo, { goal: "重构交互架构并统一模型路由" });
    const reqId = created.state.id;
    await updateSpec(repo, reqId, {
      title: "重构交互架构",
      specMarkdown: "## 目标\n验证统一模型与常驻检查器",
      criteria: [{ id: "AC-1", description: "基础验证", required: true, command: "true" }],
    });
    await updateDesign(repo, reqId, { designMarkdown: "## 方案\n统一主程与独立审查" });
    await approveDesign(repo, reqId, {});
    const afterApprove = getRequirement(repo, reqId);
    const snap = await observeGitSnapshot(repo);
    await recordReviewReport(repo, reqId, {
      reviewerHarness: "codex",
      reviewerModel: "codex-reviewer-default",
      verdict: "concern",
      summary: "需要补充边界处理",
      findings: [
        {
          id: "F-1",
          severity: "medium",
          title: "空输入边界校验缺失",
          detail: "请检查空字符串输入",
        },
      ],
      markdown: "### 审查结论\n需要补充边界处理",
      reviewedSpecHash: afterApprove.state.specHash,
      reviewedCodeSnapshotHash: snap!.fingerprint,
    });
    // 附带一个 GitHub Issue 元信息，验证展示在右侧检查器 Meta Strip 中而非隐藏在 More 菜单中
    await mutateRequirement(repo, reqId, undefined, (bundle) => ({
      state: {
        ...bundle.state,
        github: {
          provider: "github",
          repo: "example/repo",
          issue: {
            number: 42,
            url: "https://github.com/example/repo/issues/42",
            title: "UI architecture refactor",
            state: "open",
            lastSyncedAt: Date.now(),
          },
        },
      },
    }));

    const dispatched: Array<{ action: string; harness: string; model: string }> = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          installed: true,
          executable: "codex",
          subscription: "ChatGPT",
          defaultModel: "gpt-lead-default",
          detectedAt: Date.now(),
          models: [
            { id: "gpt-lead-default", label: "GPT Lead Default", tier: "balanced", source: "detected" },
            { id: "gpt-lead-sota", label: "GPT Lead SOTA", tier: "sota", source: "detected" },
            { id: "codex-reviewer-default", label: "Codex Reviewer", tier: "review", source: "detected" },
            { id: "codex-reviewer-alt", label: "Codex Reviewer Alt", tier: "review", source: "detected" },
          ],
        },
        {
          id: "qodercn",
          label: "Qoder",
          installed: true,
          executable: "qodercn",
          subscription: "Qoder",
          defaultModel: "DeepSeek-Flash",
          detectedAt: Date.now(),
          models: [
            { id: "DeepSeek-Flash", label: "DeepSeek Flash", tier: "fast", source: "detected" },
          ],
        },
      ],
      commandBuilder: (target, ctx) => {
        dispatched.push({ action: ctx.action, harness: target.harness, model: target.model });
        return {
          command: process.execPath,
          args: ["-e", 'console.log("ok");'],
          displayCommand: `mock ${ctx.action} ${target.harness}/${target.model}`,
        };
      },
    });

    const server = await startWorkbenchServer({
      root: repo,
      port: 0,
      hostname: "127.0.0.1",
      executor,
    });
    servers.push(server);

    const page = await browser!.newPage();
    cleanups.push(() => page.close());
    await page.setViewport({ width: 1440, height: 900 });
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err?.message ?? String(err)));

    await page.goto(server.url, { waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="center-stage-header"]', { timeout: 10_000 });

    // 1. 验证右侧检查器默认展示全部 5 个常驻 Tab（无幽灵 Tab）+ Meta Strip 展示 Issue 链接
    const inspectorSnapshot = await page.evaluate(() => ({
      tabs: ["tab-spec", "tab-diff", "tab-changes", "tab-audit", "tab-timeline"].map((id) =>
        Boolean(document.querySelector(`[data-testid="${id}"]`)),
      ),
      hasIssueInMetaStrip: Boolean(document.querySelector('[data-testid="inspector-meta-strip"] [data-testid="ws-github-issue-link"]')),
      hasAcceptanceInSpec: Boolean(document.querySelector('[data-testid="acceptance-summary-panel"]')),
    }));
    expect(inspectorSnapshot.tabs).toEqual([true, true, true, true, true]);
    expect(inspectorSnapshot.hasIssueInMetaStrip).toBe(true);
    expect(inspectorSnapshot.hasAcceptanceInSpec).toBe(false);

    // 2. 验证顶部 `...` 菜单已彻底瘦身：不再包含编辑文档、档位、外链、Handoff、启用沙箱
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5000 });
    const moreMenuAudit = await page.evaluate(() => {
      const menu = document.querySelector('[data-testid="more-menu"]');
      return {
        hasEditReq: Boolean(menu?.querySelector('[data-testid="menu-edit-req-btn"]')),
        hasEditDesign: Boolean(menu?.querySelector('[data-testid="menu-edit-design-btn"]')),
        hasTier: Boolean(menu?.querySelector('[data-testid="ws-tier-badge"]')),
        hasIssueLink: Boolean(menu?.querySelector('[data-testid="ws-github-issue-link"]')),
        hasEnableSandbox: Boolean(menu?.querySelector('[data-testid="menu-enable-sandbox-btn"]')),
        hasRevisePlan: Boolean(menu?.querySelector('[data-testid="menu-revise-plan-btn"]')),
        hasCancel: Boolean(menu?.querySelector('[data-testid="menu-cancel-btn"]')),
      };
    });
    expect(moreMenuAudit).toEqual({
      hasEditReq: false,
      hasEditDesign: false,
      hasTier: false,
      hasIssueLink: false,
      hasEnableSandbox: false,
      hasRevisePlan: true,
      hasCancel: true,
    });
    await page.keyboard.press("Escape");

    // 3. 验证顶部统一 Git/Sandbox 胶囊（未启用沙箱时可直接展开看到启用入口）
    await clickReady(page, '[data-testid="sandbox-status-btn"]');
    await page.waitForSelector('[data-testid="menu-enable-sandbox-btn"]', { timeout: 5000 });
    await page.keyboard.press("Escape");

    // 4. 验证用户主动收起右侧检查器后，启动任务不会强制弹开右栏
    await clickReady(page, '[data-testid="toggle-drawer-btn"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded") === "false",
      { timeout: 5000 },
    );

    // 5. 在 Composer 切换主程模型为 qodercn/DeepSeek-Flash，并确认它同步展示；同时确认审查按钮显式展示独立 Reviewer 模型
    await clickReady(page, '[data-testid="banner-runner-select-trigger"]');
    await page.waitForSelector('[data-testid="banner-runner-select-option-qodercn::DeepSeek-Flash"]', { timeout: 5000 });
    await clickReady(page, '[data-testid="banner-runner-select-option-qodercn::DeepSeek-Flash"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="banner-runner-select-trigger"]')?.textContent ?? "").includes("DeepSeek-Flash"),
      { timeout: 5000 },
    );

    const reviewBtnModel = await page.evaluate(
      () => document.querySelector('[data-testid="run-review-btn-model"]')?.textContent?.trim() ?? "",
    );
    expect(reviewBtnModel).toBe("codex-reviewer-default");

    // 6. 点击审查按钮右侧下拉切换 Reviewer 模型为 codex-reviewer-alt，确认主程模型不受污染且审查运行新模型
    await clickReady(page, '[data-testid="run-review-btn-picker-trigger"]');
    await page.waitForSelector('[data-testid="run-review-btn-picker-option-codex::codex-reviewer-alt"]', { timeout: 5000 });
    await clickReady(page, '[data-testid="run-review-btn-picker-option-codex::codex-reviewer-alt"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="run-review-btn-model"]')?.textContent ?? "").includes("codex-reviewer-alt"),
      { timeout: 5000 },
    );
    // Composer 主程模型仍保持 DeepSeek-Flash
    expect(
      await page.evaluate(() => document.querySelector('[data-testid="banner-runner-select-trigger"]')?.textContent ?? ""),
    ).toContain("DeepSeek-Flash");

    await clickReady(page, '[data-testid="run-review-btn"]');
    const reviewDeadline = Date.now() + 8000;
    while (Date.now() < reviewDeadline && dispatched.length < 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    await page.waitForFunction(() => !document.querySelector('[data-testid="live-agent-banner"]'), { timeout: 8000 });
    expect(dispatched[0]).toEqual({ action: "review", harness: "codex", model: "codex-reviewer-alt" });

    // 启动运行后右栏依然保持用户主动收起的状态，不强行弹开
    expect(
      await page.evaluate(() => document.querySelector('[data-testid="toggle-drawer-btn"]')?.getAttribute("aria-expanded")),
    ).toBe("false");

    // 7. 测试零弹窗内联「退回修改方案 / 要求修改」：点 menu-revise-plan-btn 进入 Composer 内联意图态（无弹窗）
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-revise-plan-btn"]');
    await page.waitForSelector('[data-testid="composer-intent-bar"]', { timeout: 5000 });
    expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="revise-plan-modal"]')))).toBe(false);

    // 输入退回原因并提交 -> 必须使用 Composer 选中的 qodercn/DeepSeek-Flash 运行 design！
    await page.type("#discuss-input", "需要补充并发锁设计");
    await clickReady(page, '[data-testid="composer-intent-submit-btn"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="composer-intent-bar"]'), { timeout: 8000 });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && dispatched.length < 2) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(dispatched[1]).toEqual({ action: "design", harness: "qodercn", model: "DeepSeek-Flash" });

    // 8. 在 Composer 模型选择器顶部一键切换 SOTA 档位，验证右侧检查器 Meta Strip 展示 SOTA 徽标
    await clickReady(page, '[data-testid="toggle-drawer-btn"]');
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="live-agent-banner"]'),
      { timeout: 8000 },
    );
    await clickReady(page, '[data-testid="banner-runner-select-trigger"]');
    await page.waitForSelector('[data-testid="banner-runner-select-shortcut-tier-sota"]', { timeout: 5000 });
    await clickReady(page, '[data-testid="banner-runner-select-shortcut-tier-sota"]');
    await page.waitForSelector('[data-testid="inspector-meta-strip"] [data-testid="ws-tier-badge"]', { timeout: 5000 });

    // 9. 验证本次 UI 布局与组件清理：无侧栏「待我处理」、coss Collapsible（含 spec.md 可折叠）、纯图标操作按钮
    const uiCleanupAudit = await page.evaluate(() => {
      const iconBtns = [
        '[data-action="start-edit-spec"]',
        '[data-testid="start-edit-design-btn"]',
        '[data-testid="spawn-children-btn"]',
        '[data-testid="run-criterion-btn-AC-1"]',
        '[data-testid="review-compare-diff-btn"]',
        '.md-annot-btn',
      ].map((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        return {
          sel,
          exists: Boolean(el),
          text: el?.textContent?.trim() ?? null,
          hasAriaLabel: Boolean(el?.getAttribute("aria-label")?.trim()),
          hasSvg: Boolean(el?.querySelector("svg.ui-icon")),
        };
      });
      return {
        hasSidebarInbox: Boolean(document.querySelector('[data-testid="sidebar-inbox"]')),
        hasNativeDetails: Boolean(document.querySelector('[data-testid="right-drawer"] details')),
        hasLegacyCollapsedBoxes: Boolean(
          document.querySelector(".goal-collapsed-box, .design-collapsed-box"),
        ),
        collapsibleCount: document.querySelectorAll('[data-testid="right-drawer"] [data-slot="collapsible"]').length,
        hasSpecToggle: Boolean(document.querySelector('[data-testid="toggle-spec-body-btn"]')),
        iconBtns,
      };
    });
    expect(uiCleanupAudit.hasSidebarInbox).toBe(false);
    expect(uiCleanupAudit.hasNativeDetails).toBe(false);
    expect(uiCleanupAudit.hasLegacyCollapsedBoxes).toBe(false);
    expect(uiCleanupAudit.collapsibleCount).toBeGreaterThanOrEqual(4);
    expect(uiCleanupAudit.hasSpecToggle).toBe(true);
    for (const btn of uiCleanupAudit.iconBtns) {
      expect(btn, `${btn.sel} should be a pure icon button`).toEqual({
        sel: btn.sel,
        exists: true,
        text: "",
        hasAriaLabel: true,
        hasSvg: true,
      });
    }

    // 10. 验证 spec.md 可通过 coss Collapsible 折叠与展开
    await clickReady(page, '[data-testid="toggle-spec-body-btn"]');
    await page.waitForSelector('[data-testid="spec-body-collapsed"]', { timeout: 5000 });
    await page.waitForFunction(
      () => !document.querySelector('[data-annotatable-doc="spec.md"]'),
      { timeout: 5000 },
    );
    await clickReady(page, '[data-testid="toggle-spec-body-btn"]');
    await page.waitForSelector('[data-annotatable-doc="spec.md"]', { timeout: 5000 });

    // 11. 发送一条会话消息并验证流式态无重复 loading，回复底部操作按钮为纯 icon
    await page.type("#discuss-input", "请确认当前方案边界");
    await clickReady(page, '[data-testid="run-ask-btn"]');
    await page.waitForSelector('[data-testid="discuss-agent-msg"]', { timeout: 8000 });
    const msgActions = await page.evaluate(() =>
      ["copy-discussion-btn", "discussion-to-annotation-btn", "adopt-discussion-btn"].map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
        return {
          id,
          exists: Boolean(el),
          text: el?.textContent?.trim() ?? null,
          hasAriaLabel: Boolean(el?.getAttribute("aria-label")?.trim()),
          hasSvg: Boolean(el?.querySelector("svg.ui-icon")),
        };
      }),
    );
    for (const action of msgActions) {
      expect(action, `${action.id} should be icon-only`).toEqual({
        id: action.id,
        exists: true,
        text: "",
        hasAriaLabel: true,
        hasSvg: true,
      });
    }

    expect(pageErrors).toEqual([]);
  }, 45_000);
});
