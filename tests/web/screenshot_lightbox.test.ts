import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ScreenshotBatch, ScreenshotShot } from "../../src/core/types.ts";
import {
  anchoredScreenshotPan,
  clampScreenshotIndex,
  clampScreenshotPan,
  latestScenarioScreenshotBatch,
  nextScreenshotIndex,
  screenshotBatchSource,
  screenshotPhaseBadge,
} from "../../src/web/components/workspace/screenshotEvidence.ts";

function makeShot(index: number): ScreenshotShot {
  const id = `S-${index}`;
  return {
    id,
    label: `截图 ${index}`,
    urlPath: "/",
    viewport: "1440x900",
    theme: index % 2 === 0 ? "light" : "dark",
    path: `screenshots/shot-${id}.png`,
    sha256: `sha-${index}`,
    sizeBytes: 10,
  };
}

function makeBatch(
  id: string,
  createdAt: number,
  source: ScreenshotBatch["source"],
  codeSnapshotHash: string,
  shots: ScreenshotShot[],
): ScreenshotBatch {
  return {
    id,
    createdAt,
    trigger: "agent_attach",
    actor: "agent",
    specHash: "spec-hash",
    codeSnapshotHash,
    status: shots.length > 0 ? "captured" : "skipped",
    skipReason: shots.length > 0 ? null : "未采集到任何截图",
    source,
    shots,
    durationMs: 12,
  };
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(import.meta.dir, "../../", relativePath), "utf8");
}

describe("nextScreenshotIndex 循环索引", () => {
  test("中间向前/向后移动", () => {
    expect(nextScreenshotIndex(1, 4, 1)).toBe(2);
    expect(nextScreenshotIndex(2, 4, -1)).toBe(1);
  });

  test("首张向前回到末张，末张向后回到首张", () => {
    expect(nextScreenshotIndex(0, 4, -1)).toBe(3);
    expect(nextScreenshotIndex(3, 4, 1)).toBe(0);
  });

  test("单张、空数组与越界索引都不会崩溃", () => {
    expect(nextScreenshotIndex(0, 1, 1)).toBe(0);
    expect(nextScreenshotIndex(5, 0, 1)).toBe(0);
    expect(nextScreenshotIndex(-1, 4, -1)).toBe(2);
    expect(nextScreenshotIndex(1, 4, 9)).toBe(2);
  });
});

describe("clampScreenshotIndex 越界收敛", () => {
  test("负数归零、超界收敛到末张", () => {
    expect(clampScreenshotIndex(-3, 4)).toBe(0);
    expect(clampScreenshotIndex(9, 4)).toBe(3);
  });

  test("空数组返回 0", () => {
    expect(clampScreenshotIndex(2, 0)).toBe(0);
  });
});

describe("anchoredScreenshotPan 光标锚点缩放", () => {
  const anchor = { x: 200, y: -120 };

  /** 缩放后指针下的图像内容应仍位于 anchor 处。 */
  function anchoredPoint(pan: { x: number; y: number }, fromScale: number, toScale: number) {
    const result = anchoredScreenshotPan(pan, fromScale, toScale, anchor);
    const ratio = toScale / fromScale;
    return {
      result,
      screenX: result.x + ratio * (anchor.x - pan.x),
      screenY: result.y + ratio * (anchor.y - pan.y),
    };
  }

  test("从 1× 缩小到 0.8× 时指针下的内容保持不动", () => {
    const { result, screenX, screenY } = anchoredPoint({ x: 0, y: 0 }, 1, 0.8);
    expect(result.x).toBeCloseTo(40, 6);
    expect(result.y).toBeCloseTo(-24, 6);
    expect(screenX).toBeCloseTo(anchor.x, 6);
    expect(screenY).toBeCloseTo(anchor.y, 6);
  });

  test("跨越 1×（1.25× → 1×）时仍沿用光标锚点，不强制居中", () => {
    const { result, screenX, screenY } = anchoredPoint({ x: -60, y: 90 }, 1.25, 1);
    expect(result.x).not.toBe(0);
    expect(result.y).not.toBe(0);
    expect(screenX).toBeCloseTo(anchor.x, 6);
    expect(screenY).toBeCloseTo(anchor.y, 6);
  });

  test("继续缩小到 1× 以下（0.8× → 0.5×）时锚点依然有效", () => {
    const { result, screenX, screenY } = anchoredPoint({ x: 40, y: -24 }, 0.8, 0.5);
    expect(result.x).toBeCloseTo(100, 6);
    expect(result.y).toBeCloseTo(-60, 6);
    expect(screenX).toBeCloseTo(anchor.x, 6);
    expect(screenY).toBeCloseTo(anchor.y, 6);
  });
});

describe("clampScreenshotPan 可见边界", () => {
  const bounds = {
    boxWidth: 640,
    boxHeight: 360,
    stageWidth: 1000,
    stageHeight: 700,
    visibleMargin: 24,
  };

  test("低于 1× 时的锚点平移不会被归零，只有完全拖出视口才会收敛", () => {
    expect(clampScreenshotPan({ x: 120, y: -80 }, bounds)).toEqual({ x: 120, y: -80 });
    expect(clampScreenshotPan({ x: 9999, y: -9999 }, bounds)).toEqual({ x: 796, y: -506 });
  });
});

describe("latestScenarioScreenshotBatch 批次选择", () => {
  test("优先选择与当前代码快照匹配的最新场景批次", () => {
    const olderMatch = makeBatch("SB-match-old", 100, "scenario", "hash-current", [makeShot(1)]);
    const newerMatch = makeBatch("SB-match-new", 300, "scenario", "hash-current", [makeShot(2)]);
    const staleScenario = makeBatch("SB-stale", 500, "scenario", "hash-old", [makeShot(3)]);
    const matrix = makeBatch("SB-matrix", 600, "matrix", "hash-current", [makeShot(4)]);

    expect(
      latestScenarioScreenshotBatch([olderMatch, staleScenario, newerMatch, matrix], "hash-current")?.id,
    ).toBe("SB-match-new");
  });

  test("没有快照匹配时回退到最新场景批次，并忽略矩阵批次与空批次", () => {
    const older = makeBatch("SB-old", 100, "scenario", "hash-old", [makeShot(1)]);
    const newer = makeBatch("SB-new", 300, "scenario", "hash-old", [makeShot(2)]);
    const empty = makeBatch("SB-empty", 900, "scenario", "hash-old", []);
    const matrix = makeBatch("SB-matrix", 950, "matrix", "hash-current", [makeShot(3)]);

    expect(latestScenarioScreenshotBatch([older, newer, empty, matrix], "hash-current")?.id).toBe("SB-new");
    expect(latestScenarioScreenshotBatch([empty, matrix], "hash-current")).toBeNull();
    expect(latestScenarioScreenshotBatch(undefined, "hash-current")).toBeNull();
  });
});

describe("截图来源与阶段文案", () => {
  test("缺失 source 的历史批次按通用巡检展示", () => {
    const legacy = makeBatch("SB-legacy", 1, undefined, "hash", [makeShot(1)]);
    expect(screenshotBatchSource(legacy)).toBe("matrix");
    expect(screenshotBatchSource(makeBatch("SB-scenario", 1, "scenario", "hash", [makeShot(1)]))).toBe(
      "scenario",
    );
  });

  test("阶段文案按界面语言本地化", () => {
    expect(screenshotPhaseBadge("zh-CN", "before")).toBe("改动前");
    expect(screenshotPhaseBadge("zh-CN", "after")).toBe("改动后");
    expect(screenshotPhaseBadge("en", "state")).toBe("Runtime state");
    expect(screenshotPhaseBadge("zh-CN", undefined)).toBeNull();
  });
});

describe("两处入口接入共享全屏灯箱的源码契约", () => {
  const acceptance = readSource("src/web/components/workspace/AcceptanceSummaryPanel.tsx");
  const section = readSource("src/web/components/workspace/ScreenshotEvidenceSection.tsx");
  const lightbox = readSource("src/web/components/workspace/ScreenshotLightbox.tsx");

  test("验收摘要截图缩略图不再新开标签页", () => {
    const start = acceptance.indexOf('data-testid="acceptance-screenshots-card"');
    const end = acceptance.indexOf('data-testid="acceptance-preview-status"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const screenshotCard = acceptance.slice(start, end);
    expect(screenshotCard).not.toContain('target="_blank"');
    expect(screenshotCard).toContain("cursor-zoom-in");
  });

  test("验收摘要与验证页签都渲染共享 ScreenshotLightbox", () => {
    expect(acceptance).toContain('import { ScreenshotLightbox } from "./ScreenshotLightbox.tsx";');
    expect(acceptance).toContain("<ScreenshotLightbox");
    expect(section).toContain('import { ScreenshotLightbox } from "./ScreenshotLightbox.tsx";');
    expect(section).toContain("<ScreenshotLightbox");
    expect(section).not.toContain("ModalShell");
  });

  test("灯箱使用全屏 Dialog 原语并包含胶片条", () => {
    expect(lightbox).toContain("DialogPrimitive.Popup");
    expect(lightbox).toContain("DialogPrimitive.Portal");
    expect(lightbox).toContain('data-testid="screenshot-lightbox-filmstrip"');
    expect(lightbox).toContain('data-testid="screenshot-lightbox-close"');
    expect(lightbox).not.toContain("ModalShell");
  });

  test("灯箱在完整倍率范围沿用光标锚点，1× 以下不强制居中", () => {
    expect(lightbox).toContain("anchoredScreenshotPan(pan, scale, clamped, anchorPoint)");
    expect(lightbox).not.toContain("nextScale <= 1");
    expect(lightbox).not.toContain("clamped <= 1");
  });
});
