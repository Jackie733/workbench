import type { UiLanguage } from "../i18n.ts";
import { readStorageItem, t, translateRef, writeStorageItem, type UiLanguageStorage } from "../i18n.ts";
import { attentionStageMessageKey, type AttentionNotice } from "./attention.ts";

export const DESKTOP_NOTIFICATION_PREF_KEY = "wb-desktop-notifications";

export type DesktopNotificationAvailability =
  | "ready"
  | "off"
  | "unsupported"
  | "insecure"
  | "denied"
  | "default";

export function resolveDesktopNotificationAvailability(input: {
  supported: boolean;
  secure: boolean;
  permission: NotificationPermission | "unsupported";
  preferenceEnabled: boolean;
}): DesktopNotificationAvailability {
  if (!input.supported) return "unsupported";
  if (!input.secure) return "insecure";
  if (input.permission === "denied") return "denied";
  if (input.permission === "default") return "default";
  return input.preferenceEnabled ? "ready" : "off";
}

/** Notification API exists regardless of secure-context restrictions. */
export function notificationApiSupported(): boolean {
  if (typeof window === "undefined" || typeof Notification === "undefined") return false;
  return typeof Notification.requestPermission === "function";
}

/** Notification API exists and the document is a secure context (HTTPS / localhost / 127.0.0.1). */
export function desktopNotificationsSupported(): boolean {
  return notificationApiSupported() && window.isSecureContext === true;
}

export function currentNotificationPermission(): NotificationPermission | "unsupported" {
  try {
    if (typeof Notification === "undefined") return "unsupported";
    return Notification.permission;
  } catch {
    return "unsupported";
  }
}

export function readDesktopNotificationPreference(
  storage?: UiLanguageStorage | null,
): boolean {
  // `readStorageItem` falls back to its own guarded storage lookup. Never touch
  // the `localStorage` global here: accessing the property itself can throw a
  // SecurityError before any try/catch inside a helper can run.
  return readStorageItem(DESKTOP_NOTIFICATION_PREF_KEY, storage) === "on";
}

export function writeDesktopNotificationPreference(
  enabled: boolean,
  storage?: UiLanguageStorage | null,
): boolean {
  return writeStorageItem(DESKTOP_NOTIFICATION_PREF_KEY, enabled ? "on" : "off", storage);
}

/** Reads live capability + permission + preference; callers re-read on every event. */
export function resolveCurrentDesktopNotificationAvailability(): DesktopNotificationAvailability {
  const supported = notificationApiSupported();
  const secure = typeof window !== "undefined" && window.isSecureContext === true;
  return resolveDesktopNotificationAvailability({
    supported,
    secure,
    permission: supported ? currentNotificationPermission() : "unsupported",
    preferenceEnabled: readDesktopNotificationPreference(),
  });
}

/**
 * Requests permission inside the user-gesture call stack. Never call automatically on page load.
 */
export function requestDesktopNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!desktopNotificationsSupported()) return Promise.resolve("unsupported");
  try {
    // Must be invoked synchronously in the click handler to stay inside the user gesture.
    const result = Notification.requestPermission();
    return Promise.resolve(result).catch(() => "unsupported" as const);
  } catch {
    return Promise.resolve("unsupported");
  }
}

export function formatDesktopAttention(
  notice: AttentionNotice,
  language: UiLanguage,
  projectKey: string,
): { title: string; body: string; tag: string } {
  const reason = translateRef(
    language,
    notice.attention.reasonKey,
    notice.attention.reason,
    notice.attention.reasonParams,
  );
  return {
    title: t(language, "notification.attention.title", { id: notice.requirementId, reason }),
    body: t(language, "notification.attention.body", {
      title: notice.title,
      stage: t(language, attentionStageMessageKey(notice.attention.stage)),
    }),
    tag: `wb-attention:${projectKey}:${notice.requirementId}`,
  };
}

export function showDesktopAttentionNotification(input: {
  notice: AttentionNotice;
  language: UiLanguage;
  projectKey: string;
  onOpen: () => void;
  onError?: () => void;
}): boolean {
  if (typeof window === "undefined" || typeof Notification === "undefined") return false;
  if (Notification.permission !== "granted") return false;
  if (window.isSecureContext !== true) return false;
  try {
    const content = formatDesktopAttention(input.notice, input.language, input.projectKey);
    const options: NotificationOptions & { renotify?: boolean } = {
      body: content.body,
      icon: "/apple-touch-icon.png",
      tag: content.tag,
      renotify: true,
    };
    const notification = new Notification(content.title, options);
    let settled = false;
    const failOnce = () => {
      if (settled) return;
      settled = true;
      try {
        notification.close();
      } catch {
        // The browser may already have dropped the notification.
      }
      input.onError?.();
    };
    notification.onerror = failOnce;
    notification.onclick = () => {
      settled = true;
      try {
        window.focus();
      } catch {
        // 浏览器可能限制脚本聚焦，仍继续站内跳转。
      }
      notification.close();
      input.onOpen();
    };
    return true;
  } catch {
    return false;
  }
}
