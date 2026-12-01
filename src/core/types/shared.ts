export const SCHEMA_VERSION = 6 as const;

export const WORKBENCH_DIR = ".workbench" as const;

/** Schema of the immutable acceptance artifact written at human acceptance (REQ-003). */
export const ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION = 1 as const;

/** Frozen cap for the accepted diff, mirroring the live observer limit. */
export const MAX_ACCEPTANCE_DIFF_BYTES = 512 * 1024;

export const MAX_ACCEPTANCE_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export const MAX_SNAPSHOT_VERIFICATIONS = 64;

export const MAX_SPEC_BYTES = 128 * 1024;

export const MAX_DESIGN_BYTES = 256 * 1024;

export const MAX_HANDOFF_BYTES = 128 * 1024;

export const MAX_STATE_BYTES = 512 * 1024;

export const MAX_EVIDENCE_BYTES = 512 * 1024;

export const MAX_CRITERIA = 32;

export const MAX_TIMELINE = 500;

export const MAX_DISCUSSIONS = 200;

export const MAX_AGENT_RUNS = 100;

export const MAX_RUN_LOG_BYTES = 4 * 1024 * 1024;

export const MAX_RUN_TRACE_BYTES = 8 * 1024 * 1024;

export const MAX_TOOL_INPUT_BYTES = 16 * 1024;

export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;

export const MAX_TRACE_TEXT_BYTES = 64 * 1024;

export const MAX_SCREENSHOT_BATCHES = 5;

export const MAX_SCREENSHOTS_PER_BATCH = 12;

export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;

export const MAX_SCREENSHOT_TOTAL_MS = 90_000;

export const MAX_SCREENSHOT_NAV_MS = 15_000;

export const MAX_TITLE_CHARS = 120;

export const MAX_REASON_CHARS = 2000;

export const MAX_THREAD_BYTES = 2 * 1024 * 1024;

export const MAX_THREAD_MESSAGES = 400;

export const MAX_THREAD_RUNS = 50;

export const MAX_ACTIONS_PER_MESSAGE = 12;

/** 附件能力限额（图片与普通文件共用） */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const MAX_ATTACHMENTS_PER_ITEM = 8;

export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;

export const MAX_ATTACHMENT_NAME_CHARS = 120;

/** 附件元数据：二进制独立落盘，此处只保存引用与摘要。 */
export interface AttachmentMeta {
  /** ATT-<timestamp36>-<rand6>，匹配 TOKEN_ID_RE */
  id: string;
  /** 清理后的原始文件名，仅用于展示 */
  name: string;
  /** 服务端按扩展名映射的 MIME，不信任客户端声明 */
  mimeType: string;
  size: number;
  sha256: string;
  addedAt: number;
}
