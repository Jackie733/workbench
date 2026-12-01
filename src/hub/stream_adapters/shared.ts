import {
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TRACE_TEXT_BYTES,
  type RunTokenUsage,
  type RunToolCategory,
  type RunTraceEvent,
} from "../../core/types.ts";
import { clipHeadTailUtf8 } from "../../core/validate.ts";

export const CLI_NOISE_RE =
  /^Model ".*" is not available right now; using ".*" instead\.?(?: Use \/model to choose another model\.?)?$/i;

const UNSUPPORTED_JSON_FLAG_RE =
  /(?:unknown|unexpected|unrecognized|invalid)\s+(?:option|argument|flag)[^\n]*(?:--json|--format|--output-format|--mode|--include-partial-messages)/i;

export function stripCliNoise(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !CLI_NOISE_RE.test(line.trim()))
    .join("\n");
}

export function isUnsupportedJsonFlagError(text: string): boolean {
  return UNSUPPORTED_JSON_FLAG_RE.test(text);
}

export type PartialTraceEvent =
  | Omit<Extract<RunTraceEvent, { type: "turn.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "turn.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "thinking" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "context.compaction" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "assistant.message" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "raw.line" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "run.error" }>, "seq" | "ts">;

export interface AdapterLineResult {
  events: PartialTraceEvent[];
  displayText: string;
  replyText: string | null;
  /** Optional incremental streaming text delta (ephemeral UI streaming, not persisted per-token). */
  textDelta?: string;
  /** Optional incremental streaming thinking delta (ephemeral UI streaming). */
  thinkingDelta?: string;
  sessionId?: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  /** Authoritative run-level totals emitted by CLIs like qodercn/agy `result`. */
  authoritativeUsage?: RunTokenUsage;
  authoritativeCostUsd?: number;
  authoritativeTurnsCount?: number;
}

export interface HarnessStreamAdapter {
  feedLine(rawLine: string): AdapterLineResult;
  flush(): AdapterLineResult | null;
}

export function summarizeToolInput(inp: unknown): string {
  if (typeof inp === "string") return inp.replace(/\s+/g, " ").trim().slice(0, 90);
  if (!inp || typeof inp !== "object") return "";
  const rec = inp as Record<string, unknown>;
  const raw =
    typeof rec.command === "string"
      ? rec.command
      : typeof rec.cmd === "string"
        ? rec.cmd
        : typeof rec.CommandLine === "string"
          ? rec.CommandLine
          : typeof rec.file_path === "string"
            ? rec.file_path
            : typeof rec.TargetFile === "string"
              ? rec.TargetFile
              : typeof rec.Path === "string"
                ? rec.Path
                : typeof rec.AbsolutePath === "string"
                  ? rec.AbsolutePath
                  : typeof rec.path === "string"
                    ? rec.path
                    : typeof rec.DirectoryPath === "string"
                      ? rec.DirectoryPath
                      : typeof rec.SearchPath === "string"
                        ? rec.SearchPath
                        : typeof rec.pattern === "string"
                          ? rec.pattern
                          : typeof rec.Pattern === "string"
                            ? rec.Pattern
                            : typeof rec.query === "string"
                              ? rec.query
                              : typeof rec.Query === "string"
                                ? rec.Query
                                : typeof rec.url === "string"
                                  ? rec.url
                                  : typeof rec.Url === "string"
                                    ? rec.Url
                                    : "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 90);
}

export function formatToolInputBounded(inp: unknown): { text?: string; truncated?: boolean } {
  if (inp === undefined || inp === null) return {};
  let raw: string;
  if (typeof inp === "string") {
    raw = inp;
  } else {
    try {
      raw = JSON.stringify(inp, null, 2);
    } catch {
      raw = String(inp);
    }
  }
  if (!raw.trim()) return {};
  const clipped = clipHeadTailUtf8(raw, 10 * 1024, MAX_TOOL_INPUT_BYTES - 10 * 1024);
  return {
    text: clipped.text,
    ...(clipped.truncated ? { truncated: true } : {}),
  };
}

export function formatToolOutputBounded(rawOut: unknown): {
  output?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
} {
  if (rawOut === undefined || rawOut === null) return {};
  let raw: string;
  if (typeof rawOut === "string") {
    raw = rawOut;
  } else if (Array.isArray(rawOut)) {
    const parts = rawOut.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        return (item as { text: string }).text;
      }
      try {
        return JSON.stringify(item);
      } catch {
        return String(item);
      }
    });
    raw = parts.join("\n");
  } else {
    try {
      raw = JSON.stringify(rawOut, null, 2);
    } catch {
      raw = String(rawOut);
    }
  }
  const clipped = clipHeadTailUtf8(raw, 20 * 1024, MAX_TOOL_OUTPUT_BYTES - 20 * 1024);
  return {
    output: clipped.text,
    outputBytes: clipped.bytes,
    ...(clipped.truncated ? { outputTruncated: true } : {}),
  };
}

export function formatTraceTextBounded(raw: string): { text: string; truncated: boolean } {
  const head = 40 * 1024;
  const tail = MAX_TRACE_TEXT_BYTES - head;
  const clipped = clipHeadTailUtf8(raw, head, tail);
  return { text: clipped.text, truncated: clipped.truncated };
}

export function extractWbCommand(toolName: string, input: unknown): string | undefined {
  const lower = toolName.trim().toLowerCase();
  if (/^(?:mcp__.*__)?wb_(list|get|propose|update_tasks|verify|screenshot)$/.test(lower)) {
    const sub = lower.replace(/^.*wb_/, "");
    return `wb_${sub}`;
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const cmd =
      typeof rec.command === "string"
        ? rec.command
        : typeof rec.cmd === "string"
          ? rec.cmd
          : typeof rec.CommandLine === "string"
            ? rec.CommandLine
            : "";
    const match = /(?:^|[;&|\s(])wb\s+(propose|verify|tasks|screenshot|get|list|show)\b/.exec(cmd);
    if (match) return `wb ${match[1]}`;
  } else if (typeof input === "string") {
    const match = /(?:^|[;&|\s(])wb\s+(propose|verify|tasks|screenshot|get|list|show)\b/.exec(input);
    if (match) return `wb ${match[1]}`;
  }
  return undefined;
}

export function classifyToolName(toolName: string, input?: unknown): RunToolCategory {
  if (extractWbCommand(toolName, input)) return "wb_cli";
  const lower = toolName.trim().toLowerCase();
  if (/^(?:bash|sh|shell|exec|command_execution|run_command|execute|terminal)$/.test(lower)) return "bash";
  if (lower.startsWith("mcp__") || lower.includes("mcp")) return "mcp";
  if (/subagent|invoke_subagent|delegate|spawn_agent|task(?:_tool)?$/.test(lower)) return "subagent";
  if (/web_search|search_web|fetch|read_url|webfetch|browser/.test(lower)) return "web";
  if (/write|edit|replace|patch|file_change|create_file|delete_file|notebookedit|notebook_edit|sed_file/.test(lower)) return "write";
  if (/grep|glob|search|find|list_dir|ls$/.test(lower)) return "search";
  if (/read|view|cat|open_file/.test(lower)) return "read";
  return "other";
}

export function extractTouchedFiles(toolName: string, input: unknown): {
  all: string[];
  read: string[];
  written: string[];
} {
  const cat = classifyToolName(toolName, input);
  const paths: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string" && v.trim() && v.length < 400 && !v.includes("\n")) {
      paths.push(v.trim());
    }
  };
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    collect(rec.file_path);
    collect(rec.path);
    collect(rec.Path);
    collect(rec.AbsolutePath);
    collect(rec.TargetFile);
    collect(rec.target_file);
    collect(rec.targetFile);
    collect(rec.file);
    collect(rec.DirectoryPath);
    collect(rec.SearchPath);
    if (Array.isArray(rec.paths)) for (const p of rec.paths) collect(p);
    if (Array.isArray(rec.files)) for (const p of rec.files) collect(p);
    if (Array.isArray(rec.changes)) {
      for (const ch of rec.changes) {
        if (ch && typeof ch === "object") collect((ch as Record<string, unknown>).path);
      }
    }
  }
  const uniq = Array.from(new Set(paths)).slice(0, 24);
  if (cat === "write") return { all: uniq, read: [], written: uniq };
  if (cat === "read" || cat === "search") return { all: uniq, read: uniq, written: [] };
  return { all: uniq, read: [], written: [] };
}

export function toSafeCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

export function normalizeUsageAnthropic(raw: Record<string, unknown>): RunTokenUsage {
  const uncached = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const cacheRead = toSafeCount(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cacheRead);
  const cacheWrite = toSafeCount(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? raw.cacheWrite);
  const output = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const reasoning = toSafeCount(raw.reasoning_tokens ?? raw.reasoningTokens);
  const inputTokens = uncached + cacheRead + cacheWrite;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: inputTokens + output + reasoning,
  };
}

export function normalizeUsageOpenAi(raw: Record<string, unknown>): RunTokenUsage {
  const rawInput = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const inputDetails = raw.input_tokens_details as Record<string, unknown> | undefined;
  const cacheRead = Math.min(rawInput, toSafeCount(raw.cached_input_tokens ?? raw.cachedInputTokens ?? raw.cache_read_tokens ?? inputDetails?.cached_tokens));
  const uncached = Math.max(0, rawInput - cacheRead);
  const inputTokens = Math.max(rawInput, uncached + cacheRead);
  const rawOutput = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const outputDetails = raw.output_tokens_details as Record<string, unknown> | undefined;
  // OpenAI output_tokens already includes reasoning; our normalized components are disjoint.
  const reasoning = Math.min(rawOutput, toSafeCount(raw.reasoning_output_tokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens ?? outputDetails?.reasoning_tokens));
  const output = rawOutput - reasoning;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: inputTokens + output + reasoning,
  };
}

/**
 * Normalizes AGY `usage` payloads (`input_tokens` is uncached, `cache_read_tokens` is separate,
 * and `thinking_tokens` is already included in `output_tokens` when `total_tokens === input_tokens + output_tokens`).
 */
export function normalizeUsageAgy(raw: Record<string, unknown>): RunTokenUsage {
  const uncached = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const cacheRead = toSafeCount(
    raw.cache_read_tokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens ?? raw.cacheReadInputTokens,
  );
  const cacheWrite = toSafeCount(
    raw.cache_write_tokens ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens,
  );
  const rawOutput = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const thinking = toSafeCount(raw.thinking_tokens ?? raw.thinkingTokens ?? raw.reasoning_tokens ?? raw.reasoningTokens);
  const rawTotal = toSafeCount(raw.total_tokens ?? raw.totalTokens);
  const thinkingIncludedInOutput =
    thinking > 0 && (rawTotal === uncached + rawOutput || (rawTotal === 0 && thinking <= rawOutput));
  const output = thinkingIncludedInOutput ? Math.max(0, rawOutput - thinking) : rawOutput;
  const inputTokens = uncached + cacheRead + cacheWrite;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: thinking,
    totalTokens: inputTokens + output + thinking,
  };
}
