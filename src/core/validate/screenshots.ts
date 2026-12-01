import type { ScreenshotTrigger, ScreenshotBatchStatus, ScreenshotSource, ScreenshotPhase, ScreenshotSkipReasonCode, ScreenshotShot, ScreenshotBatch } from "../types/evidence.ts";
import { isRecord, assertSafeExtensionKeys, isSafeText, SHA256_RE, isSafeInt, TOKEN_ID_RE } from "./primitives.ts";
import { WorkbenchError } from "../errors.ts";
import { MAX_SCREENSHOT_BYTES, MAX_CRITERIA, MAX_SCREENSHOTS_PER_BATCH, MAX_SCREENSHOT_BATCHES } from "../types/shared.ts";

const SCREENSHOT_SHOT_ID_RE = /^S-[A-Za-z0-9-]{1,64}$/;

const SCREENSHOT_BATCH_ID_RE = /^SB-[A-Za-z0-9-]{1,64}$/;

const SCREENSHOT_PATH_RE = /^screenshots\/shot-S-[A-Za-z0-9-]{1,64}\.png$/;

const SCREENSHOT_VIEWPORT_RE = /^\d{1,5}x\d{1,5}$/;

const SCREENSHOT_TRIGGERS: ScreenshotTrigger[] = ["auto_submit", "manual", "agent_attach", "auto_collect"];

const SCREENSHOT_STATUSES: ScreenshotBatchStatus[] = ["captured", "partial", "skipped"];

const SCREENSHOT_SOURCES: ScreenshotSource[] = ["scenario", "matrix"];

const SCREENSHOT_PHASES: ScreenshotPhase[] = ["before", "after", "state"];

const SCREENSHOT_SKIP_REASON_CODES: ScreenshotSkipReasonCode[] = [
  "browser_missing",
  "chrome_path_missing",
  "puppeteer_path_missing",
  "server_unavailable",
  "browser_launch_failed",
  "no_shots",
];

export function validateScreenshotShot(raw: unknown): ScreenshotShot {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "截图记录必须是对象");
  assertSafeExtensionKeys(raw, "screenshot");
  if (
    typeof raw.id !== "string" ||
    !SCREENSHOT_SHOT_ID_RE.test(raw.id) ||
    !isSafeText(raw.label, 300) ||
    !isSafeText(raw.urlPath, 4096) ||
    !SCREENSHOT_VIEWPORT_RE.test(String(raw.viewport)) ||
    (raw.theme !== "light" && raw.theme !== "dark") ||
    typeof raw.path !== "string" ||
    !SCREENSHOT_PATH_RE.test(raw.path) ||
    raw.path !== `screenshots/shot-${raw.id}.png` ||
    typeof raw.sha256 !== "string" ||
    !SHA256_RE.test(raw.sha256) ||
    !isSafeInt(raw.sizeBytes, 0) ||
    raw.sizeBytes > MAX_SCREENSHOT_BYTES
  ) {
    throw new WorkbenchError("corrupt_record", "截图记录字段损坏");
  }
  if (raw.description !== undefined) {
    if (
      typeof raw.description !== "string" ||
      !isSafeText(raw.description, 2000, true) ||
      Array.from(raw.description).length > 500
    ) {
      throw new WorkbenchError("corrupt_record", "截图场景说明无效或超过 500 字符");
    }
  }
  if (raw.phase !== undefined && !SCREENSHOT_PHASES.includes(raw.phase as ScreenshotPhase)) {
    throw new WorkbenchError("corrupt_record", "截图阶段标记无效");
  }
  if (raw.criterionIds !== undefined) {
    if (
      !Array.isArray(raw.criterionIds) ||
      raw.criterionIds.length > MAX_CRITERIA ||
      raw.criterionIds.some((item) => typeof item !== "string" || !TOKEN_ID_RE.test(item))
    ) {
      throw new WorkbenchError("corrupt_record", "截图关联验收条件无效");
    }
  }
  return raw as unknown as ScreenshotShot;
}

export function validateScreenshotBatch(raw: unknown): ScreenshotBatch {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "截图批次必须是对象");
  assertSafeExtensionKeys(raw, "screenshotBatch");
  if (
    raw.reasonCode !== undefined &&
    raw.reasonCode !== null &&
    !SCREENSHOT_SKIP_REASON_CODES.includes(raw.reasonCode as ScreenshotSkipReasonCode)
  ) {
    throw new WorkbenchError("corrupt_record", "截图跳过原因码无效");
  }
  if (raw.source !== undefined && !SCREENSHOT_SOURCES.includes(raw.source as ScreenshotSource)) {
    throw new WorkbenchError("corrupt_record", "截图批次来源无效");
  }
  if (
    typeof raw.id !== "string" ||
    !SCREENSHOT_BATCH_ID_RE.test(raw.id) ||
    !isSafeInt(raw.createdAt, 0) ||
    !SCREENSHOT_TRIGGERS.includes(raw.trigger as ScreenshotTrigger) ||
    (raw.actor !== "agent" && raw.actor !== "human" && raw.actor !== "system") ||
    typeof raw.specHash !== "string" ||
    !SHA256_RE.test(raw.specHash) ||
    typeof raw.codeSnapshotHash !== "string" ||
    !SHA256_RE.test(raw.codeSnapshotHash) ||
    !SCREENSHOT_STATUSES.includes(raw.status as ScreenshotBatchStatus) ||
    (raw.skipReason !== null && !isSafeText(raw.skipReason, 4000, true)) ||
    !Array.isArray(raw.shots) ||
    raw.shots.length > MAX_SCREENSHOTS_PER_BATCH ||
    (raw.status === "captured" && raw.shots.length === 0) ||
    !isSafeInt(raw.durationMs, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "截图批次字段损坏");
  }
  const seen = new Set<string>();
  for (const shot of raw.shots) {
    const validated = validateScreenshotShot(shot);
    if (seen.has(validated.id)) {
      throw new WorkbenchError("corrupt_record", "截图批次包含重复的截图 ID");
    }
    seen.add(validated.id);
  }
  return raw as unknown as ScreenshotBatch;
}

export function validateScreenshotBatches(raw: unknown): ScreenshotBatch[] {
  if (!Array.isArray(raw) || raw.length > MAX_SCREENSHOT_BATCHES) {
    throw new WorkbenchError("corrupt_record", `截图批次数量不能超过 ${MAX_SCREENSHOT_BATCHES} 批`);
  }
  const seen = new Set<string>();
  const out = raw.map((item) => validateScreenshotBatch(item));
  for (const batch of out) {
    if (seen.has(batch.id)) {
      throw new WorkbenchError("corrupt_record", "截图批次 ID 重复");
    }
    seen.add(batch.id);
  }
  return out;
}
