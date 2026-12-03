import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type AttachmentMeta,
} from "../../core/types.ts";
import { t, type LocalizedError, type UiLanguage } from "../i18n.ts";

/** 与会话附件服务端白名单保持一致，避免客户端与服务端校验漂移。 */
export const CLIENT_ALLOWED_EXTS = new Set([
  "png",
  "jpeg",
  "jpg",
  "gif",
  "webp",
  "pdf",
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "zip",
]);

export const ATTACHMENT_ACCEPT_ATTR =
  ".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.md,.json,.csv,.log,.zip";

const GENERIC_CLIPBOARD_IMAGE_NAMES = new Set(["image.png", "image.jpeg", "image.jpg", "blob"]);

export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface IncomingAttachmentValidation {
  accepted: File[];
  error: LocalizedError | null;
}

/**
 * 上传前统一预检：数量、扩展名白名单、单文件 10 MB 与合计 20 MB。
 * 采用逐项累计方式，超限文件被跳过并给出最后一条可读错误。
 */
export function validateIncomingAttachmentFiles(
  incoming: File[],
  existing: AttachmentMeta[],
): IncomingAttachmentValidation {
  let error: LocalizedError | null = null;
  if (incoming.length === 0) return { accepted: [], error: null };

  let nextCount = existing.length;
  let nextTotal = existing.reduce((sum, meta) => sum + meta.size, 0);
  if (nextCount >= MAX_ATTACHMENTS_PER_ITEM) {
    return {
      accepted: [],
      error: { key: "attachment.maxOther", params: { count: MAX_ATTACHMENTS_PER_ITEM }, text: "" },
    };
  }

  const accepted: File[] = [];
  for (const file of incoming) {
    const ext = extensionOf(file.name);
    if (!CLIENT_ALLOWED_EXTS.has(ext)) {
      error = { key: "attachment.unsupported", params: { name: file.name }, text: "" };
      continue;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      error = { key: "attachment.tooLarge", params: { name: file.name }, text: "" };
      continue;
    }
    if (nextCount >= MAX_ATTACHMENTS_PER_ITEM) {
      error = {
        key: "attachment.truncated",
        params: { max: MAX_ATTACHMENTS_PER_ITEM, count: accepted.length },
        text: "",
      };
      break;
    }
    if (nextTotal + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
      error = { key: "attachment.totalExceeded", text: "" };
      continue;
    }
    accepted.push(file);
    nextCount += 1;
    nextTotal += file.size;
  }
  return { accepted, error };
}

/** 从粘贴事件提取文件；通用剪贴板图片自动生成带时间戳的截图名。 */
export function extractClipboardFiles(
  clipboardData: DataTransfer | null,
  language: UiLanguage,
): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  const items = clipboardData.items;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item?.kind !== "file") continue;
    const file = item.getAsFile();
    if (!file) continue;
    const isImage = file.type.startsWith("image/");
    const baseName = (file.name || "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
    const genericName = !baseName || GENERIC_CLIPBOARD_IMAGE_NAMES.has(baseName);
    if (!isImage || !genericName) {
      files.push(file);
      continue;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const ext = file.type === "image/jpeg" ? "jpg" : file.type.split("/")[1] || "png";
    files.push(
      new File([file], `${t(language, "attachment.screenshotNamePrefix")}-${stamp}.${ext}`, {
        type: file.type,
      }),
    );
  }
  return files;
}

/** 暂存附件在认领前无法通过归属路由读取，图片预览失败时使用统一占位图。 */
export function fallbackAttachmentThumb(meta: AttachmentMeta): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="#e5e7eb"/><text x="24" y="28" font-size="10" text-anchor="middle" fill="#6b7280">${meta.mimeType.startsWith("image/") ? "IMG" : "FILE"}</text></svg>`,
  )}`;
}
