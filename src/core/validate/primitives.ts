import { WorkbenchError } from "../errors.ts";

export const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const REQUIREMENT_ID_RE = /^REQ-\d{3,}$/;

export const THREAD_ID_RE = /^thr-[a-z0-9]{6,24}$/;

export const TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const SHA256_RE = /^[a-f0-9]{64}$/;

export const SNAPSHOT_PATH_RE = /^snapshots\/acceptance-[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json$/;

export function isSafeHttpsUrl(raw: unknown, maxBytes = 1024): raw is string {
  if (!isSafeText(raw, maxBytes)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSafeText(value: unknown, maxBytes: number, allowEmpty = false): value is string {
  if (typeof value !== "string") return false;
  if (!allowEmpty && value.trim().length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > maxBytes) return false;
  if (CONTROL_CHARS.test(value) || LONE_SURROGATE.test(value)) return false;
  return true;
}

export function isSafeInt(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

const FORBIDDEN_EXTENSION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Validates object keys on persisted records while allowing forward-compatible
 * optional extension fields (never allowing prototype-pollution keys).
 */
export function assertSafeExtensionKeys(
  obj: Record<string, unknown>,
  label: string,
  errorCode: "corrupt_record" | "invalid_input" = "corrupt_record",
  maxKeyBytes = 128,
): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_EXTENSION_KEYS.has(key) || !isSafeText(key, maxKeyBytes)) {
      throw new WorkbenchError(errorCode, `${label} 包含非法字段名`);
    }
  }
}

export function assertRequirementId(id: string): string {
  if (typeof id !== "string" || !REQUIREMENT_ID_RE.test(id)) {
    throw new WorkbenchError("invalid_input", `无效的需求编号: ${String(id)}`);
  }
  return id;
}

export function assertThreadId(id: string): string {
  if (typeof id !== "string" || !THREAD_ID_RE.test(id)) {
    throw new WorkbenchError("invalid_input", `无效的话题编号: ${String(id)}`);
  }
  return id;
}
