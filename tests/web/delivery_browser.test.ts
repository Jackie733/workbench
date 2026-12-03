import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  createRequirement,
  initProject,
  linkRequirementGitHubIssue,
  propose,
  recordRequirementGitHubSync,
  reopenRequirement,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { createOrReuseWorktree } from "../../src/core/worktree.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { runVerification } from "../../src/core/runner.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";
import { selectUiOption } from "./coss_select_helper.ts";

const browserEnv = resolveTestBrowser();
const HAS_BROWSER = browserEnv !== null;

interface BrowserPage {
  setViewport(vp: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForFunction(fn: string | ((...args: unknown[]) => boolean), opts?: { timeout?: number }, ...args: unknown[]): Promise<unknown>;
  waitForResponse(
    predicate: (res: { url(): string; status(): number; request(): { method(): string } }) => boolean | Promise<boolean>,
    opts?: { timeout?: number },
  ): Promise<unknown>;
  waitForNetworkIdle(opts?: { idleTime?: number; concurrency?: number; timeout?: number }): Promise<void>;
  click(sel: string): Promise<void>;
  select(sel: string, ...values: string[]): Promise<string[]>;
  type(sel: string, text: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  evaluate<T>(fn: (...args: any[]) => T, ...args: any[]): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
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

function makeGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-del-web-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-del-web-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

async function clickWithDetachedRetry(
  page: BrowserPage,
  selector: string,
  maxAttempts = 3,
  timeout = 10_000,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await page.waitForSelector(selector, { timeout });
      await page.click(selector);
      return;
    } catch (err) {
      if (attempt < maxAttempts && err instanceof Error && err.message.includes("detached")) {
        continue;
      }
      throw err;
    }
  }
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
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await browser?.close();
});

describe("post-acceptance delivery wrap-up UI", () => {
  test("done requirement prompts for uncommitted changes, preselects accepted files in deliver modal, and commits via Web UI", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    await initProject(repo, { name: "DeliverWebRepo", privacyMode: "local" });

    await createRequirement(repo, {
      goal: "Ship delivery flow",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });

    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });

    // Extra unrelated file added after acceptance
    fs.writeFileSync(path.join(repo, "scratch.ts"), "export const scratch = true;\n");

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await page.waitForSelector('[data-action="set-scope"][data-value="active"]', { timeout: 5000 });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
      expect(await page.evaluate(() => ({
        active: document.querySelector('[data-testid="scope-count-active"]')?.textContent?.trim(),
        done: document.querySelector('[data-testid="scope-count-done"]')?.textContent?.trim(),
      }))).toEqual({ active: "1", done: "0" });
      await page.click('[data-testid="req-row-REQ-001"]');

      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 15000 });
      await page.waitForSelector('[data-testid="delivery-pending-hint"]', { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="ws-stage-badge"]')?.textContent)).toContain("已验收");
      expect(await page.evaluate(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent)).toContain("待交付");
      expect(await page.evaluate(() => document.querySelector('[data-testid="stage-step-delivered"]')?.classList.contains("active"))).toBe(true);
      await page.screenshot({ path: "/tmp/workbench-completion-pending-delivery.png", fullPage: true });

      await page.click('[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-modal"]', { timeout: 5000 });

      const selectionState = await page.evaluate(() => ({
        appChecked:
          document.querySelector('[data-testid="deliver-file-app.ts"]')?.getAttribute("aria-checked") === "true",
        scratchChecked:
          document.querySelector('[data-testid="deliver-file-scratch.ts"]')?.getAttribute("aria-checked") === "true",
        appStatus: document.querySelector('[data-testid="deliver-status-app.ts"]')?.textContent ?? "",
        scratchStatus: document.querySelector('[data-testid="deliver-status-scratch.ts"]')?.textContent ?? "",
        modalText: document.querySelector('[data-testid="deliver-modal"]')?.textContent ?? "",
      }));
      expect(selectionState.appChecked).toBe(true);
      expect(selectionState.scratchChecked).toBe(false);
      expect(selectionState.appStatus).toBe("已修改");
      expect(selectionState.scratchStatus).toBe("未跟踪");
      expect(selectionState.modalText).toContain("本次验收");
      expect(selectionState.modalText).toContain("工作区其他");

      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="deliver-status-app.ts"]')?.textContent === "Modified" &&
          document.querySelector('[data-testid="deliver-status-scratch.ts"]')?.textContent === "Untracked",
        { timeout: 5000 },
      );
      await selectUiOption(page, '[data-testid="ui-language-select"]', "zh-CN");
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="deliver-status-app.ts"]')?.textContent === "已修改" &&
          document.querySelector('[data-testid="deliver-status-scratch.ts"]')?.textContent === "未跟踪",
        { timeout: 5000 },
      );

      await page.click('[data-testid="submit-deliver-btn"]');
      await page.waitForSelector('[data-testid="delivery-summary-line"]', { timeout: 5000 });

      const summaryText = await page.evaluate(
        () => document.querySelector('[data-testid="delivery-summary-line"]')?.textContent ?? "",
      );
      expect(summaryText).toContain("已交付提交");
      expect(summaryText).toContain("1 个文件");
      await page.waitForFunction(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent?.trim() === "已完成", { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="stage-step-delivered"]')?.classList.contains("done"))).toBe(true);
      await page.click('[data-action="set-scope"][data-value="done"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
      expect(await page.evaluate(() => ({
        active: document.querySelector('[data-testid="scope-count-active"]')?.textContent?.trim(),
        done: document.querySelector('[data-testid="scope-count-done"]')?.textContent?.trim(),
      }))).toEqual({ active: "0", done: "1" });

      // Confirm only app.ts was committed and scratch.ts remains untracked
      const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      expect(committed).toBe("app.ts");
      const status = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim();
      expect(status).toBe("?? scratch.ts");
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("legacy accepted completion remains unverified until explicit offline delivery reconciliation", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    await initProject(repo, { name: "LegacyDelivery", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Verify previously landed delivery",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 3;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const snapshot = await observeGitSnapshot(repo);
    const accepted = await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: snapshot!.fingerprint });
    execFileSync("git", ["add", "app.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "feat(req-001): previous delivery"], { cwd: repo, stdio: "ignore" });
    const legacyState = { ...accepted.state };
    delete legacyState.deliverySettlement;
    fs.writeFileSync(path.join(repo, ".workbench/items/REQ-001/state.json"), JSON.stringify(legacyState));
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
    servers.push(server);
    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="req-completion-REQ-001"]')?.textContent)).toContain("待核实");
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="sync-wrapup-btn"]', { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="sync-wrapup-btn"]')?.textContent)).toContain("核实交付");
      expect(await page.evaluate(() => document.querySelector('[data-testid="stage-step-delivered"]')?.classList.contains("done"))).toBe(false);
      await page.click('[data-testid="sync-wrapup-btn"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent?.trim() === "已完成", { timeout: 5000 });
      await page.click('[data-action="set-scope"][data-value="done"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 5000 });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("localizes GitHub Issue creation, PR delivery, and PR status sync errors in English UI", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "wb-del-remote-"));
    tempDirs.push(bare);
    execFileSync("git", ["init", "--bare"], { cwd: bare, stdio: "ignore" });
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, { name: "DeliverGitHubErrRepo", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Ship GitHub error i18n",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });

    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });

    let prCreateAttempts = 0;
    const githubDeps: GitHubCommandDeps = {
      getRemoteUrl: async () => "https://github.com/acme/demo.git",
      resolveDefaultBaseBranch: async () => "main",
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "Logged in to github.com account alice", stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "create") {
          return { code: 1, stdout: "", stderr: "API rate limit exceeded" };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { code: 0, stdout: "[]", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "create") {
          prCreateAttempts += 1;
          if (prCreateAttempts === 1) {
            return { code: 1, stdout: "", stderr: "Permission denied to repo" };
          }
          return { code: 0, stdout: "https://github.com/acme/demo/pull/42\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return { code: 1, stdout: "", stderr: "Could not resolve to a PullRequest" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, githubDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });

      await page.waitForSelector('[data-action="set-scope"][data-value="active"]', { timeout: 10_000 });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');

      // 1. Create & link GitHub Issue failure renders localized English message with upstream detail.
      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="menu-link-issue-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="menu-link-issue-btn"]');
      await page.waitForSelector('[data-testid="submit-link-issue-btn"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="submit-link-issue-btn"]') as HTMLButtonElement | null)?.disabled,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="submit-link-issue-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes("Failed to create GitHub Issue: API rate limit exceeded"),
          ),
        { timeout: 10_000 },
      );
      const issueErrToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Failed to create GitHub Issue")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(issueErrToast)).toBe(false);
      await page.evaluate(() => {
        const modal = document.querySelector('[data-testid="link-issue-modal"]');
        const closeBtn = Array.from(modal?.querySelectorAll("button") ?? []).find(
          (b) => b.textContent?.trim() === "Cancel",
        );
        closeBtn?.click();
      });
      await page.waitForFunction(() => !document.querySelector('[data-testid="link-issue-modal"]'), { timeout: 10_000 });

      // 2. Deliver PR creation failure renders localized English message with upstream detail.
      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-mode-pr"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="deliver-mode-pr"]') as HTMLButtonElement | null)?.disabled,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="deliver-mode-pr"]');
      await page.click('[data-testid="submit-deliver-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes("Failed to create GitHub PR: Permission denied to repo"),
          ),
        // 并发全量回归时失败提示的异步渲染可能超过 10 秒。
        { timeout: 30_000 },
      );
      const prErrToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Failed to create GitHub PR")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(prErrToast)).toBe(false);

      // 3. Wait for preview refresh after commit+push, retry PR creation (succeeds as #42), then test PR status sync failure.
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-testid="deliver-file-app.ts"]') &&
          !(document.querySelector('[data-testid="submit-deliver-btn"]') as HTMLButtonElement | null)?.disabled,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="submit-deliver-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="deliver-modal"]'), { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-summary-line"]')?.textContent ?? "").includes("PR #42"),
        { timeout: 10_000 },
      );
      await page.evaluate(() => (document.querySelector('[data-testid="more-menu-btn"]') as HTMLButtonElement | null)?.click());
      await page.waitForSelector('[data-testid="more-menu"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="sync-pr-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="sync-pr-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes("Failed to query PR #42 status: Could not resolve to a PullRequest"),
          ),
        { timeout: 10_000 },
      );
      const syncErrToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Failed to query PR #42 status")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(syncErrToast)).toBe(false);
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("localizes GitHub Issue warnings on create, manual issue sync, and PR delivery in English UI", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "wb-del-warn-remote-"));
    tempDirs.push(bare);
    execFileSync("git", ["init", "--bare"], { cwd: bare, stdio: "ignore" });
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, { name: "GitHubWarnRepo", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Ship PR with linked issue sync warning",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await linkRequirementGitHubIssue(repo, "REQ-001", {
      repo: "acme/demo",
      issue: { number: 12, url: "https://github.com/acme/demo/issues/12", title: "Linked", state: "open", lastSyncedAt: Date.now() },
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });

    const githubDeps: GitHubCommandDeps = {
      getRemoteUrl: async () => "https://github.com/acme/demo.git",
      resolveDefaultBaseBranch: async () => "main",
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "Logged in to github.com account alice", stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "create") {
          return { code: 1, stdout: "", stderr: "API quota exceeded" };
        }
        if (args[0] === "issue" && args[1] === "comment") {
          return { code: 1, stdout: "", stderr: "Upstream sync blocked" };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { code: 0, stdout: "[]", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "create") {
          return { code: 0, stdout: "https://github.com/acme/demo/pull/42\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, githubDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });

      // 1. New requirement with "Also create a GitHub issue" when gh issue create fails -> localized warning toast.
      await page.waitForSelector('[data-testid="new-req-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-goal"]', { timeout: 10_000 });
      await page.type('[data-testid="new-req-goal"]', "Create issue warning test");
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="new-req-create-issue"]') as HTMLInputElement | null)?.disabled,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="new-req-create-issue"]');
      await page.click('[data-testid="save-draft-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes(
              "GitHub issue sync warning: Failed to create GitHub Issue: API quota exceeded",
            ),
          ),
        { timeout: 10_000 },
      );
      const createWarnToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("GitHub issue sync warning")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(createWarnToast)).toBe(false);
      // 创建提示位于右上角，等其自动消失后再打开「更多」菜单，避免遮挡点击。
      await page.waitForFunction(() => !document.querySelector('[data-slot="toast-root"]'), { timeout: 8000 });

      // 2. Manual "Sync current status to issue #12" failure on REQ-001 -> localized comment error toast.
      await page.waitForSelector('[data-action="set-scope"][data-value="active"]', { timeout: 10_000 });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="menu-sync-issue-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="menu-sync-issue-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes("Failed to comment on Issue #12: Upstream sync blocked"),
          ),
        { timeout: 10_000 },
      );
      const manualSyncToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Failed to comment on Issue #12")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(manualSyncToast)).toBe(false);

      // 3. Deliver PR #42 when linked issue comment sync fails -> localized PR sync warning toast.
      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-mode-pr"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="deliver-mode-pr"]') as HTMLButtonElement | null)?.disabled,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="deliver-mode-pr"]');
      await page.click('[data-testid="submit-deliver-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes(
              "Created PR #42 (issue sync warning: Failed to comment on Issue #12: Upstream sync blocked)",
            ),
          ),
        { timeout: 10_000 },
      );
      const deliverWarnToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Created PR #42")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(deliverWarnToast)).toBe(false);
      await page.waitForFunction(() => (document.querySelector('[data-testid="ws-completion-badge"]')?.textContent ?? "").includes("pending delivery"), { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="stage-step-delivered"]')?.classList.contains("active"))).toBe(true);
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("localizes quick report issue sync warnings and acceptance gate blocker errors in English UI", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "workbench", version: "5.0.0" }, null, 2));
    execFileSync("git", ["add", "package.json"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add package.json"], { cwd: repo, stdio: "ignore" });
    await initProject(repo, { name: "workbench", privacyMode: "local" });

    // Prepare REQ-001 ready for acceptance so we can trigger a server-side gate blocker via snapshot drift.
    await createRequirement(repo, {
      goal: "Verify acceptance error localization",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });

    const githubDeps: GitHubCommandDeps = {
      getRemoteUrl: async () => "https://github.com/acme/workbench.git",
      resolveDefaultBaseBranch: async () => "main",
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "Logged in to github.com account alice", stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "create") {
          return { code: 1, stdout: "", stderr: "API quota exceeded" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, githubDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });

      // 1. Acceptance gate blocker error from UI Accept click localizes blockers in English & re-renders in Chinese.
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      const reqLoaded = page.waitForResponse(
        (res) =>
          res.request().method() === "GET" &&
          new URL(res.url()).pathname.endsWith("/api/requirements/REQ-001") &&
          res.status() === 200,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="req-row-REQ-001"]');
      await reqLoaded;
      await page.waitForSelector('[data-testid="action-accept"]', { timeout: 10_000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 10_000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
      // Dirty tracked file right before Accept so server observes stale verification against current snapshot.
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 99;\n");
      await clickWithDetachedRetry(page, '[data-testid="action-accept"]');
      await clickWithDetachedRetry(page, '[data-testid="acceptance-exit-accept-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some(
            (el) =>
              (el.textContent ?? "").includes("Acceptance gate failed:") &&
              (el.textContent ?? "").includes("AC-1"),
          ),
        { timeout: 10_000 },
      );
      const enAcceptErr = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("Acceptance gate failed:")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(enAcceptErr)).toBe(false);

      await selectUiOption(page, '[data-testid="ui-language-select"]', "zh-CN");
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some(
            (el) =>
              (el.textContent ?? "").includes("验收门禁未通过：") &&
              (el.textContent ?? "").includes("AC-1"),
          ),
        { timeout: 10_000 },
      );
      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });

      // 2. New requirement with GitHub issue creation failing -> localized English warning toast.
      await page.click('[data-testid="back-home-btn"]');
      await page.waitForSelector('[data-testid="new-req-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-goal"]', { timeout: 10_000 });
      await page.type('[data-testid="new-req-goal"]', "Broken alignment");
      await page.waitForSelector('[data-testid="new-req-create-issue"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="new-req-create-issue"]') as HTMLButtonElement | null)?.hasAttribute("aria-disabled") &&
          !(document.querySelector('[data-testid="new-req-create-issue"]') as HTMLInputElement | null)?.disabled,
        { timeout: 10_000 },
      );
      const createIssueChecked = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="new-req-create-issue"]');
        return Boolean((el as HTMLInputElement | null)?.checked || el?.getAttribute("aria-checked") === "true");
      });
      if (!createIssueChecked) await page.click('[data-testid="new-req-create-issue"]');
      await page.click('[data-testid="save-draft-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes(
              "Requirement REQ-002 created (GitHub issue sync warning: Failed to create GitHub Issue: API quota exceeded)",
            ),
          ),
        { timeout: 10_000 },
      );
      const issueWarnToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("GitHub issue sync warning: Failed to create GitHub Issue")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(issueWarnToast)).toBe(false);
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("localizes PR state badges and merged PR main-branch skip reason in English and Chinese", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "wb-del-ff-remote-"));
    tempDirs.push(bare);
    execFileSync("git", ["init", "--bare"], { cwd: bare, stdio: "ignore" });
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, { name: "SandboxSyncPrRepo", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Test PR state label & main sync skip localization",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: base!.fingerprint });
    const sandbox = await createOrReuseWorktree(repo, "REQ-001");
    fs.writeFileSync(path.join(sandbox.worktreePath, "undelivered.txt"), "keep this local sandbox work\n");
    await linkRequirementGitHubIssue(repo, "REQ-001", {
      repo: "acme/workbench",
      issue: { number: 70, url: "https://github.com/acme/workbench/issues/70", title: "Linked", state: "open", lastSyncedAt: Date.now() },
    });
    await recordRequirementGitHubSync(repo, "REQ-001", {
      prPatch: {
        number: 77,
        url: "https://github.com/acme/workbench/pull/77",
        title: "REQ-001 PR",
        headBranch: "rsi/REQ-001",
        baseBranch: "main",
        state: "open",
        mergedAt: null,
        lastSyncedAt: Date.now(),
      },
      eventKind: "github_pr_synced",
      summary: "Created PR #77",
    });
    // Dirty main repo working tree so fast-forward merge is skipped cleanly with git.ff.dirtyWorktree
    fs.writeFileSync(path.join(repo, "dirty.txt"), "uncommitted change\n");

    const githubDeps: GitHubCommandDeps = {
      getRemoteUrl: async () => "https://github.com/acme/workbench.git",
      resolveDefaultBaseBranch: async () => "main",
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "Logged in to github.com account alice", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 77,
              url: "https://github.com/acme/workbench/pull/77",
              title: "REQ-001 PR",
              state: "MERGED",
              mergedAt: new Date().toISOString(),
              mergeCommit: { oid: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim() },
              baseRefName: "main",
              headRefName: "rsi/REQ-001",
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, githubDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await selectUiOption(page, '[data-testid="ui-language-select"]', "zh-CN");
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="ws-github-pr-link"]', { timeout: 10_000 });
      expect(
        await page.evaluate(() => document.querySelector('[data-testid="ws-github-pr-link"]')?.textContent ?? ""),
      ).toContain("PR #77 · 开启");
      await page.keyboard.press("Escape");

      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="ws-github-pr-link"]')?.textContent ?? "").includes("PR #77 · open"),
        { timeout: 10_000 },
      );
      await page.keyboard.press("Escape");

      // Sync merged PR when main repo has uncommitted changes -> localized skip reason toast
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="sync-pr-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="sync-pr-btn"]');
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
            (el.textContent ?? "").includes("Main repository has uncommitted changes; skipped automatic fast-forward merge"),
          ),
        { timeout: 10_000 },
      );
      const mergeSkipToast = await page.evaluate(
        () =>
          Array.from(document.querySelectorAll('[data-slot="toast-root"]'))
            .map((el) => el.textContent ?? "")
            .find((txt) => txt.includes("PR #77 merged")) ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(mergeSkipToast)).toBe(false);
      await page.waitForFunction(() => (document.querySelector('[data-testid="ws-completion-badge"]')?.textContent ?? "").includes("pending wrap-up"), { timeout: 10_000 });
      await page.waitForSelector('[data-testid="sync-wrapup-btn"]', { timeout: 5000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="req-sandbox-strip-REQ-001"]', { timeout: 5000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="req-sandbox-strip-REQ-001"]')?.textContent)).toContain("pending wrap-up");
      expect(await page.evaluate(() => document.querySelector('[data-testid="merge-order-rank-REQ-001"]'))).toBeNull();
      expect(fs.readFileSync(path.join(sandbox.worktreePath, "undelivered.txt"), "utf8")).toBe("keep this local sandbox work\n");
      await page.screenshot({ path: "/tmp/workbench-completion-pending-wrapup.png", fullPage: true });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("a merged PR from a previous acceptance cannot block delivery after re-acceptance", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    await initProject(repo, { name: "ReAcceptedDelivery", privacyMode: "local" });
    await updateProjectConfig(repo, {
      github: { repo: "acme/workbench", defaultBaseBranch: "main" },
    });
    await createRequirement(repo, {
      goal: "Deliver new accepted work after an old merged PR",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: base!.fingerprint });
    await linkRequirementGitHubIssue(repo, "REQ-001", {
      repo: "acme/workbench",
      issue: { number: 70, url: "https://github.com/acme/workbench/issues/70", title: "Linked", state: "open", lastSyncedAt: Date.now() },
    });
    await recordRequirementGitHubSync(repo, "REQ-001", {
      prPatch: {
        number: 77,
        url: "https://github.com/acme/workbench/pull/77",
        title: "REQ-001 old PR",
        headBranch: "rsi/REQ-001",
        baseBranch: "main",
        state: "merged",
        mergedAt: Date.now(),
        lastSyncedAt: Date.now(),
      },
      eventKind: "github_pr_synced",
      summary: "Old PR merged",
    });
    const sandbox = await createOrReuseWorktree(repo, "REQ-001");
    await reopenRequirement(repo, "REQ-001", { reason: "new accepted work", preserveApproval: true });
    fs.writeFileSync(path.join(sandbox.worktreePath, "new-feature.ts"), "export const delivered = true;\n");
    execFileSync("git", ["add", "new-feature.ts"], { cwd: sandbox.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "new accepted work"], { cwd: sandbox.worktreePath, stdio: "ignore" });
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    await acceptRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
    servers.push(server);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="merge-local-btn"]') ??
          document.querySelector('[data-testid="open-deliver-btn"]')),
        { timeout: 10_000 },
      );
      expect(
        await page.evaluate(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent ?? ""),
      ).toContain("待交付");
      expect(
        await page.evaluate(() => document.querySelector('[data-testid="ws-completion-badge"]')?.textContent ?? ""),
      ).not.toContain("待收尾");
      await page.screenshot({ path: "/tmp/workbench-completion-reaccepted.png", fullPage: true });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("sandbox local-merge modal renders compact neutral hints with row-aligned sync action and merge-mode copy", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    await initProject(repo, { name: "CompactDeliverHints", privacyMode: "local" });
    await updateProjectConfig(repo, {
      github: { repo: "acme/workbench", defaultBaseBranch: "main" },
    });
    await createRequirement(repo, {
      goal: "Compact deliver modal hints",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    const base = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: base });

    const sandbox = await createOrReuseWorktree(repo, "REQ-001");
    // 沙箱中制造两个 WIP 检查点提交，用于触发 WIP 压缩提示。
    for (const version of [2, 3]) {
      fs.writeFileSync(path.join(sandbox.worktreePath, "app.ts"), `export const v = ${version};\n`);
      execFileSync("git", ["add", "app.ts"], { cwd: sandbox.worktreePath, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", `wip(checkpoint ${version - 1})`], {
        cwd: sandbox.worktreePath,
        stdio: "ignore",
      });
    }
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    await acceptRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
    });
    // 主干在沙箱创建后继续前进，制造「沙箱落后主干」状态。
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = true;\n");
    execFileSync("git", ["add", "main-only.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main: advance baseline"], { cwd: repo, stdio: "ignore" });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');
      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 15_000 });
      await page.click('[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-modal"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="deliver-wip-squash-hint"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="deliver-drift-callout"]', { timeout: 10_000 });
      // 初始模式可能因远端可用而默认为 PR；显式切换到「合入本地主干」验证模式文案。
      await page.click('[data-testid="deliver-mode-local-merge"]');
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="deliver-drift-callout"]')?.textContent ?? "").includes(
            "建议先同步主干再合入",
          ),
        { timeout: 10_000 },
      );

      const hints = await page.evaluate(() => {
        const rect = (el: Element | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, width: r.width };
        };
        const wip = document.querySelector('[data-testid="deliver-wip-squash-hint"]') as HTMLElement | null;
        const drift = document.querySelector('[data-testid="deliver-drift-callout"]') as HTMLElement | null;
        const description = drift?.querySelector('[data-slot="alert-description"]') as HTMLElement | null;
        const driftText = description?.querySelector("span") ?? null;
        const syncBtn = drift?.querySelector('[data-testid="deliver-sync-base-btn"]') ?? null;
        const group = document.querySelector('[data-testid="deliver-hints"]') as HTMLElement | null;
        const modalText = document.querySelector('[data-testid="deliver-modal"]')?.textContent ?? "";
        return {
          wipClass: wip?.className ?? "",
          wipIsAlert: Boolean(wip?.querySelector('[data-slot="alert"]')),
          wipRect: rect(wip),
          driftRect: rect(drift),
          driftTextRect: rect(driftText),
          syncBtnRect: rect(syncBtn),
          groupRect: rect(group),
          descriptionFlexDirection: description ? getComputedStyle(description).flexDirection : "",
          driftText: drift?.textContent ?? "",
          modalText,
        };
      });

      // 说明类提示已改为轻量中性紧凑条，而不再是大尺寸彩色 Alert 卡片。
      expect(hints.wipClass).toContain("bg-muted/40");
      expect(hints.wipClass).toContain("py-1.5");
      expect(hints.wipIsAlert).toBe(false);
      expect(hints.wipRect?.height ?? 0).toBeLessThan(80);
      expect(hints.groupRect?.height ?? 0).toBeLessThan(170);

      // 基线滞后提示使用本地合入语义，且不再重复 PR 推送或已有提交说明。
      expect(hints.driftText).toContain("建议先同步主干再合入");
      expect(hints.driftText).not.toContain("创建/更新 PR");
      expect(hints.modalText).not.toContain("推送现有提交至远端");
      expect(hints.modalText).not.toContain("工作区干净");

      // 左侧文案与右侧同步按钮在同一行左右对齐，而非上下居中堆叠。
      expect(hints.descriptionFlexDirection).toBe("row");
      expect(hints.driftTextRect).not.toBeNull();
      expect(hints.syncBtnRect).not.toBeNull();
      const textCenter = (hints.driftTextRect!.top + hints.driftTextRect!.bottom) / 2;
      const buttonCenter = (hints.syncBtnRect!.top + hints.syncBtnRect!.bottom) / 2;
      expect(Math.abs(textCenter - buttonCenter)).toBeLessThan(10);
      expect(hints.syncBtnRect!.left).toBeGreaterThanOrEqual(hints.driftTextRect!.right - 1);
      expect(hints.syncBtnRect!.right).toBeLessThanOrEqual(hints.driftRect!.right + 1);
      await page.screenshot({ path: "/tmp/workbench-deliver-compact-hints.png", fullPage: true });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });
});
