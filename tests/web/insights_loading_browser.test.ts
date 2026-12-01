import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { browserEnv, launchE2eBrowser, closeE2eBrowser, type BrowserInstance } from "./e2e_helpers.ts";

let server: WorkbenchServerHandle | undefined;
let browser: BrowserInstance | null = null;
let directory: string | undefined;
const originalHubDir = process.env.WORKBENCH_HUB_DIR;

beforeAll(async () => {
  expect(browserEnv, "Loading UI verification requires Chromium").not.toBeNull();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "wb-insights-loading-"));
  process.env.WORKBENCH_HUB_DIR = path.join(directory, "hub");
  const root = path.join(directory, "project");
  fs.mkdirSync(root);
  server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false, executor: new HubExecutor({ initialHarnesses: [] }) });
  browser = await launchE2eBrowser();
}, 15_000);

afterAll(async () => {
  await closeE2eBrowser(browser);
  server?.stop();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  if (originalHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = originalHubDir;
});

test("shows an icon before JavaScript, retains it during auth, and transitions insights skeletons to real data", async () => {
  const page = await browser!.newPage() as unknown as Page;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.setViewport({ width: 1280, height: 860 });
  await page.setRequestInterception(true);
  const held = new Map<string, HTTPRequest>();
  const gated = new Set(["/app.js", "/api/auth/status", "/api/hub/insights"]);
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (gated.has(pathname)) held.set(pathname, request);
    else void request.continue();
  });
  const release = async (pathname: string) => {
    if (!held.has(pathname)) {
      await page.waitForRequest((request) => new URL(request.url()).pathname === pathname, { timeout: 3000 });
    }
    gated.delete(pathname);
    const request = held.get(pathname);
    expect(request, `${pathname} must have started`).toBeDefined();
    held.delete(pathname);
    await request!.continue();
  };
  try {
    const navigation = page.goto(`${server!.url}/?view=insights`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-boot svg", { visible: true, timeout: 3000 });
    expect(await page.$("#main-root")).toBeNull();
    expect(await page.$eval(".app-boot-spinner", (el) => getComputedStyle(el).animationName)).toBe("app-boot-spin");
    await release("/app.js");
    await page.waitForFunction(() => document.querySelector(".app-boot")?.getAttribute("aria-label") !== "Workbench", { timeout: 3000 });
    expect(await page.$(".app-boot svg")).not.toBeNull();
    await release("/api/auth/status");
    await navigation;
    await page.waitForSelector('[data-testid="insights-loading"]', { visible: true, timeout: 3000 });
    const loading = await page.$eval('[data-testid="insights-loading"]', (el) => ({
      busy: el.getAttribute("aria-busy"),
      label: el.textContent,
      skeletonAnimated: getComputedStyle(el.querySelector(".ws-skeleton")!, "::after").animationName !== "none",
      skeletonHidden: el.querySelector(".insights-loading-skeleton")?.getAttribute("aria-hidden"),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      hasOverlay: Boolean(el.querySelector(".ws-loading-overlay")),
      hasSpinner: Boolean(el.querySelector('[data-slot="spinner"]')),
    }));
    expect(loading).toEqual({ busy: "true", label: "正在加载…", skeletonAnimated: true, skeletonHidden: "true", overflow: false, hasOverlay: false, hasSpinner: false });
    const statusRect = await page.$eval('[data-testid="insights-loading"] .sr-only', (el) => {
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    expect(statusRect.width).toBeLessThanOrEqual(1);
    expect(statusRect.height).toBeLessThanOrEqual(1);
    expect(await page.$('[data-testid="workspace-loading"]')).toBeNull();
    await page.screenshot({ path: "/tmp/workbench-insights-loading-desktop.png" });

    await page.setViewport({ width: 390, height: 844 });
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    expect(await page.$eval(".insights-loading .ws-skeleton", (el) => getComputedStyle(el, "::after").animationName)).toBe("none");
    expect(await page.$eval('[data-testid="insights-loading"]', (el) => getComputedStyle(el).animationName)).toBe("none");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.$eval(".insights-loading .insights-kpi-grid", (el) => {
      const grid = el.getBoundingClientRect();
      const card = el.querySelector(".insights-kpi-card")!.getBoundingClientRect();
      return card.height > 0 && grid.height >= card.height;
    })).toBe(true);
    await page.screenshot({ path: "/tmp/workbench-insights-loading-mobile.png" });
    await release("/api/hub/insights");
    await page.waitForSelector('[data-testid="insights-kpi-grid"]', { visible: true, timeout: 3000 });
    expect(await page.$('[data-testid="insights-loading"]')).toBeNull();
    expect(await page.$eval(".insights-content", (el) => getComputedStyle(el).animationName)).toBe("none");
    expect(await page.$eval('[data-testid="insights-view"]', (el) => el.textContent)).toContain("当前时间和筛选条件下暂无运行记录");

    gated.add("/api/hub/insights");
    await page.click('[data-testid="insights-days-30"]');
    await page.waitForSelector('[data-testid="insights-loading"]', { visible: true, timeout: 3000 });
    await release("/api/hub/insights");
    await page.waitForSelector('[data-testid="insights-kpi-grid"]', { visible: true, timeout: 3000 });
    await page.setViewport({ width: 1280, height: 860 });
    await page.screenshot({ path: "/tmp/workbench-insights-loaded.png" });
    console.log("Insights loading screenshots: /tmp/workbench-insights-{loading-desktop,loading-mobile,loaded}.png");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 15_000);

test("loads the production insights page without gates and records cold-load timing", async () => {
  const page = await browser!.newPage() as unknown as Page;
  try {
    await page.setCacheEnabled(false);
    await page.setViewport({ width: 1280, height: 860 });
    await page.goto(`${server!.url}/?view=insights`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="insights-kpi-grid"]', { visible: true, timeout: 3000 });
    const sample = await page.evaluate(() => ({
      insightsReadyMs: performance.now(),
      firstContentfulPaintMs: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      assets: performance.getEntriesByType("resource").filter((entry) => /\/(app\.js|styles\.css)$/.test(entry.name)).map((entry) => ({
        name: new URL(entry.name).pathname,
        encodedBytes: (entry as PerformanceResourceTiming).encodedBodySize,
        decodedBytes: (entry as PerformanceResourceTiming).decodedBodySize,
      })),
    }));
    console.log("Local production cold-load sample (not a before/after comparison):", sample);
    expect(await page.$(".topbar svg")).not.toBeNull();
    expect(await page.$('[data-testid="insights-loading"]')).toBeNull();
  } finally {
    await page.close();
  }
}, 10_000);
