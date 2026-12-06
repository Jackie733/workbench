import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequirement, initProject } from "../../src/core/engine.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  browserEnv,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  initGitRepoIn,
  installHeldHubState,
  launchE2eBrowser,
  type BrowserInstance,
  type BrowserPage,
} from "./e2e_helpers.ts";

const HAS_BROWSER = browserEnv !== null;

type MediaEmulationPage = BrowserPage & {
  emulateMediaFeatures(features: Array<{ name: string; value: string }>): Promise<void>;
};

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

async function startProjectServer(): Promise<WorkbenchServerHandle> {
  const root = initGitRepoIn(tempDirs);
  await initProject(root, { name: "WorkspaceLoadingRepo", privacyMode: "local" });
  await createRequirement(root, {
    goal: "# REQ-001 加载态测试需求\n\n验证需求详情加载态居中布局与错误重试。",
    criteria: [{ id: "AC-1", description: "验证命令", required: true, command: "echo ok" }],
  });
  const server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false });
  servers.push(server);
  return server;
}

/** 拦截需求详情 GET 请求：支持挂起放行、或首轮返回 500 后重试恢复。 */
async function installDetailFetchInterceptor(
  page: BrowserPage,
  mode: { kind: "hold"; projectId?: string } | { kind: "failOnce"; errorMessage: string },
): Promise<void> {
  await page.evaluateOnNewDocument((cfg: typeof mode) => {
    const w = window as unknown as {
      fetch: typeof fetch;
      __wbDetailCalls: number;
      __wbReleaseDetail: () => Promise<void>;
    };
    const nativeFetch = w.fetch.bind(window);
    const pendingReleases: Array<() => Promise<void>> = [];
    let released = false;
    w.__wbDetailCalls = 0;

    w.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      const url = new URL(raw, window.location.href);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "GET" && /^\/api\/requirements\/REQ-\d+$/.test(url.pathname)) {
        w.__wbDetailCalls += 1;
        if (cfg.kind === "hold" && !released && (!cfg.projectId || url.searchParams.get("project") === cfg.projectId)) {
          const pending = nativeFetch(input as RequestInfo, init);
          const { promise, resolve, reject } = Promise.withResolvers<Response>();
          pendingReleases.push(() => pending.then(resolve, reject));
          return promise;
        }
        if (cfg.kind === "failOnce" && w.__wbDetailCalls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: { code: "execution_failed", message: cfg.errorMessage },
              }),
              {
                status: 500,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
      }
      return nativeFetch(input as RequestInfo, init);
    }) as typeof fetch;

    w.__wbReleaseDetail = async () => {
      released = true;
      await Promise.all(pendingReleases.splice(0).map((release) => release()));
    };
  }, mode);
}

describe.skipIf(!HAS_BROWSER)("workspace detail loading state browser E2E", () => {
  beforeAll(async () => {
    browser = await launchE2eBrowser();
  });

  afterEach(() => {
    cleanupE2eResources(servers, tempDirs, origHubDir);
  });

  afterAll(async () => {
    await closeE2eBrowser(browser);
  });

  test("keeps only the skeleton visible across boot and detail loading, then switches to detail", async () => {
    const server = await startProjectServer();
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1280, height: 800 });
      await installDetailFetchInterceptor(page, { kind: "hold" });
      await installHeldHubState(page);

      await page.goto(`${server.url}/?req=REQ-001`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="workspace-loading"]', { timeout: 10_000 });

      const measureLoading = () => {
        const loadingEl = document.querySelector<HTMLElement>('[data-testid="workspace-loading"]');
        if (!loadingEl) return null;
        const rect = loadingEl.getBoundingClientRect();
        const statusRect = loadingEl.querySelector(".sr-only")?.getBoundingClientRect();
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          hasDetail: Boolean(document.querySelector('[data-testid="workspace-detail"]')),
          role: loadingEl.getAttribute("role"),
          ariaBusy: loadingEl.getAttribute("aria-busy"),
          statusText: loadingEl.textContent?.trim(),
          statusWidth: statusRect?.width ?? Infinity,
          statusHeight: statusRect?.height ?? Infinity,
          hasLoadingCard: Boolean(loadingEl.querySelector('[data-testid="workspace-loading-card"]')),
          skeletonCount: loadingEl.querySelectorAll('[data-slot="skeleton"]').length,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          loadingOverflowX: loadingEl.scrollWidth - loadingEl.clientWidth,
        };
      };
      const bootMetrics = await page.evaluate(measureLoading);
      expect(bootMetrics).not.toBeNull();
      expect(bootMetrics!.statusText).toBe("正在加载…");
      expect(bootMetrics!.statusWidth).toBeLessThanOrEqual(1);
      expect(bootMetrics!.statusHeight).toBeLessThanOrEqual(1);
      expect(bootMetrics!.hasLoadingCard).toBe(false);
      await page.evaluate(() => {
        if ("__wbReleaseHubState" in window && typeof window.__wbReleaseHubState === "function") {
          window.__wbReleaseHubState();
        }
      });
      await page.waitForFunction(
        () => "__wbDetailCalls" in window && typeof window.__wbDetailCalls === "number" && window.__wbDetailCalls > 0,
        { timeout: 10_000 },
      );

      const loadingMetrics = await page.evaluate(measureLoading);
      expect(loadingMetrics).not.toBeNull();
      expect(loadingMetrics!.hasDetail).toBe(false);
      expect(loadingMetrics!.role).toBe("status");
      expect(loadingMetrics!.ariaBusy).toBe("true");
      expect(loadingMetrics!.statusText).toBe(bootMetrics!.statusText);
      expect(loadingMetrics!.statusWidth).toBeLessThanOrEqual(1);
      expect(loadingMetrics!.statusHeight).toBeLessThanOrEqual(1);
      expect(loadingMetrics!.hasLoadingCard).toBe(false);
      expect(Math.abs(loadingMetrics!.x - bootMetrics!.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(loadingMetrics!.y - bootMetrics!.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(loadingMetrics!.width - bootMetrics!.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(loadingMetrics!.height - bootMetrics!.height)).toBeLessThanOrEqual(1);
      expect(loadingMetrics!.skeletonCount).toBeGreaterThanOrEqual(8);
      expect(loadingMetrics!.docOverflowX).toBeLessThanOrEqual(1);
      expect(loadingMetrics!.loadingOverflowX).toBeLessThanOrEqual(1);

      // Verify narrow viewport + dark theme has zero horizontal overflow while loading.
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme", "dark");
      });
      await page.setViewport({ width: 480, height: 720 });
      const narrowMetrics = await page.evaluate(measureLoading);
      expect(narrowMetrics).not.toBeNull();
      expect(narrowMetrics!.docOverflowX).toBeLessThanOrEqual(1);
      expect(narrowMetrics!.loadingOverflowX).toBeLessThanOrEqual(1);

      // Release detail response and confirm smooth switch to real detail view.
      await page.evaluate(() => {
        const testWindow = window as unknown as { __wbReleaseDetail: () => Promise<void> };
        return testWindow.__wbReleaseDetail();
      });
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 10_000 });
      const afterLoaded = await page.evaluate(() => ({
        hasLoading: Boolean(document.querySelector('[data-testid="workspace-loading"]')),
        hasDetail: Boolean(document.querySelector('[data-testid="workspace-detail"]')),
      }));
      expect(afterLoaded).toEqual({ hasLoading: false, hasDetail: true });
    } finally {
      await page.close();
    }
  }, 30_000);

  test("keeps overlapping requirement IDs separate when a previous project's detail arrives late", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "wb-query-scope-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const alphaRoot = initGitRepoIn(tempDirs);
    const betaRoot = initGitRepoIn(tempDirs);
    await initProject(alphaRoot, { name: "Alpha", privacyMode: "local" });
    await initProject(betaRoot, { name: "Beta", privacyMode: "local" });
    await createRequirement(alphaRoot, { goal: "Alpha requirement detail" });
    await createRequirement(betaRoot, { goal: "Beta requirement detail" });
    const alpha = registerHubProject(alphaRoot).project;
    const beta = registerHubProject(betaRoot, { activate: false }).project;
    const server = await startWorkbenchServer({ root: alphaRoot, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);

    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1280, height: 800 });
      await installDetailFetchInterceptor(page, { kind: "hold", projectId: alpha.id });
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => "__wbDetailCalls" in window && typeof window.__wbDetailCalls === "number" && window.__wbDetailCalls > 0,
        { timeout: 5000 },
      );

      const waitForTitle = (title: string) => page.waitForFunction(
        (expected: unknown) => document.querySelector(".ws-title")?.textContent === expected,
        { timeout: 5000 },
        title,
      );
      await clickReady(page, `[data-testid="hub-project-${beta.id}"]`);
      await waitForTitle("Beta requirement detail");
      const titleAfterLateResponse = await page.evaluate(async () => {
        const testWindow = window as unknown as { __wbReleaseDetail: () => Promise<void> };
        await testWindow.__wbReleaseDetail();
        const { promise, resolve } = Promise.withResolvers<void>();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        await promise;
        return document.querySelector(".ws-title")?.textContent;
      });
      expect(titleAfterLateResponse).toBe("Beta requirement detail");

      await clickReady(page, `[data-testid="hub-project-${alpha.id}"]`);
      await waitForTitle("Alpha requirement detail");
      await clickReady(page, `[data-testid="hub-project-${beta.id}"]`);
      await waitForTitle("Beta requirement detail");
    } finally {
      await page.close();
    }
  }, 30_000);

  test("shows centered error fallback on 500 failure and recovers when clicking retry", async () => {
    const server = await startProjectServer();
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1280, height: 800 });
      await installDetailFetchInterceptor(page, {
        kind: "failOnce",
        errorMessage: "Simulated temporary 500 error",
      });

      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="workspace-load-error"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="workspace-retry-btn"]', { timeout: 5_000 });

      const errState = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="workspace-load-error"]') as HTMLElement | null;
        const card = document.querySelector('[data-testid="workspace-load-error-card"]') as HTMLElement | null;
        const msg = document.querySelector('[data-testid="workspace-load-error-message"]') as HTMLElement | null;
        if (!root || !card) return null;
        const rootRect = root.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        return {
          role: root.getAttribute("role"),
          hasDetail: Boolean(document.querySelector('[data-testid="workspace-detail"]')),
          message: msg?.textContent ?? "",
          centerDelta: Math.abs((cardRect.left + cardRect.width / 2) - (rootRect.left + rootRect.width / 2)),
        };
      });

      expect(errState).not.toBeNull();
      expect(errState!.role).toBe("alert");
      expect(errState!.hasDetail).toBe(false);
      expect(errState!.message).toContain("Simulated temporary 500 error");
      expect(errState!.centerDelta).toBeLessThanOrEqual(16);

      await clickReady(page, '[data-testid="workspace-retry-btn"]');
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 10_000 });
      const recovered = await page.evaluate(() => ({
        hasError: Boolean(document.querySelector('[data-testid="workspace-load-error"]')),
        hasDetail: Boolean(document.querySelector('[data-testid="workspace-detail"]')),
      }));
      expect(recovered).toEqual({ hasError: false, hasDetail: true });
    } finally {
      await page.close();
    }
  }, 30_000);

  test("keeps skeletons visible and retry reachable on low-height viewports with enlarged text and long errors", async () => {
    const server = await startProjectServer();

    // Part A: the skeleton stays visible on a short viewport without a status overlay.
    const loadingPage = await browser!.newPage();
    try {
      await loadingPage.setViewport({ width: 844, height: 390 });
      await installDetailFetchInterceptor(loadingPage, { kind: "hold" });
      await loadingPage.goto(server.url, { waitUntil: "domcontentloaded" });
      await loadingPage.waitForSelector('[data-testid="workspace-loading"]', { timeout: 10_000 });

      const shortLoading = await loadingPage.evaluate(() => {
        const pinned = document.querySelector(".ws-loading-pinned") as HTMLElement | null;
        const skeleton = document.querySelector<HTMLElement>(".ws-loading-skel-card");
        if (!pinned || !skeleton) return null;
        const rect = skeleton.getBoundingClientRect();
        return {
          pinnedDisplay: getComputedStyle(pinned).display,
          skeletonTop: rect.top,
          skeletonBottom: rect.bottom,
          viewportHeight: window.innerHeight,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(shortLoading).not.toBeNull();
      expect(shortLoading!.pinnedDisplay).toBe("none");
      expect(shortLoading!.skeletonTop).toBeGreaterThanOrEqual(0);
      expect(shortLoading!.skeletonBottom).toBeLessThanOrEqual(shortLoading!.viewportHeight);
      expect(shortLoading!.docOverflowX).toBeLessThanOrEqual(1);
    } finally {
      await loadingPage.close();
    }

    // Part B: short viewport + enlarged typography + long error message remains scrollable and retryable.
    const errorPage = await browser!.newPage();
    try {
      await errorPage.setViewport({ width: 640, height: 360 });
      const longMessage =
        "Detailed backend timeout diagnostic: " +
        Array.from({ length: 12 }, (_, i) => `segment_${i}_failed_to_read_snapshot_state_from_remote_storage`).join(" ");
      await installDetailFetchInterceptor(errorPage, { kind: "failOnce", errorMessage: longMessage });
      await errorPage.goto(server.url, { waitUntil: "domcontentloaded" });
      await errorPage.waitForSelector('[data-testid="workspace-retry-btn"]', { timeout: 10_000 });

      // Simulate user text zoom (135% root font size) and verify no horizontal overflow and reachable retry action.
      await errorPage.evaluate(() => {
        document.documentElement.style.fontSize = "135%";
        const btn = document.querySelector('[data-testid="workspace-retry-btn"]') as HTMLElement | null;
        btn?.scrollIntoView({ block: "center" });
      });

      const scrollCheck = await errorPage.evaluate(() => {
        const root = document.querySelector('[data-testid="workspace-load-error"]') as HTMLElement | null;
        const btn = document.querySelector('[data-testid="workspace-retry-btn"]') as HTMLElement | null;
        if (!root || !btn) return null;
        const rect = btn.getBoundingClientRect();
        return {
          rootOverflowX: root.scrollWidth - root.clientWidth,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          btnTop: rect.top,
          btnBottom: rect.bottom,
          viewportHeight: window.innerHeight,
        };
      });
      expect(scrollCheck).not.toBeNull();
      expect(scrollCheck!.rootOverflowX).toBeLessThanOrEqual(1);
      expect(scrollCheck!.docOverflowX).toBeLessThanOrEqual(1);
      expect(scrollCheck!.btnTop).toBeGreaterThanOrEqual(0);
      expect(scrollCheck!.btnBottom).toBeLessThanOrEqual(scrollCheck!.viewportHeight);

      await clickReady(errorPage, '[data-testid="workspace-retry-btn"]');
      await errorPage.waitForSelector('[data-testid="workspace-detail"]', { timeout: 10_000 });
    } finally {
      await errorPage.close();
    }
  }, 30_000);

  test("disables animations under prefers-reduced-motion: reduce", async () => {
    const server = await startProjectServer();
    const page = (await browser!.newPage()) as MediaEmulationPage;
    try {
      await page.setViewport({ width: 1280, height: 800 });
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await installDetailFetchInterceptor(page, { kind: "hold" });

      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="workspace-loading"]', { timeout: 10_000 });

      const motion = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="workspace-loading"]') as HTMLElement | null;
        const skel = document.querySelector(".ws-skeleton") as HTMLElement | null;
        if (!root || !skel) return null;
        return {
          rootAnim: getComputedStyle(root).animationName,
          skelAfterAnim: getComputedStyle(skel, "::after").animationName,
          skelAfterOpacity: getComputedStyle(skel, "::after").opacity,
        };
      });

      expect(motion).not.toBeNull();
      expect(motion!.rootAnim).toBe("none");
      expect(motion!.skelAfterAnim).toBe("none");
      expect(motion!.skelAfterOpacity).toBe("0");
    } finally {
      await page.close();
    }
  }, 30_000);

  test("surfaces project schema error without crashing Hub and lets user switch to a healthy project", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "wb-e2e-hub-err-"));
    const hubRoot = mkdtempSync(join(tmpdir(), "wb-e2e-hub-root-"));
    tempDirs.push(hubDir, hubRoot);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const legacyRoot = initGitRepoIn(tempDirs);
    mkdirSync(join(legacyRoot, ".workbench"), { recursive: true });
    writeFileSync(
      join(legacyRoot, ".workbench", "project.json"),
      JSON.stringify({
        schemaVersion: 4,
        projectId: "legacy-v4-browser",
        name: "LegacyV4Repo",
        nextNumber: 1,
        privacyMode: "local",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    const healthyRoot = initGitRepoIn(tempDirs);
    await initProject(healthyRoot, { name: "HealthyV6Repo", privacyMode: "local" });
    await createRequirement(healthyRoot, {
      goal: "# REQ-001 正常项目需求\n\n确认从旧版项目切换到正常项目可恢复工作区。",
      criteria: [{ id: "AC-1", description: "验证命令", required: true, command: "echo ok" }],
    });

    registerHubProject(legacyRoot, { name: "LegacyV4Repo", activate: true });
    const { project: healthyEntry } = registerHubProject(healthyRoot, { name: "HealthyV6Repo", activate: false });

    const server = await startWorkbenchServer({ root: hubRoot, port: 0, hubMode: true, writeDiscovery: false });
    servers.push(server);

    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="workspace-load-error"]', { timeout: 10_000 });

      const errState = await page.evaluate(() => ({
        title: document.querySelector(".ws-loading-title")?.textContent ?? "",
        message: document.querySelector('[data-testid="workspace-load-error-message"]')?.textContent ?? "",
        hasInitCard: Boolean(document.querySelector('[data-testid="init-card"]')),
        hasSidebar: Boolean(document.querySelector('[data-testid="hub-sidebar"]')),
      }));
      expect(errState.title).toContain("加载项目状态失败");
      expect(errState.message).toContain("migrate-v6.ts");
      expect(errState.message).toContain("4");
      expect(errState.hasInitCard).toBe(false);
      expect(errState.hasSidebar).toBe(true);

      await clickReady(page, `[data-testid="hub-project-${healthyEntry.id}"]`);
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 10_000 });
    } finally {
      await page.close();
    }
  }, 30_000);
});
