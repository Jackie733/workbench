import type { ScreenshotBatch, ScreenshotPhase, ScreenshotShot } from "../../../core/types.ts";
import { t, type MessageKey } from "../../i18n.ts";

export const SCREENSHOT_PHASE_KEYS: Record<ScreenshotPhase, MessageKey> = {
  before: "shot.phase.before",
  after: "shot.phase.after",
  state: "shot.phase.state",
};

export function screenshotBatchSource(batch: ScreenshotBatch): "scenario" | "matrix" {
  return batch.source === "scenario" ? "scenario" : "matrix";
}

export function latestScenarioScreenshotBatch(
  batches: ScreenshotBatch[] | undefined,
  currentCodeSnapshotHash: string | null | undefined,
): ScreenshotBatch | null {
  const scenarios = (batches ?? []).filter(
    (batch) => screenshotBatchSource(batch) === "scenario" && batch.shots.length > 0,
  );
  const matching = currentCodeSnapshotHash
    ? scenarios.filter((batch) => batch.codeSnapshotHash === currentCodeSnapshotHash)
    : [];
  const pool = matching.length > 0 ? matching : scenarios;
  return pool.length > 0
    ? pool.reduce((latest, batch) => (batch.createdAt > latest.createdAt ? batch : latest))
    : null;
}

export function screenshotPhaseBadge(language: "zh-CN" | "en", phase: ScreenshotShot["phase"]): string | null {
  return phase ? t(language, SCREENSHOT_PHASE_KEYS[phase]) : null;
}

export function nextScreenshotIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return (((index + delta) % length) + length) % length;
}

export function clampScreenshotIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

export interface ScreenshotPoint {
  x: number;
  y: number;
}

/**
 * 计算以光标为锚点缩放后的平移量。
 * 比值始终按 fromScale → toScale 计算，因此跨越 1× 或缩小到 1× 以下时锚点同样保持不动。
 */
export function anchoredScreenshotPan(
  pan: ScreenshotPoint,
  fromScale: number,
  toScale: number,
  anchor: ScreenshotPoint | null,
): ScreenshotPoint {
  const ratio = toScale / fromScale;
  if (!anchor) {
    return { x: pan.x * ratio, y: pan.y * ratio };
  }
  return {
    x: anchor.x + (pan.x - anchor.x) * ratio,
    y: anchor.y + (pan.y - anchor.y) * ratio,
  };
}

/** 约束平移范围：任何倍率下都至少保留一部分图像在视口内。 */
export function clampScreenshotPan(
  pan: ScreenshotPoint,
  bounds: {
    boxWidth: number;
    boxHeight: number;
    stageWidth: number;
    stageHeight: number;
    visibleMargin: number;
  },
): ScreenshotPoint {
  const maxX = Math.max(0, (bounds.boxWidth + bounds.stageWidth) / 2 - bounds.visibleMargin);
  const maxY = Math.max(0, (bounds.boxHeight + bounds.stageHeight) / 2 - bounds.visibleMargin);
  return {
    x: Math.min(Math.max(pan.x, -maxX), maxX),
    y: Math.min(Math.max(pan.y, -maxY), maxY),
  };
}
