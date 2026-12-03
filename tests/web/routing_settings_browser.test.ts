import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequirement, initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo, RoutingConfig } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { selectUiOption } from "./coss_select_helper.ts";
import {
  type BrowserInstance,
  type BrowserPage,
  clickReady,
  HAS_BROWSER,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-routing-e2e-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "calc.ts"), "export const add = (a: number, b: number) => a + b;\n");
  execFileSync("git", ["add", "calc.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

const TEST_HARNESSES: HarnessInfo[] = [
  {
    id: "codex",
    label: "Codex CLI",
    subscription: "ChatGPT Plus",
    installed: true,
    executable: "codex",
    models: [
      {
        id: "gpt-6-astra",
        tier: "sota",
        source: "detected",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6.2-xhigh-locked-variant",
        label: "GPT-6.2 XHigh Locked",
        tier: "sota",
        source: "detected",
        supportedEfforts: ["xhigh"],
        defaultEffort: "xhigh",
        effortLocked: true,
      },
      {
        id: "codex-auto-review",
        tier: "review",
        source: "detected",
        supportedEfforts: [],
      },
    ],
    defaultModel: "gpt-6-astra",
    detectedAt: Date.now(),
  },
  {
    id: "qodercn",
    label: "QoderCN",
    subscription: "QoderCN",
    installed: true,
    executable: "qodercn",
    models: [
      {
        id: "Qwen4-Max",
        tier: "balanced",
        source: "detected",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "Auto",
        tier: "fast",
        source: "detected",
        supportedEfforts: [],
      },
    ],
    defaultModel: "Qwen4-Max",
    detectedAt: Date.now(),
  },
  {
    id: "opencode",
    label: "OpenCode",
    subscription: "OpenCode Go",
    installed: true,
    executable: "opencode",
    models: [
      {
        id: "opencode/deepseek-v4.1-flash-free",
        tier: "fast",
        source: "detected",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultModel: "opencode/deepseek-v4.1-flash-free",
    detectedAt: Date.now(),
  },
  {
    id: "agy",
    label: "AGY",
    subscription: "Gemini Ultra",
    installed: true,
    executable: "agy",
    models: [
      {
        id: "gemini-4-hydrogen",
        tier: "sota",
        source: "detected",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    ],
    defaultModel: "gemini-4-hydrogen",
    detectedAt: Date.now(),
  },
];

const INITIAL_ROUTING: RoutingConfig = {
  defaultLead: {
    primary: { harness: "codex", model: "gpt-6-astra", reasoningEffort: "medium" },
    fallbacks: [{ harness: "qodercn", model: "Qwen4-Max" }],
  },
  sotaLead: {
    primary: { harness: "codex", model: "gpt-6-astra", reasoningEffort: "high" },
    fallbacks: [{ harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" }],
  },
  reviewer: {
    primary: { harness: "codex", model: "codex-auto-review" },
    fallbacks: [{ harness: "qodercn", model: "Qwen4-Max" }],
  },
  autoReview: true,
  autoHeal: true,
};

async function startScenario(): Promise<{
  page: BrowserPage;
  server: WorkbenchServerHandle;
  pageErrors: string[];
}> {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-routing-hub-"));
  tempDirs.push(hubDir);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  const repo = initGitRepo();
  await initProject(repo, {
    name: "SettingsOverhaulRepo",
    privacyMode: "local",
    routing: structuredClone(INITIAL_ROUTING),
  });
  await createRequirement(repo, {
    goal: "验证工作台设置全量重排与备选思考深度",
    criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
  });

  const executor = new HubExecutor({ initialHarnesses: structuredClone(TEST_HARNESSES) });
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
  await page.goto(server.url, { waitUntil: "networkidle0" });
  await page.waitForSelector('[data-testid="hub-sidebar"]', { timeout: 8000 });
  return { page, server, pageErrors };
}

async function readSelectValue(page: BrowserPage, testId: string): Promise<string> {
  return page.evaluate((id: string) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return "";
    if (el.tagName === "SELECT") return (el as HTMLSelectElement).value ?? "";
    return el.getAttribute("data-value") ?? "";
  }, testId);
}

beforeAll(async () => {
  browser = await launchE2eBrowser();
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

suite("工作台设置完整重排与备选模型思考深度配置", () => {
  test("1. 四分区侧栏导航固定高度无跳动，390px 窄屏英文界面头部不溢出", async () => {
    const { page, pageErrors } = await startScenario();
    try {
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="routing-modal"]', { timeout: 5000 });

      const modalHeights: number[] = [];
      for (const [tabId, paneId] of [
        ["settings-tab-routing", "settings-pane-routing"],
        ["settings-tab-verification", "settings-pane-verification"],
        ["settings-tab-repository", "settings-pane-repository"],
        ["settings-tab-global", "settings-pane-global"],
      ] as const) {
        await clickReady(page, `[data-testid="${tabId}"]`);
        await page.waitForSelector(`[data-testid="${paneId}"]`, { timeout: 5000 });
        const h = await page.evaluate(
          () => Math.round(document.querySelector('[data-testid="routing-modal"]')?.getBoundingClientRect().height ?? 0),
        );
        modalHeights.push(h);
      }
      expect(Math.max(...modalHeights) - Math.min(...modalHeights)).toBeLessThanOrEqual(2);

      // 切换为英文并在 390px 移动端视口下验证 header 不溢出且刷新模型按钮可见
      await clickReady(page, '[data-testid="routing-modal"] [data-slot="dialog-footer"] button:not([data-testid])');
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'), { timeout: 5000 });

      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 5000 });
      await page.setViewport({ width: 390, height: 844 });
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="refresh-harnesses-btn"]', { timeout: 5000 });

      const headerFits = await page.evaluate(() => {
        const dialog = document.querySelector('[data-testid="routing-modal"]');
        const header = dialog?.querySelector<HTMLElement>('[data-slot="dialog-header"]');
        if (!dialog || !header) return false;
        const bounds = dialog.getBoundingClientRect();
        return (
          header.scrollWidth <= header.clientWidth + 1 &&
          Array.from(header.querySelectorAll("button")).every((button) => {
            const rect = button.getBoundingClientRect();
            return rect.left >= bounds.left && rect.right <= bounds.right && rect.right <= innerWidth;
          })
        );
      });
      expect(headerFits).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("2. 备选模型思考深度配置、兼容保留/锁定/不支持状态、智能跨订阅添加、6 个上限与优先级调序", async () => {
    const { page, server, pageErrors } = await startScenario();
    try {
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="routing-modal"]', { timeout: 5000 });

      // 配置备选 0 的思考深度为 high，切换为同样支持 high 的 agy 模型时保留 high
      await selectUiOption(page, '[data-testid="route-fallback-effort-defaultLead-0"]', "high");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("high");

      await page.select('[data-testid="route-fallback-defaultLead-0"]', "agy::gemini-4-hydrogen");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("high");

      // 切换为锁定强度模型 / 不支持调节模型时展示对应状态标签
      await page.select('[data-testid="route-fallback-defaultLead-0"]', "codex::gpt-6.2-xhigh-locked-variant");
      await page.waitForSelector('[data-testid="route-fallback-effort-defaultLead-0-locked"]', { timeout: 5000 });

      await page.select('[data-testid="route-fallback-defaultLead-0"]', "codex::codex-auto-review");
      await page.waitForSelector('[data-testid="route-fallback-effort-defaultLead-0-unsupported"]', { timeout: 5000 });

      // 切回 qodercn::Qwen4-Max，由于此前经过不支持模型，强度已清空，再重新设为 high
      await page.select('[data-testid="route-fallback-defaultLead-0"]', "qodercn::Qwen4-Max");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("");
      await selectUiOption(page, '[data-testid="route-fallback-effort-defaultLead-0"]', "high");

      // 点击添加备选：优先选择尚未使用的跨订阅 Harness（opencode / agy），并且加到 6 个时按钮禁用
      await clickReady(page, '[data-testid="add-fallback-defaultLead"]');
      await page.waitForSelector('[data-testid="route-fallback-defaultLead-1"]', { timeout: 5000 });
      const fb1Added = await readSelectValue(page, "route-fallback-defaultLead-1");
      expect(["opencode::opencode/deepseek-v4.1-flash-free", "agy::gemini-4-hydrogen"]).toContain(fb1Added);

      await page.select('[data-testid="route-fallback-defaultLead-1"]', "opencode::opencode/deepseek-v4.1-flash-free");
      await selectUiOption(page, '[data-testid="route-fallback-effort-defaultLead-1"]', "low");

      // 上移备选 1 到备选 0，确认模型与各自思考深度一并调换
      await clickReady(page, '[data-testid="move-fallback-up-defaultLead-1"]');
      expect(await readSelectValue(page, "route-fallback-defaultLead-0")).toBe("opencode::opencode/deepseek-v4.1-flash-free");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("low");
      expect(await readSelectValue(page, "route-fallback-defaultLead-1")).toBe("qodercn::Qwen4-Max");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-1")).toBe("high");

      // 保存并重载页面确认持久化，然后测试 6 个备选上限禁用态
      await clickReady(page, '[data-testid="save-settings-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'), { timeout: 5000 });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="routing-modal"]', { timeout: 5000 });
      expect(await readSelectValue(page, "route-fallback-defaultLead-0")).toBe("opencode::opencode/deepseek-v4.1-flash-free");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("low");
      expect(await readSelectValue(page, "route-fallback-defaultLead-1")).toBe("qodercn::Qwen4-Max");
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-1")).toBe("high");

      for (let i = 2; i < 6; i += 1) {
        await clickReady(page, '[data-testid="add-fallback-defaultLead"]');
        await page.waitForSelector(`[data-testid="route-fallback-defaultLead-${i}"]`, { timeout: 5000 });
      }
      const addBtnDisabled = await page.evaluate(() =>
        (document.querySelector('[data-testid="add-fallback-defaultLead"]') as HTMLButtonElement | null)?.disabled ?? false,
      );
      expect(addBtnDisabled).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("3. 分区归属、Worktree 禁用态、Gitee 跳转与跨分区统一保存", async () => {
    const { page, server, pageErrors } = await startScenario();
    try {
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="routing-modal"]', { timeout: 5000 });

      // 1) 修改路由备选强度
      await selectUiOption(page, '[data-testid="route-fallback-effort-defaultLead-0"]', "xhigh");

      // 2) 验证与沙箱：确认不含项目输出语言选择器；关闭 Worktree 开关后依赖输入框保持挂载但置为 disabled
      await clickReady(page, '[data-testid="settings-tab-verification"]');
      await page.waitForSelector('[data-testid="settings-pane-verification"]', { timeout: 5000 });
      const langInVerification = await page.evaluate(() =>
        Boolean(document.querySelector('[data-testid="project-output-language-select"]')),
      );
      expect(langInVerification).toBe(false);

      await page.type('[data-testid="project-fast-cmd-input"]', "bun test --fast");
      await clickReady(page, '[data-testid="project-worktree-enabled"]');
      const wtInputsState = await page.evaluate(() => ({
        setupDisabled:
          (document.querySelector('[data-testid="project-worktree-setup-script"]') as HTMLInputElement | null)?.disabled ?? false,
        copyDisabled:
          (document.querySelector('[data-testid="project-worktree-copy-files"]') as HTMLInputElement | null)?.disabled ?? false,
        previewDisabled:
          (document.querySelector('[data-testid="project-worktree-preview-command"]') as HTMLInputElement | null)?.disabled ?? false,
      }));
      expect(wtInputsState).toEqual({ setupDisabled: true, copyDisabled: true, previewDisabled: true });
      await clickReady(page, '[data-testid="project-worktree-enabled"]');

      // 3) 仓库与语言：确认包含项目输出语言选择器；切换到 Gitee 且未配 Token 时可直达全局偏好
      await clickReady(page, '[data-testid="settings-tab-repository"]');
      await page.waitForSelector('[data-testid="project-output-language-select"]', { timeout: 5000 });
      await selectUiOption(page, '[data-testid="project-output-language-select"]', "en");

      await clickReady(page, '[data-testid="project-provider-gitee"]');
      await page.waitForSelector('[data-testid="goto-global-gitee-token-btn"]', { timeout: 5000 });
      await clickReady(page, '[data-testid="goto-global-gitee-token-btn"]');
      await page.waitForSelector('[data-testid="settings-pane-global"]', { timeout: 5000 });

      // 切回 GitHub 避免后续 Gitee 状态校验影响，再改全局输出语言并验证底部脏状态提示
      await clickReady(page, '[data-testid="settings-tab-repository"]');
      await clickReady(page, '[data-testid="project-provider-github"]');
      await clickReady(page, '[data-testid="settings-tab-global"]');
      await selectUiOption(page, '[data-testid="hub-output-language-select"]', "en");

      const dirtyIndicator = await page.evaluate(
        () => document.querySelector('[data-testid="settings-dirty-indicator"]')?.textContent ?? "",
      );
      expect(dirtyIndicator).toContain("有未保存更改");

      // 一次点击「保存设置」，重载页面确认 4 个分区的变更全部持久化
      await clickReady(page, '[data-testid="save-settings-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'), { timeout: 5000 });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="routing-modal"]', { timeout: 5000 });
      expect(await readSelectValue(page, "route-fallback-effort-defaultLead-0")).toBe("xhigh");

      await clickReady(page, '[data-testid="settings-tab-verification"]');
      expect(
        await page.evaluate(
          () => (document.querySelector('[data-testid="project-fast-cmd-input"]') as HTMLInputElement | null)?.value ?? "",
        ),
      ).toBe("bun test --fast");

      await clickReady(page, '[data-testid="settings-tab-repository"]');
      expect(await readSelectValue(page, "project-output-language-select")).toBe("en");

      await clickReady(page, '[data-testid="settings-tab-global"]');
      expect(await readSelectValue(page, "hub-output-language-select")).toBe("en");
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
  test("keeps edits made while an earlier settings snapshot is saving", async () => {
    const { page, server, pageErrors } = await startScenario();
    try {
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await selectUiOption(page, '[data-testid="route-fallback-effort-defaultLead-0"]', "high");
      await page.evaluate(() => {
        const state = window as typeof window & {
          releaseSettingsSave?: () => void;
          settingsSaveHeld?: boolean;
        };
        const originalFetch = window.fetch;
        window.fetch = Object.assign(async (...args: Parameters<typeof originalFetch>) => {
          const response = await originalFetch(...args);
          if (String(args[0]).includes("/api/project/routing") && args[1]?.method === "PUT") {
            state.settingsSaveHeld = true;
            const gate = Promise.withResolvers<void>();
            state.releaseSettingsSave = gate.resolve;
            await gate.promise;
            window.fetch = originalFetch;
          }
          return response;
        }, originalFetch);
      });
      await clickReady(page, '[data-testid="save-settings-btn"]');
      await page.waitForFunction(() => Boolean(
        (window as typeof window & { settingsSaveHeld?: boolean }).settingsSaveHeld,
      ));
      await clickReady(page, '[data-testid="settings-tab-verification"]');
      await page.type('[data-testid="project-fast-cmd-input"]', "bun test newer-draft");
      await page.evaluate(() =>
        (window as typeof window & { releaseSettingsSave?: () => void }).releaseSettingsSave?.(),
      );
      await page.waitForFunction(() =>
        !document.querySelector('[data-testid="save-settings-btn"]')?.hasAttribute("data-pending"));
      expect(await page.evaluate(() =>
        (document.querySelector('[data-testid="project-fast-cmd-input"]') as HTMLInputElement | null)?.value,
      )).toBe("bun test newer-draft");
      await clickReady(page, '[data-testid="save-settings-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'));
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await clickReady(page, '[data-testid="settings-tab-verification"]');
      expect(await page.evaluate(() =>
        (document.querySelector('[data-testid="project-fast-cmd-input"]') as HTMLInputElement | null)?.value,
      )).toBe("bun test newer-draft");
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
