import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  authorizeFastTrack,
  createRequirement,
  initProject,
  recordVerification,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { attachRequirementScreenshots } from "../../src/core/screenshots.ts";
import type { VerificationRecord } from "../../src/core/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import {
  type BrowserInstance,
  clickReady,
  closeE2eBrowser,
  cleanupE2eResources,
  HAS_BROWSER,
  initGitRepoIn,
  launchE2eBrowser,
} from "./e2e_helpers.ts";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lw7sNwAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

beforeAll(async () => {
  browser = await launchE2eBrowser();
}, 20_000);

afterEach(() => {
  cleanupE2eResources(servers, tempDirs, origHubDir);
});

afterAll(async () => {
  await closeE2eBrowser(browser);
}, 15_000);

const suite = HAS_BROWSER ? describe : describe.skip;

function verificationRecord(specHash: string, codeSnapshotHash: string): VerificationRecord {
  const now = Date.now();
  return {
    id: `VER-${now}`,
    command: "true",
    cwd: ".",
    criterionIds: ["AC-1"],
    specHash,
    codeSnapshotHash,
    exitCode: 0,
    timedOut: false,
    durationMs: 8,
    startedAt: now - 8,
    endedAt: now,
    passed: true,
    outputPath: "evidence/verify-lightbox.log",
    outputPreview: "ok",
    truncated: false,
  };
}

async function clickLightboxBlankArea(page: Awaited<ReturnType<BrowserInstance["newPage"]>>) {
  const rect = await page.evaluate(() => {
    const element = document.querySelector('[data-testid="screenshot-lightbox-stage"]');
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, width: box.width, height: box.height };
  });
  if (!rect) throw new Error("截图灯箱 stage 不存在");
  expect(rect.width).toBeGreaterThan(40);
  expect(rect.height).toBeGreaterThan(40);
  await page.mouse.move(rect.left + 12, rect.top + 12);
  await page.mouse.down();
  await page.mouse.up();
}

async function waitForCounter(
  page: Awaited<ReturnType<BrowserInstance["newPage"]>>,
  text: string,
): Promise<void> {
  await page.waitForFunction(
    (needle: string) => (document.querySelector('[data-testid="screenshot-lightbox"]')?.textContent ?? "").includes(needle),
    { timeout: 5000 },
    text,
  );
}

suite("REQ-052 验收摘要与验证页签共享全屏截图灯箱（真实 Chromium）", () => {
  test("缩略图在工作台内打开全屏灯箱，支持循环切换、胶片条、Esc/空白/关闭按钮关闭与焦点回归", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-lightbox-hub-"));
    tempDirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const repo = initGitRepoIn(tempDirs);
    await initProject(repo, { name: "LightboxDemo", privacyMode: "local" });
    const snapshot = await observeGitSnapshot(repo);
    if (!snapshot) throw new Error("缺少 Git 快照");

    const created = await createRequirement(repo, {
      goal: "验证验收摘要截图的沉浸式灯箱查看",
      criteria: [{ id: "AC-1", description: "定向验证通过", required: true, command: "true" }],
      track: "fast_track",
      uiRelated: true,
      currentCodeSnapshotHash: snapshot.fingerprint,
    });
    const reqId = created.state.id;
    await authorizeFastTrack(repo, reqId, {
      baseline: snapshot,
      currentCodeSnapshotHash: snapshot.fingerprint,
    });

    const labels = Array.from({ length: 6 }, (_, index) => `场景截图 ${index + 1}`);
    const attached = await attachRequirementScreenshots(repo, reqId, {
      trigger: "agent_attach",
      actor: "human",
      currentCodeSnapshotHash: snapshot.fingerprint,
      shots: labels.map((label, index) => ({
        bytes: PNG_BYTES,
        label,
        description: `第 ${index + 1} 张截图说明`,
        phase: index % 2 === 0 ? ("before" as const) : ("after" as const),
        viewport: "1440x900",
        theme: index % 2 === 0 ? ("light" as const) : ("dark" as const),
        criterionIds: ["AC-1"],
      })),
    });
    const shots = attached.batch?.shots ?? [];
    expect(shots).toHaveLength(6);

    await recordVerification(repo, reqId, {
      record: verificationRecord(created.state.specHash, snapshot.fingerprint),
      rawLog: "ok",
      currentCodeSnapshotHash: snapshot.fingerprint,
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, hostname: "127.0.0.1" });
    servers.push(server);

    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on("pageerror", (error: Error) => pageErrors.push(error.message));
      let popupCount = 0;
      page.on("popup", () => {
        popupCount += 1;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await clickReady(page, `[data-testid="req-row-${reqId}"]`, 8000);
      await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8000 });
      await clickReady(page, '[data-testid="tab-changes"]', 5000);
      await page.waitForSelector('[data-testid="acceptance-screenshots-card"]', { timeout: 8000 });

      const thumbnails = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            '[data-testid="acceptance-screenshots-card"] button[data-testid^="acceptance-screenshot-"]',
          ),
        ).map((element) => ({
          tag: element.tagName.toLowerCase(),
          testId: element.getAttribute("data-testid"),
          hasBlankTarget: element.getAttribute("target") === "_blank",
        })),
      );
      expect(thumbnails).toHaveLength(4);
      expect(thumbnails.every((item) => item.tag === "button")).toBe(true);
      expect(thumbnails.some((item) => item.hasBlankTarget)).toBe(false);

      const firstThumb = `[data-testid="acceptance-screenshot-${shots[0]!.id}"]`;
      const urlBefore = page.url();
      await clickReady(page, firstThumb, 5000);
      await page.waitForSelector('[data-testid="screenshot-lightbox"]', { timeout: 5000 });
      expect(page.url()).toBe(urlBefore);
      expect(popupCount).toBe(0);

      const layout = await page.evaluate(() => {
        const element = document.querySelector('[data-testid="screenshot-lightbox"]') as HTMLElement | null;
        if (!element) return null;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          position: style.position,
          width: rect.width,
          height: rect.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          text: element.textContent ?? "",
        };
      });
      expect(layout).not.toBeNull();
      expect(layout!.position).toBe("fixed");
      expect(Math.abs(layout!.width - layout!.viewportWidth)).toBeLessThanOrEqual(2);
      expect(Math.abs(layout!.height - layout!.viewportHeight)).toBeLessThanOrEqual(2);
      expect(layout!.text).toContain(labels[0]!);
      expect(layout!.text).toContain("1/6");
      expect(layout!.text).toContain("1440x900");
      expect(layout!.text).toContain("需求场景截图");
      expect(layout!.text).toContain("改动前");
      expect(layout!.text).toContain("第 1 张截图说明");
      expect(layout!.text).toContain("AC-1");

      const filmstrip = await page.evaluate(() => {
        const items = Array.from(
          document.querySelectorAll('[data-testid="screenshot-lightbox-filmstrip"] [data-testid^="screenshot-lightbox-thumb-"]'),
        );
        return {
          count: items.length,
          current: items.filter((item) => item.getAttribute("aria-current") === "true").length,
        };
      });
      expect(filmstrip).toEqual({ count: 6, current: 1 });

      // 点击图片本身不会关闭灯箱。
      await page.waitForFunction(
        () => {
          const image = document.querySelector('[data-testid="screenshot-lightbox-image"]');
          if (!image) return false;
          const rect = image.getBoundingClientRect();
          return rect.width > 10 && rect.height > 10;
        },
        { timeout: 5000 },
      );
      const imageCenter = await page.evaluate(() => {
        const image = document.querySelector('[data-testid="screenshot-lightbox-image"]');
        if (!image) return null;
        const rect = image.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      expect(imageCenter).not.toBeNull();
      await page.mouse.move(imageCenter!.x, imageCenter!.y);
      await page.mouse.down();
      await page.mouse.up();
      await page.waitForSelector('[data-testid="screenshot-lightbox"]', { timeout: 2000 });

      // 缩放、旋转、重置与双击切换都只作用于渲染层，并实时反映在工具条。
      const imageTransform = () =>
        page.evaluate(
          () => (document.querySelector('[data-testid="screenshot-lightbox-image"]') as HTMLElement | null)?.style.transform ?? "",
        );
      const zoomLabel = () =>
        page.evaluate(
          () => document.querySelector('[data-testid="screenshot-lightbox-zoom"]')?.textContent?.trim() ?? "",
        );
      await clickReady(page, '[data-testid="screenshot-lightbox-zoom-in"]', 3000);
      await waitForCounter(page, "125%");
      expect(await zoomLabel()).toBe("125%");
      await clickReady(page, '[data-testid="screenshot-lightbox-reset"]', 3000);
      await waitForCounter(page, "100%");
      await clickReady(page, '[data-testid="screenshot-lightbox-rotate-cw"]', 3000);
      expect(await imageTransform()).toContain("rotate(90deg)");
      await page.evaluate(() => {
        document
          .querySelector('[data-testid="screenshot-lightbox"]')
          ?.dispatchEvent(new KeyboardEvent("keydown", { key: "r", shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(await imageTransform()).toContain("rotate(0deg)");
      await page.evaluate(() => {
        const image = document.querySelector('[data-testid="screenshot-lightbox-image"]');
        image?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      await waitForCounter(page, "200%");
      await page.evaluate(() => {
        const image = document.querySelector('[data-testid="screenshot-lightbox-image"]');
        image?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      await waitForCounter(page, "100%");


      // 下一张按钮、方向键与胶片条共同覆盖整批循环浏览。
      await clickReady(page, '[data-testid="screenshot-lightbox-next"]', 3000);
      await waitForCounter(page, "2/6");
      await page.keyboard.press("ArrowRight");
      await waitForCounter(page, "3/6");
      await page.keyboard.press("ArrowLeft");
      await waitForCounter(page, "2/6");
      await clickReady(page, `[data-testid="screenshot-lightbox-thumb-${shots[5]!.id}"]`, 3000);
      await waitForCounter(page, "6/6");
      await page.keyboard.press("ArrowRight");
      await waitForCounter(page, "1/6");
      await page.keyboard.press("ArrowLeft");
      await waitForCounter(page, "6/6");

      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="screenshot-lightbox"]'), {
        timeout: 5000,
      });
      expect(await page.evaluate(() => Boolean(document.querySelector('[data-testid="acceptance-summary-panel"]')))).toBe(
        true,
      );
      const focusedAfterEscape = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
      expect(focusedAfterEscape).toBe(`acceptance-screenshot-${shots[0]!.id}`);

      // 点击图片四周的空白区域关闭。
      await clickReady(page, firstThumb, 5000);
      await page.waitForSelector('[data-testid="screenshot-lightbox"]', { timeout: 5000 });
      await clickLightboxBlankArea(page);
      await page.waitForFunction(() => !document.querySelector('[data-testid="screenshot-lightbox"]'), {
        timeout: 5000,
      });

      // 关闭按钮关闭。
      await clickReady(page, firstThumb, 5000);
      await page.waitForSelector('[data-testid="screenshot-lightbox"]', { timeout: 5000 });
      await clickReady(page, '[data-testid="screenshot-lightbox-close"]', 3000);
      await page.waitForFunction(() => !document.querySelector('[data-testid="screenshot-lightbox"]'), {
        timeout: 5000,
      });

      // “验证与截图”页签复用同一款灯箱，Esc 关闭后焦点回到该缩略图。
      const sectionThumb = `[data-testid="shot-${shots[2]!.id}"]`;
      await clickReady(page, sectionThumb, 8000);
      await page.waitForSelector('[data-testid="screenshot-lightbox"]', { timeout: 5000 });
      await waitForCounter(page, "3/6");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="screenshot-lightbox"]'), {
        timeout: 5000,
      });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null)).toBe(
        `shot-${shots[2]!.id}`,
      );

      expect(pageErrors).toEqual([]);
      // 确保没有误触发浏览器页面缩放或外跳。
      expect(popupCount).toBe(0);
    } finally {
      await page.close();
    }
  }, 60_000);
});
