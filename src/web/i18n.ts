import type { StructuredMessageRef } from "../core/errors.ts";
import type { GiteeEnvironmentStatus } from "../core/gitee.ts";
import type { GitHubEnvironmentStatus } from "../core/github.ts";
import { ApiClientError } from "./api_error.ts";
import { zhCN as messagesZhCN } from "./i18n/catalogs/zh-CN.ts";
import { en as messagesEn } from "./i18n/catalogs/en.ts";

export const UI_LANGUAGES = ["zh-CN", "en"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
export const DEFAULT_UI_LANGUAGE: UiLanguage = "zh-CN";
export const UI_LANGUAGE_STORAGE_KEY = "wb-ui-language";

export type MessageParamValue = string | number | UiMessageRef | UiMessageRef[] | undefined | null;
export type MessageParams = Record<string, MessageParamValue>;
export interface UiMessageRef {
  key: string;
  params?: MessageParams;
}

const zhCN = messagesZhCN;

export type MessageKey = keyof typeof zhCN;

const en: Record<MessageKey, string> = messagesEn;

export interface MessageCatalog {
  "zh-CN": Record<MessageKey, string>;
  en: Record<MessageKey, string>;
}

export const CATALOGS: MessageCatalog = { "zh-CN": zhCN, en };

const LOCALES: Record<UiLanguage, string> = { "zh-CN": "zh-CN", en: "en-US" };

export function normalizeUiLanguage(raw: unknown): UiLanguage | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return (UI_LANGUAGES as readonly string[]).includes(trimmed) ? (trimmed as UiLanguage) : undefined;
}

export interface UiLanguageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function safeStorage(): UiLanguageStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStorageItem(key: string, storage: UiLanguageStorage | null = safeStorage()): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorageItem(
  key: string,
  value: string,
  storage: UiLanguageStorage | null = safeStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Removes one stored value. Returns false when storage or removeItem is unavailable. */
export function removeStorageItem(
  key: string,
  storage: UiLanguageStorage | null = safeStorage(),
): boolean {
  if (!storage?.removeItem) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readStoredUiLanguage(storage: UiLanguageStorage | null = safeStorage()): UiLanguage {
  return normalizeUiLanguage(readStorageItem(UI_LANGUAGE_STORAGE_KEY, storage)) ?? DEFAULT_UI_LANGUAGE;
}

export function persistUiLanguage(
  language: UiLanguage,
  storage: UiLanguageStorage | null = safeStorage(),
): boolean {
  return writeStorageItem(UI_LANGUAGE_STORAGE_KEY, language, storage);
}

export function uiLanguageName(language: UiLanguage): string {
  return language === "en" ? "English" : "简体中文";
}

export function hasMessage(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(zhCN, key);
}

function interpolate(template: string, params?: MessageParams, language: UiLanguage = DEFAULT_UI_LANGUAGE): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    if (value === undefined || value === null) return match;
    if (Array.isArray(value)) {
      const sep = language === "en" ? "; " : "；";
      return value
        .map((item) => (hasMessage(item.key) ? t(language, item.key, item.params) : (item.key ?? "")))
        .filter(Boolean)
        .join(sep);
    }
    if (typeof value === "object") {
      return hasMessage(value.key) ? t(language, value.key, value.params) : (value.key ?? match);
    }
    return String(value);
  });
}

export function t(language: UiLanguage, key: MessageKey, params?: MessageParams): string {
  const primary = CATALOGS[language] ?? CATALOGS[DEFAULT_UI_LANGUAGE];
  const template = primary[key] ?? CATALOGS[DEFAULT_UI_LANGUAGE][key] ?? key;
  return interpolate(template, params, language);
}

/** Translates a dynamic message key (e.g. from core validity refs) with readable fallback. */
export function translateRef(
  language: UiLanguage,
  key: string | null | undefined,
  fallback: string,
  params?: MessageParams,
): string {
  if (key && hasMessage(key)) return t(language, key, params);
  return fallback;
}

export function uiMessage(
  language: UiLanguage,
  ref: UiMessageRef | null | undefined,
  fallback: string,
): string {
  if (!ref) return fallback;
  return translateRef(language, ref.key, fallback, ref.params);
}

export function pluralMessage(
  language: UiLanguage,
  count: number,
  oneKey: MessageKey,
  otherKey: MessageKey,
  params?: MessageParams,
): string {
  const key = language === "en" && count === 1 ? oneKey : otherKey;
  return t(language, key, { count: formatNumber(language, count), ...params });
}

const numberFormatCache = new Map<UiLanguage, Intl.NumberFormat>();
const dateTimeFormatCache = new Map<UiLanguage, Intl.DateTimeFormat>();
const relativeTimeFormatCache = new Map<UiLanguage, Intl.RelativeTimeFormat>();

export function formatNumber(language: UiLanguage, value: number): string {
  try {
    let nf = numberFormatCache.get(language);
    if (!nf) {
      nf = new Intl.NumberFormat(LOCALES[language]);
      numberFormatCache.set(language, nf);
    }
    return nf.format(value);
  } catch {
    return String(value);
  }
}

/** Deterministic date-time text, always rendered in the explicit UI locale. */
export function formatDateTime(language: UiLanguage, ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "-";
  try {
    let dtf = dateTimeFormatCache.get(language);
    if (!dtf) {
      dtf = new Intl.DateTimeFormat(LOCALES[language], {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
      dateTimeFormatCache.set(language, dtf);
    }
    return dtf.format(date);
  } catch {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
}

export function formatRelativeTime(language: UiLanguage, ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  try {
    let rtf = relativeTimeFormatCache.get(language);
    if (!rtf) {
      rtf = new Intl.RelativeTimeFormat(LOCALES[language], { numeric: "auto" });
      relativeTimeFormatCache.set(language, rtf);
    }
    if (diffSec < 60) return rtf.format(0, "second");
    if (diffSec < 3600) return rtf.format(-Math.floor(diffSec / 60), "minute");
    if (diffSec < 86400) return rtf.format(-Math.floor(diffSec / 3600), "hour");
    return rtf.format(-Math.floor(diffSec / 86400), "day");
  } catch {
    if (diffSec < 60) return language === "en" ? "just now" : "刚刚";
    if (diffSec < 3600) return language === "en" ? `${Math.floor(diffSec / 60)} min ago` : `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return language === "en" ? `${Math.floor(diffSec / 3600)} hr ago` : `${Math.floor(diffSec / 3600)} 小时前`;
    return language === "en" ? `${Math.floor(diffSec / 86400)} days ago` : `${Math.floor(diffSec / 86400)} 天前`;
  }
}

const ERROR_CODE_KEYS: Record<string, MessageKey> = {
  unauthorized: "error.unauthorized",
  not_found: "error.not_found",
  invalid_input: "error.invalid_input",
  revision_conflict: "error.revision_conflict",
  acceptance_gate_failed: "error.acceptance_gate_failed",
  approval_required: "error.approval_required",
  invalid_transition: "error.invalid_transition",
  execution_failed: "error.execution_failed",
  rate_limited: "error.rate_limited",
  corrupt_record: "error.corrupt_record",
  unsupported_schema: "error.unsupported_schema",
  capability_unsupported: "error.capability_unsupported",
  not_initialized: "error.not_initialized",
  already_initialized: "error.already_initialized",
  invalid_path: "error.invalid_path",
  lock_timeout: "error.lock_timeout",
  request_failed: "error.request_failed",
};

/**
 * Keeps the stable error message key and raw detail separate so already-visible
 * feedback can be re-rendered in the language currently selected by the user.
 */
export interface LocalizedError {
  key: MessageKey | null;
  params?: MessageParams;
  text: string;
}

export function describeClientErrorRef(err: unknown): LocalizedError {
  if (err instanceof ApiClientError) {
    const msgKey = typeof err.details?.messageKey === "string" ? err.details.messageKey : null;
    if (msgKey && hasMessage(msgKey)) {
      const rawParams = err.details?.messageParams;
      const msgParams: MessageParams | undefined =
        rawParams && typeof rawParams === "object"
          ? Object.fromEntries(
              Object.entries(rawParams as Record<string, unknown>).filter(
                ([, v]) => typeof v === "string" || typeof v === "number" || v === null || v === undefined,
              ),
            ) as MessageParams
          : undefined;
      return {
        key: msgKey,
        params: msgParams,
        text: err.message?.trim() ?? "",
      };
    }
    const upstreamCode = err.details?.upstreamErrorCode;
    if (upstreamCode === "gitee_api_http_error") {
      const status = Number(err.details?.upstreamStatus ?? err.details?.httpStatus ?? 0);
      const rawDetail = typeof err.details?.upstreamDetail === "string" ? err.details.upstreamDetail.trim() : "";
      const detail = rawDetail || `HTTP ${status || 500}`;
      if (status > 0) {
        return {
          key: "gitee.apiHttpError",
          params: { status, detail },
          text: detail,
        };
      }
    }
    if (upstreamCode === "gitee_network_error") {
      const detail = typeof err.details?.upstreamDetail === "string" ? err.details.upstreamDetail.trim() : "";
      if (detail) {
        return {
          key: "gitee.networkError",
          params: { detail },
          text: detail,
        };
      }
    }
    if (err.code === "acceptance_gate_failed" && Array.isArray(err.details?.blockerRefs)) {
      const validRefs = (err.details.blockerRefs as unknown[]).filter(
        (r): r is UiMessageRef =>
          Boolean(r) &&
          typeof r === "object" &&
          typeof (r as { key?: unknown }).key === "string" &&
          hasMessage((r as { key: string }).key),
      );
      if (validRefs.length > 0) {
        return {
          key: "accept.errGateBlocked",
          params: { blockers: validRefs },
          text: err.message?.trim() ?? "",
        };
      }
    }
    const baseKey = ERROR_CODE_KEYS[err.code] ?? "error.request_failed";
    const detail = err.message?.trim();
    if (!detail || ERROR_CODE_KEYS_REQUIRING_DETAIL.has(err.code)) {
      return { key: baseKey, text: detail ?? "" };
    }
    return {
      key: "error.withDetail",
      params: { message: { key: baseKey }, detail },
      text: detail,
    };
  }
  if (err instanceof Error && err.message) {
    if (/fetch|network|load failed/i.test(err.message)) {
      return { key: "error.network", text: err.message };
    }
    return { key: null, text: err.message };
  }
  return { key: "toast.operationFailed", text: "" };
}

/** Localizes stable API error codes while keeping server-specific detail readable. */
export function describeClientError(language: UiLanguage, err: unknown): string {
  const ref = describeClientErrorRef(err);
  return ref.key ? t(language, ref.key, ref.params) : ref.text;
}

const ERROR_CODE_KEYS_REQUIRING_DETAIL = new Set(["revision_conflict", "unauthorized"]);

/** Localizes Gitee readiness diagnostics from structured fields while preserving raw upstream errors. */
export function formatGiteeStatusReason(
  language: UiLanguage,
  status: Pick<
    GiteeEnvironmentStatus,
    "tokenConfigured" | "authenticated" | "repo" | "reason" | "reasonCode" | "reasonDetail" | "httpStatus"
  >,
): string {
  if (status.reasonCode === "token_missing" || !status.tokenConfigured) {
    return t(language, "gitee.reasonTokenMissing");
  }
  if (status.reasonCode === "auth_invalid_response") {
    return t(language, "gitee.reasonAuthInvalid");
  }
  if (status.reasonCode === "network_failed") {
    const detail = status.reasonDetail?.trim();
    return detail
      ? t(language, "gitee.reasonNetworkFailedWithDetail", { detail })
      : t(language, "gitee.reasonNetworkFailed");
  }
  if (status.reasonCode === "auth_failed") {
    const detail = status.reasonDetail?.trim();
    if (typeof status.httpStatus === "number" && detail) {
      return t(language, "gitee.reasonAuthHttpFailedWithDetail", { status: status.httpStatus, detail });
    }
    if (detail) {
      return t(language, "gitee.reasonAuthFailedWithDetail", { detail });
    }
    return t(language, "gitee.reasonAuthFailed");
  }
  if (status.reasonCode === "repo_missing" || (status.authenticated && !status.repo)) {
    return t(language, "gitee.reasonRepoMissing");
  }
  if (!status.authenticated) {
    const legacyDetail = status.reasonDetail?.trim() || status.reason?.trim();
    return legacyDetail
      ? t(language, "gitee.reasonAuthFailedWithDetail", { detail: legacyDetail })
      : t(language, "gitee.reasonAuthFailed");
  }
  return status.reason?.trim() || t(language, "gitee.statusNotReady");
}

/** Localizes GitHub CLI readiness diagnostics from structured status fields. */
export function formatGitHubStatusReason(
  language: UiLanguage,
  status: Pick<GitHubEnvironmentStatus, "ghInstalled" | "authenticated" | "repo" | "reason" | "reasonCode" | "reasonDetail">,
): string {
  if (!status.ghInstalled || status.reasonCode === "gh_missing") {
    return t(language, "github.reasonGhMissing");
  }
  if (!status.authenticated || status.reasonCode === "gh_unauthenticated") {
    return t(language, "github.reasonGhUnauthenticated");
  }
  if (!status.repo || status.reasonCode === "repo_missing") {
    return t(language, "github.reasonRepoMissing");
  }
  return status.reasonDetail?.trim() || status.reason || t(language, "gitee.statusNotReady");
}

/** Returns a reactive nested UiMessageRef when the warning key exists in the catalog, falling back to plain text. */
export function resolveWarningParam(
  warning: string,
  ref?: StructuredMessageRef | UiMessageRef | null,
): string | UiMessageRef {
  if (ref && hasMessage(ref.key)) {
    return { key: ref.key, ...(ref.params ? { params: ref.params } : {}) };
  }
  return warning;
}

const PR_STATE_KEYS: Record<string, MessageKey> = {
  open: "pr.state.open",
  merged: "pr.state.merged",
  closed: "pr.state.closed",
};

/** Returns a reactive UiMessageRef for known PR states (open/merged/closed) so toasts and badges localize cleanly. */
export function prStateRef(state: string): UiMessageRef | string {
  const key = PR_STATE_KEYS[state.toLowerCase()];
  return key ? { key } : state;
}

export function formatPrStateLabel(language: UiLanguage, state: string): string {
  const key = PR_STATE_KEYS[state.toLowerCase()];
  return key ? t(language, key) : state;
}

const AGENT_ACTION_KEYS: Record<string, MessageKey> = {
  ask: "drawer.action.ask",
  design: "drawer.action.design",
  implement: "drawer.action.implement",
  fix: "drawer.action.fix",
  review: "drawer.action.review",
};

const AGENT_STATUS_KEYS: Record<string, MessageKey> = {
  running: "drawer.status.running",
  succeeded: "drawer.status.succeeded",
  cancelled: "drawer.status.cancelled",
  failed: "drawer.status.failed",
};

/** Localizes agent run action names for badges and console selectors. */
export function formatAgentActionLabel(language: UiLanguage, action: string): string {
  const key = AGENT_ACTION_KEYS[action];
  return key ? t(language, key) : action;
}

/** Localizes agent run lifecycle statuses for badges and console selectors. */
export function formatAgentStatusLabel(language: UiLanguage, status: string): string {
  const key = AGENT_STATUS_KEYS[status];
  return key ? t(language, key) : status;
}

/** Localizes Git porcelain file status codes (e.g. "??", "M", "A", "D", "R") for delivery badges. */
export function formatGitFileStatusLabel(language: UiLanguage, status: string): string {
  const code = status.trim();
  if (code === "??") return t(language, "git.fileStatus.untracked");
  if (code.includes("U") || code === "AA" || code === "DD") return t(language, "git.fileStatus.conflicted");
  if (code.includes("R")) return t(language, "git.fileStatus.renamed");
  if (code.includes("C")) return t(language, "git.fileStatus.copied");
  if (code.includes("T")) return t(language, "git.fileStatus.typeChanged");
  if (code.includes("A")) return t(language, "git.fileStatus.added");
  if (code.includes("D")) return t(language, "git.fileStatus.deleted");
  if (code.includes("M")) return t(language, "git.fileStatus.modified");
  return code || status;
}

export function applyDocumentLanguage(language: UiLanguage, doc: Document | null = typeof document !== "undefined" ? document : null): void {
  if (!doc) return;
  doc.documentElement.setAttribute("lang", language);
  doc.title = t(language, "app.title");
}
