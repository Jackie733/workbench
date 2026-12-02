import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
import { readHubConfig, registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  type BrowserPage,
  cleanupE2eResources,
  clickReady,
  closeE2eBrowser,
  HAS_BROWSER,
  initGitRepoIn,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

async function replaceInputValue(page: BrowserPage, selector: string, nextValue: string): Promise<void> {
  await page.waitForSelector(selector, { timeout: 5_000 });
  await page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLInputElement | null;
    if (!el) throw new Error(`Missing input: ${sel}`);
    el.focus();
    el.select();
  }, selector);
  await page.keyboard.press("Backspace");
  await page.type(selector, nextValue);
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

suite("Hub project edit and remove browser E2E", () => {
  test("edits project name/path and removes projects safely without deleting disk files", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-proj-manage-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repoA = initGitRepoIn(tempDirs);
    const repoB = initGitRepoIn(tempDirs);
    const repoC = initGitRepoIn(tempDirs);
    await initProject(repoA, { name: "Alpha Init", privacyMode: "local" });

    const { project: pB } = registerHubProject(repoB, { name: "Beta Uninit", activate: false });
    const { project: pA } = registerHubProject(repoA, { name: "Alpha Init", activate: true });

    const server = await startWorkbenchServer({ root: repoA, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);

    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    try {
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="hub-project-${pA.id}"]`, { timeout: 5_000 });
      await page.waitForSelector(`[data-testid="hub-project-${pB.id}"]`, { timeout: 5_000 });

      // 1. Opening inactive project menu & edit modal must NOT switch active project
      await clickReady(page, `[data-testid="project-menu-${pB.id}"]`);
      await clickReady(page, `[data-testid="edit-project-${pB.id}"]`);
      await page.waitForSelector('[data-testid="edit-project-modal"]', { timeout: 5_000 });
      expect(
        await page.evaluate((id: string) =>
          document.querySelector(`[data-testid="hub-project-${id}"]`)?.classList.contains("active"),
        pA.id),
      ).toBe(true);

      // 2. Edit inactive project's name and directory path
      await replaceInputValue(page, '[data-testid="edit-project-name"]', "Beta Updated");
      await replaceInputValue(page, '[data-testid="edit-project-path"]', repoC);
      await clickReady(page, '[data-testid="submit-edit-project-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="edit-project-modal"]'), { timeout: 5_000 });

      await page.waitForFunction(
        (id: unknown) => document.querySelector(`[data-testid="hub-project-${String(id)}"] .sb-item-name`)?.textContent === "Beta Updated",
        { timeout: 5_000 },
        pB.id,
      );
      const updatedB = readHubConfig().projects.find((p) => p.id === pB.id);
      expect(updatedB?.name).toBe("Beta Updated");
      expect(updatedB?.root).toBe(fs.realpathSync(repoC));

      // 3. Edit active project's name and verify sidebar, hub.json, and .workbench/project.json
      await clickReady(page, `[data-testid="project-menu-${pA.id}"]`);
      await clickReady(page, `[data-testid="edit-project-${pA.id}"]`);
      await page.waitForSelector('[data-testid="edit-project-modal"]', { timeout: 5_000 });
      await replaceInputValue(page, '[data-testid="edit-project-name"]', "Alpha Renamed");
      await clickReady(page, '[data-testid="submit-edit-project-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="edit-project-modal"]'), { timeout: 5_000 });

      await page.waitForFunction(
        (id: unknown) =>
          document.querySelector(`[data-testid="hub-project-${String(id)}"] .sb-item-name`)?.textContent === "Alpha Renamed",
        { timeout: 5_000 },
        pA.id,
      );
      expect(readHubConfig().projects.find((p) => p.id === pA.id)?.name).toBe("Alpha Renamed");
      const metaA = JSON.parse(fs.readFileSync(path.join(repoA, ".workbench/project.json"), "utf8")) as { name: string };
      expect(metaA.name).toBe("Alpha Renamed");

      // 4. Open remove confirmation dialog -> Cancel keeps project
      await clickReady(page, `[data-testid="project-menu-${pA.id}"]`);
      await clickReady(page, `[data-testid="delete-project-${pA.id}"]`);
      await page.waitForSelector('[data-testid="remove-project-dialog"]', { timeout: 5_000 });
      await clickReady(page, '[data-testid="remove-project-cancel-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="remove-project-dialog"]'), { timeout: 5_000 });
      expect(readHubConfig().projects.some((p) => p.id === pA.id)).toBe(true);

      // 5. Confirm removing active project switches cleanly to remaining project and preserves disk files
      await clickReady(page, `[data-testid="project-menu-${pA.id}"]`);
      await clickReady(page, `[data-testid="delete-project-${pA.id}"]`);
      await page.waitForSelector('[data-testid="remove-project-dialog"]', { timeout: 5_000 });
      await clickReady(page, '[data-testid="remove-project-confirm-btn"]');
      await page.waitForFunction(
        (removedId: unknown, remainingId: unknown) =>
          !document.querySelector('[data-testid="remove-project-dialog"]') &&
          !document.querySelector(`[data-testid="hub-project-${String(removedId)}"]`) &&
          Boolean(document.querySelector(`[data-testid="hub-project-${String(remainingId)}"]`)?.classList.contains("active")),
        { timeout: 5_000 },
        pA.id,
        pB.id,
      );
      expect(readHubConfig().projects.map((p) => p.id)).toEqual([pB.id]);
      expect(fs.existsSync(path.join(repoA, "calc.ts"))).toBe(true);
      expect(fs.existsSync(path.join(repoA, ".workbench/project.json"))).toBe(true);

      // 6. Confirm removing the last project renders EmptyHubCard and leaves 0 projects in hub.json
      await clickReady(page, `[data-testid="project-menu-${pB.id}"]`);
      await clickReady(page, `[data-testid="delete-project-${pB.id}"]`);
      await page.waitForSelector('[data-testid="remove-project-dialog"]', { timeout: 5_000 });
      await clickReady(page, '[data-testid="remove-project-confirm-btn"]');
      await page.waitForSelector('[data-testid="empty-hub-card"]', { timeout: 5_000 });
      expect(readHubConfig().projects).toEqual([]);
      expect(fs.existsSync(path.join(repoC, "calc.ts"))).toBe(true);

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
