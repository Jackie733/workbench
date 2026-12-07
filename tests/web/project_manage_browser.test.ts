import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
import { readHubConfig, registerHubProject } from "../../src/hub/registry.ts";
import { clickReady, HAS_BROWSER, useBrowserSuite, type BrowserPage } from "./e2e_helpers.ts";

const env = useBrowserSuite("wb-proj-manage-hub-");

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

const suite = HAS_BROWSER ? describe : describe.skip;

suite("Hub project edit and remove browser E2E", () => {
  test("edits project name/path and removes projects safely without deleting disk files", async () => {
    env.makeTempHub();
    const repoA = env.initGitRepo();
    const repoB = env.initGitRepo();
    const repoC = env.initGitRepo();
    await initProject(repoA, { name: "Alpha Init", privacyMode: "local" });

    const { project: pB } = registerHubProject(repoB, { name: "Beta Uninit", activate: false });
    const { project: pA } = registerHubProject(repoA, { name: "Alpha Init", activate: true });

    const server = await env.startServer({ root: repoA, port: 0, writeDiscovery: false, hubMode: true });

    await env.withPage(async (page, pageErrors) => {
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
    });
  }, 30_000);

  test("reloading the page while /api/hub/state is slow never flashes hub load error or init card", async () => {
    env.makeTempHub();
    const repo = env.initGitRepo();
    await initProject(repo, { name: "Reload Smooth", privacyMode: "local" });
    const { project } = registerHubProject(repo, { name: "Reload Smooth", activate: true });

    const server = await env.startServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true });

    await env.withPage(async (page, pageErrors) => {
      await page.evaluateOnNewDocument(() => {
        const state = {
          hubStateFetchCount: 0,
          abortedHubStateFetchCount: 0,
          errorFlashCount: 0,
          initCardFlashCount: 0,
        };
        (window as unknown as Record<string, unknown>).__wbReloadProbe = state;

        const origFetch = window.fetch.bind(window);
        window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/hub/state")) {
            state.hubStateFetchCount += 1;
            const signal = init?.signal;
            return new Promise<Response>((resolve, reject) => {
              const timer = setTimeout(() => {
                origFetch(input, init).then(resolve, reject);
              }, 120);
              const onAbort = () => {
                clearTimeout(timer);
                state.abortedHubStateFetchCount += 1;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (signal?.aborted) {
                onAbort();
              } else {
                signal?.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
          return origFetch(input, init);
        }) as typeof fetch;

        const checkDom = () => {
          if (document.querySelector('[data-testid="workspace-load-error"]')) {
            state.errorFlashCount += 1;
          }
          if (document.querySelector('[data-testid="init-card"]')) {
            state.initCardFlashCount += 1;
          }
        };
        const observer = new MutationObserver(checkDom);
        observer.observe(document, { childList: true, subtree: true });
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="hub-project-${project.id}"]`, { timeout: 5_000 });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="hub-project-${project.id}"]`, { timeout: 5_000 });

      const probe = await page.evaluate(
        () => (window as unknown as Record<string, {
          hubStateFetchCount: number;
          abortedHubStateFetchCount: number;
          errorFlashCount: number;
          initCardFlashCount: number;
        }>).__wbReloadProbe,
      );

      expect(probe.hubStateFetchCount).toBeGreaterThanOrEqual(2);
      expect(probe.abortedHubStateFetchCount).toBeGreaterThanOrEqual(1);
      expect(probe.errorFlashCount).toBe(0);
      expect(probe.initCardFlashCount).toBe(0);
      expect(pageErrors).toEqual([]);
    });
  }, 30_000);
});
