import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveDesign,
  authorizeFastTrack,
  createRequirement,
  getRequirement,
  initProject,
  propose,
  recordDesignReviewReport,
  recordReviewReport,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runVerification } from "../../src/core/runner.ts";
import { createOrReuseWorktree } from "../../src/core/worktree.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";

const browserEnv = resolveTestBrowser();
const HAS_BROWSER = browserEnv !== null;

interface BrowserPage {
  on(event: string, listener: (...args: any[]) => void): void;
  setViewport(vp: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForFunction(fn: string | ((...args: unknown[]) => boolean), opts?: { timeout?: number }, ...args: unknown[]): Promise<unknown>;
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

function makeGitRepo(prefix = "wb-fp3-web-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", ".gitignore", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fp3-web-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

function makeMockExecutor(): HubExecutor {
  return new HubExecutor({
    initialHarnesses: [
      {
        id: "codex",
        label: "Codex",
        subscription: "Test",
        installed: true,
        executable: "codex",
        models: [{ id: "gpt-5-mini", tier: "balanced", source: "detected" }],
        defaultModel: "gpt-5-mini",
        detectedAt: Date.now(),
      },
    ],
    commandBuilder: () => ({
      command: "bash",
      args: ["-c", "echo mock-agent-ok"],
      displayCommand: "mock-agent",
    }),
  });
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

describe("Flow Phase 3 real Chromium E2E (WB-21 – WB-24)", () => {
  test("WB-21 & WB-22 UI: create Bug via modal with Bug badge, non-blocking block design review card, and direct approval", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-wb2122-");
    await initProject(repo, {
      name: "Fp3BugDesignRepo",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });

    // REQ-001: planning requirement with a `block` heterogeneous design review (must NOT block approval!)
    await createRequirement(repo, { goal: "重构配置加载器" });
    const prop = await propose(repo, "REQ-001", {
      designMarkdown: "# 配置加载方案 v1",
      criteria: [{ id: "AC-1", description: "单测通过", required: true, command: "echo ok" }],
    });
    await recordDesignReviewReport(repo, "REQ-001", {
      reviewerHarness: "codex",
      reviewerModel: "codex-auto-review",
      verdict: "block",
      summary: "建议增加配置校验回退路径",
      markdown: "## 评审详情\n建议增加回退路径。",
      findings: [{ id: "DF-1", severity: "high", title: "缺少回退配置" }],
      reviewedSpecHash: prop.state.specHash,
      reviewedDesignHash: prop.state.designHash,
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      // 1. Open REQ-001 and verify non-blocking `design-review-card` with block verdict + revise button
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="design-review-card"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="revise-from-design-review-btn"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="dispatch-design-review-btn"]', { timeout: 5_000 });

      // Approve directly with ZERO override modal despite design review returning `block`!
      const approveDisabled = await page.evaluate(
        () => (document.querySelector('[data-testid="action-approve_only"]') as HTMLButtonElement | null)?.disabled ?? true,
      );
      expect(approveDisabled).toBe(false);
      await page.click('[data-testid="action-approve_only"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="design-review-card"]'),
        { timeout: 10_000 },
      );
      expect(getRequirement(repo, "REQ-001").state.stage).toBe("coding");

      // 2. Open New Requirement modal -> toggle `Bug` kind -> verify bug button labels -> save Bug only
      await page.waitForSelector('[data-testid="new-req-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-kind-bug"]', { timeout: 5_000 });
      await page.click('[data-testid="new-req-kind-bug"]');
      await page.type('#new-req-goal', "修复空列表渲染白屏 Bug");
      const labels = await page.evaluate(() => ({
        saveText: document.querySelector('[data-testid="save-draft-btn"]')?.textContent ?? "",
        startText: document.querySelector('[data-testid="create-and-dispatch-btn"]')?.textContent ?? "",
      }));
      expect(labels.saveText).toContain("仅登记 Bug");
      expect(labels.startText).toContain("创建并开始修复");

      await page.click('[data-testid="save-draft-btn"]');
      await page.waitForSelector('[data-testid="req-row-REQ-002"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="req-bug-badge-REQ-002"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-002"]');
      await page.waitForSelector('[data-testid="bug-kind-badge"]', { timeout: 10_000 });
      expect(getRequirement(repo, "REQ-002").state.kind).toBe("bug");
      expect(getRequirement(repo, "REQ-002").state.stage).toBe("planning");

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("WB-23 UI: fast_track baseline-only honest signal, 4-element acceptance panel, and accept+deliver flow", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-wb2324-");
    await initProject(repo, {
      name: "Fp3AcceptRepo",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });
    await updateProjectConfig(repo, { verification: { fastCommand: "echo fast-ok" } });

    // REQ-001: fast_track with system-injected generic baseline only -> ready for acceptance
    await createRequirement(repo, { goal: "微调页脚文案" });
    await authorizeFastTrack(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo fast-ok", criterionIds: ["AC-1"] });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      // Open REQ-001 -> verify 4-element acceptance summary panel & fast_track honest baseline warning
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="acceptance-summary-panel"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="acceptance-credibility-card"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="fast-track-baseline-warning"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="acceptance-diff-card"]', { timeout: 5_000 });
      // Non-UI item hides screenshots card cleanly (zero noise)
      const hasShotsCard = await page.evaluate(() => Boolean(document.querySelector('[data-testid="acceptance-screenshots-card"]')));
      expect(hasShotsCard).toBe(false);

      // Type acceptance note, check "open deliver after accept", click accept!
      await page.click('[data-testid="action-accept"]');
      await page.waitForSelector('[data-testid="accept-modal"]');
      await page.type('[data-testid="accept-summary-note"]', "页脚年份统一从统一常量读取");
      await page.click('[data-testid="accept-and-deliver-checkbox"]');
      await page.click('[data-testid="acceptance-exit-accept-btn"]');

      // Deliver modal opens automatically after acceptance
      await page.waitForSelector('[data-testid="deliver-modal"]', { timeout: 10_000 });
      expect(getRequirement(repo, "REQ-001").state.stage).toBe("done");

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("WB-13 & WB-14 regression: stale block modal enforces overrideReason & failed setupScript banner works", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-reg-");
    await initProject(repo, {
      name: "Fp3RegUiRepo",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });

    // REQ-001: block review becomes stale after code change & re-verify -> accept_override MUST require reason
    await createRequirement(repo, {
      goal: "Stale block override guard",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan 1" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const snap1 = await observeGitSnapshot(repo);
    const d1 = getRequirement(repo, "REQ-001");
    await recordReviewReport(repo, "REQ-001", {
      reviewerHarness: "codex",
      reviewerModel: "codex-auto-review",
      verdict: "block",
      summary: "旧版存在空指针风险",
      markdown: "## Block",
      reviewedSpecHash: d1.state.specHash,
      reviewedCodeSnapshotHash: snap1!.fingerprint,
    });
    // Edit code and re-verify -> review is now stale!
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 3;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });

    // REQ-002: failed setupScript sandbox -> shows setup-failed banner in UI
    await updateProjectConfig(repo, { worktree: { enabled: true, setupScript: "exit 1" } });
    await createRequirement(repo, {
      goal: "Setup failure banner",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-002", { designMarkdown: "# Plan 2" });
    await expect(createOrReuseWorktree(repo, "REQ-002")).rejects.toThrow();

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      // 1. REQ-001 stale block -> accept opens accept-override-modal with disabled confirm button until reason typed
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="acceptance-summary-panel"]', { timeout: 5_000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="acceptance-summary-panel"]')?.textContent))
        .toContain("需复审或填写放行理由");
      await page.waitForSelector('[data-testid="action-accept"]', { timeout: 10_000 });
      await page.click('[data-testid="action-accept"]');
      await page.waitForSelector('[data-testid="accept-override-modal"]', { timeout: 5_000 });

      const disabledWhenEmpty = await page.evaluate(
        () => (document.querySelector('[data-testid="confirm-accept-override-btn"]') as HTMLButtonElement | null)?.disabled ?? false,
      );
      expect(disabledWhenEmpty).toBe(true);

      await page.type('[data-testid="accept-override-reason"]', "已在 v=3 修复空指针并通过验证");
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="confirm-accept-override-btn"]') as HTMLButtonElement | null)?.disabled,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="confirm-accept-override-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="accept-override-modal"]'),
        { timeout: 10_000 },
      );
      expect(getRequirement(repo, "REQ-001").state.stage).toBe("done");
      expect(getRequirement(repo, "REQ-001").state.acceptance?.overrideReason).toBe("已在 v=3 修复空指针并通过验证");

      // 2. REQ-002 failed setupScript banner -> ignore dismisses banner
      await page.click('[data-testid="req-row-REQ-002"]');
      await page.waitForSelector('[data-testid="sandbox-status-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="sandbox-status-btn"]');
      await page.waitForSelector('[data-testid="sandbox-setup-failed-banner"]', { timeout: 10_000 });
      await page.click('[data-testid="sandbox-setup-ignore-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="sandbox-setup-failed-banner"]'),
        { timeout: 10_000 },
      );

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("WB-25 UI: design summary card renders prominently, full technical design is collapsed by default, and edit works while collapsed", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-wb25-");
    await initProject(repo, {
      name: "Fp3LayeredDesignRepo",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });

    await createRequirement(repo, { goal: "优化审批页文档阅读层次" });
    await propose(repo, "REQ-001", {
      designMarkdown: [
        "# 技术实现蓝图",
        "",
        "## 人类速览",
        "- 首屏仅展示人类速览与行为变化",
        "- 详细技术实现默认折叠",
        "",
        "## 内部模块实现细节",
        "SECRET_TECHNICAL_DETAIL_MARKER",
      ].join("\n"),
      criteria: [{ id: "AC-1", description: "单测通过", required: true, command: "echo ok" }],
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');

      // 1. Human summary card renders prominently and collapsed placeholder hides raw technical body
      await page.waitForSelector('[data-testid="design-human-summary"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="design-body-collapsed"]', { timeout: 5_000 });
      const initialState = await page.evaluate(() => ({
        summaryText: document.querySelector('[data-testid="design-human-summary"]')?.textContent ?? "",
        bodyText: document.body.textContent ?? "",
      }));
      expect(initialState.summaryText).toContain("首屏仅展示人类速览与行为变化");
      expect(initialState.bodyText).not.toContain("SECRET_TECHNICAL_DETAIL_MARKER");

      // 2. Clicking expand reveals the full technical body, and clicking collapse hides it again
      await page.click('[data-testid="toggle-design-body-btn"]');
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-testid="design-body-collapsed"]') &&
          (document.body.textContent ?? "").includes("SECRET_TECHNICAL_DETAIL_MARKER"),
        { timeout: 5_000 },
      );
      await page.click('[data-testid="toggle-design-body-btn"]');
      await page.waitForSelector('[data-testid="design-body-collapsed"]', { timeout: 5_000 });

      // 3. Clicking edit button directly from header while collapsed opens the editor immediately
      await page.click('[data-testid="start-edit-design-btn"]');
      await page.waitForSelector('[data-testid="design-editor"]', { timeout: 5_000 });

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("WB-27 UI: Active Reviewer verifiedChecks checklist renders in AcceptanceSummaryPanel and SpecReviewCard", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-wb27-");
    await initProject(repo, {
      name: "Fp3ActiveReviewerUi",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });

    await createRequirement(repo, {
      goal: "展示 Active Reviewer 主动核验清单",
      criteria: [
        { id: "AC-1", description: "Health check passes", required: true, command: "echo ok" },
        { id: "AC-2", description: "Visual polish", required: false, kind: "manual" },
      ],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan\n\n## 人类速览\n- 实测 API 与界面\n" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });

    const snap = await observeGitSnapshot(repo);
    const d = getRequirement(repo, "REQ-001");
    await recordReviewReport(repo, "REQ-001", {
      reviewerHarness: "codex",
      reviewerModel: "gpt-5.4",
      verdict: "pass",
      summary: "已完成静态与运行态主动审查",
      markdown: "## Active Review\nPassed runtime checks.",
      verifiedChecks: [
        { criterionId: "AC-1", status: "passed", method: "curl /api/health", evidence: "HTTP 200 OK" },
        { criterionId: "AC-2", status: "skipped", method: "manual UI polish", evidence: "Left to human reviewer" },
      ],
      reviewedSpecHash: d.state.specHash,
      reviewedCodeSnapshotHash: snap!.fingerprint,
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');

      // 1. AcceptanceSummaryPanel displays verifiedChecks
      await page.waitForSelector('[data-testid="acceptance-verified-checks"]', { timeout: 10_000 });
      const accChecksText = await page.evaluate(
        () => document.querySelector('[data-testid="acceptance-verified-checks"]')?.textContent ?? "",
      );
      expect(accChecksText).toContain("AC-1");
      expect(accChecksText).toContain("curl /api/health");
      expect(accChecksText).toContain("HTTP 200 OK");
      expect(accChecksText).toContain("AC-2");

      // 2. SpecReviewCard inside Spec & Design tab also displays verifiedChecks
      await page.click('[data-testid="tab-spec"]');
      await page.waitForSelector('[data-testid="review-verified-checks"]', { timeout: 10_000 });
      const revChecksText = await page.evaluate(
        () => document.querySelector('[data-testid="review-verified-checks"]')?.textContent ?? "",
      );
      expect(revChecksText).toContain("AC-1");
      expect(revChecksText).toContain("curl /api/health");
      expect(revChecksText).toContain("AC-2");

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);

  test("WB-28 UI: configures previewCommand in settings, starts live sandbox preview from acceptance panel, and stops cleanly", async () => {
    makeTempHub();
    const repo = makeGitRepo("wb-fp3-wb28-");
    const previewScript = path.join(repo, "wb28_preview_srv.ts");
    fs.writeFileSync(
      previewScript,
      `Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("wb28-preview-live") });\n`,
    );
    execFileSync("git", ["add", "wb28_preview_srv.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add preview server"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, {
      name: "Fp3PreviewUi",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });
    await createRequirement(repo, {
      goal: "验收页一键沙箱预览端到端验证",
      criteria: [{ id: "AC-1", description: "Checks pass", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan\n\n## 人类速览\n- 验证一键预览\n" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeMockExecutor() });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    const runtimeErrors: string[] = [];
    page.on("pageerror", (err: Error) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (msg.type() === "error") runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await page.setViewport({ width: 1360, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="preview-configure-btn"]', { timeout: 10_000 });

      // 1. Open project settings from acceptance panel and save previewCommand
      await page.click('[data-testid="preview-configure-btn"]');
      await page.waitForSelector('[data-testid="project-worktree-preview-command"]', { timeout: 10_000 });
      await page.type('[data-testid="project-worktree-preview-command"]', "bun run wb28_preview_srv.ts");
      await page.click('[data-testid="save-settings-btn"]');
      await page.waitForSelector('[data-testid="preview-start-btn"]', { timeout: 10_000 });

      // 2. Start preview -> verify live URL & HTTP response
      await page.click('[data-testid="preview-start-btn"]');
      await page.waitForSelector('[data-testid="acceptance-preview-status"]', { timeout: 15_000 });
      await page.waitForSelector('[data-testid="preview-open-link"]', { timeout: 10_000 });
      const previewUrl = await page.evaluate(
        () => document.querySelector('[data-testid="preview-open-link"]')?.getAttribute("href") ?? "",
      );
      expect(previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

      const liveRes = await fetch(previewUrl);
      expect(liveRes.status).toBe(200);
      expect(await liveRes.text()).toBe("wb28-preview-live");

      // 3. Keepalive button works and clearing previewCommand while running STILL keeps Stop visible!
      await page.waitForSelector('[data-testid="preview-keepalive-btn"]', { timeout: 5_000 });
      await page.click('[data-testid="preview-keepalive-btn"]');
      await page.evaluate(async () => {
        await fetch("/api/project/settings", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ worktree: { previewCommand: "" } }),
        });
      });
      // Wait for project query/WS invalidation while confirming Stop remains visible
      await page.waitForFunction(
        () =>
          Boolean(document.querySelector('[data-testid="preview-stop-btn"]')) &&
          !document.querySelector('[data-testid="preview-start-btn"]'),
        { timeout: 10_000 },
      );

      // 4. Stop preview -> verify UI returns to unconfigured configure button after command cleared
      await page.click('[data-testid="preview-stop-btn"]');
      await page.waitForSelector('[data-testid="preview-configure-btn"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="acceptance-preview-status"]'),
        { timeout: 10_000 },
      );

      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);
});
