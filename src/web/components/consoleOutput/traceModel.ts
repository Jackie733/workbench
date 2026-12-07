import type { RunTraceEvent } from "../../../core/types.ts";
import { FileEdit, FileText, GitBranch, Globe, Layers, Search, Terminal, Wrench, Zap } from "lucide-react";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { shortenDisplayPath } from "../../lib/consoleFormat.ts";

export type TraceFilter = "all" | "tools" | "thinking" | "replies" | "errors" | "wb";

export interface PairedToolCall {
  id: string;
  seq: number;
  ts: number;
  turnIndex: number;
  callId: string;
  toolName: string;
  category: string;
  summary: string;
  inputText?: string;
  inputTruncated?: boolean;
  wbCommand?: string;
  ended: boolean;
  isError: boolean;
  durationMs?: number;
  outputText?: string;
  outputTruncated?: boolean;
  filesTouched?: string[];
}

export interface ToolGroupItem {
  id: string;
  tools: PairedToolCall[];
  totalDurationMs: number;
  countsByTool: Array<{ toolName: string; count: number }>;
}

export type StructuredRenderItem =
  | { kind: "event"; event: RunTraceEvent }
  | { kind: "tool_pair"; tool: PairedToolCall }
  | { kind: "tool_group"; group: ToolGroupItem };

function isGroupableReadTool(tool: PairedToolCall): boolean {
  return tool.ended && !tool.isError && (tool.category === "read" || tool.category === "search");
}

function groupConsecutiveReadTools(items: StructuredRenderItem[], filter: TraceFilter): StructuredRenderItem[] {
  if (filter !== "all" && filter !== "tools") return items;
  const grouped: StructuredRenderItem[] = [];
  let streak: PairedToolCall[] = [];

  const flushStreak = () => {
    if (streak.length === 0) return;
    if (streak.length < 3) {
      for (const tool of streak) grouped.push({ kind: "tool_pair", tool });
      streak = [];
      return;
    }
    const counts = new Map<string, number>();
    let totalDurationMs = 0;
    for (const tool of streak) {
      counts.set(tool.toolName, (counts.get(tool.toolName) ?? 0) + 1);
      totalDurationMs += tool.durationMs ?? 0;
    }
    grouped.push({
      kind: "tool_group",
      group: {
        id: `tool-group-${streak[0]!.id}`,
        tools: streak,
        totalDurationMs,
        countsByTool: Array.from(counts.entries()).map(([toolName, count]) => ({ toolName, count })),
      },
    });
    streak = [];
  };

  for (const item of items) {
    if (item.kind === "tool_pair" && isGroupableReadTool(item.tool)) {
      streak.push(item.tool);
      continue;
    }
    flushStreak();
    grouped.push(item);
  }
  flushStreak();
  return grouped;
}

export function toolCategoryIcon(category: string) {
  switch (category) {
    case "read":
      return FileText;
    case "search":
      return Search;
    case "write":
      return FileEdit;
    case "bash":
      return Terminal;
    case "wb_cli":
      return Zap;
    case "subagent":
      return GitBranch;
    case "web":
      return Globe;
    case "mcp":
      return Layers;
    default:
      return Wrench;
  }
}

export function toolCategoryLabel(language: UiLanguage, category: string): string {
  const known = new Set(["read", "write", "search", "bash", "wb_cli", "mcp", "subagent", "web", "other"]);
  const key = `console.cat.${known.has(category) ? category : "other"}` as MessageKey;
  return t(language, key);
}

export function formatToolSummaryCompact(tool: PairedToolCall): string {
  const raw = tool.summary.trim();
  if (!raw) return "";
  if (tool.category === "bash" || tool.category === "wb_cli") return raw;
  return shortenDisplayPath(raw);
}

const LEADING_CD_RE = /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/;

export function compactSingleLineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function stripLeadingCdPrefix(command: string): string {
  const single = compactSingleLineText(command);
  const stripped = single.replace(LEADING_CD_RE, "").trim();
  return stripped || single;
}

function looksLikeRawCommand(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    trimmed.length > 28 ||
    /[\s/&|;`$]/.test(trimmed) ||
    trimmed.startsWith("cd ")
  );
}

/**
 * Formats a tool call row into a crisp short semantic label + single-line truncated detail,
 * preventing raw shell commands embedded in toolName from overflowing or duplicating summary.
 */
export function formatToolRowDisplay(
  tool: PairedToolCall,
  language: UiLanguage,
): { label: string; detail: string; fullDetail: string } {
  const rawName = compactSingleLineText(tool.toolName);
  const rawSummary = compactSingleLineText(tool.summary);

  if (tool.category === "bash" || tool.category === "wb_cli") {
    const commandSource = rawSummary || (looksLikeRawCommand(rawName) ? rawName : "");
    const label = tool.wbCommand
      ? "wb"
      : looksLikeRawCommand(rawName) || !rawName
        ? toolCategoryLabel(language, "bash")
        : rawName;
    const detail = commandSource ? stripLeadingCdPrefix(commandSource) : "";
    return {
      label,
      detail,
      fullDetail: commandSource || rawName,
    };
  }

  const compactSummary = rawSummary ? shortenDisplayPath(rawSummary) : "";
  if (!rawName) {
    return {
      label: toolCategoryLabel(language, tool.category),
      detail: compactSummary,
      fullDetail: rawSummary,
    };
  }

  // Avoid duplicating summary when harness already concatenated it into toolName (e.g. "Search foo").
  const normalizedLower = rawName.toLowerCase();
  const detail =
    compactSummary &&
    !normalizedLower.includes(compactSummary.toLowerCase()) &&
    !normalizedLower.includes(rawSummary.toLowerCase())
      ? compactSummary
      : "";

  return {
    label: rawName,
    detail,
    fullDetail: rawSummary || rawName,
  };
}

export function formatSmartToolInput(tool: PairedToolCall): { commandPreview?: string; rawInput?: string } {
  const raw = tool.inputText?.trim();
  if (!raw) return {};
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const cmd =
        typeof obj.CommandLine === "string"
          ? obj.CommandLine
          : typeof obj.command === "string"
            ? obj.command
            : typeof obj.cmd === "string"
              ? obj.cmd
              : "";
      if ((tool.category === "bash" || tool.category === "wb_cli") && cmd.trim()) {
        return { commandPreview: `$ ${cmd.trim()}` };
      }
      if (tool.category === "read" && typeof (obj.Path ?? obj.file_path ?? obj.AbsolutePath) === "string") {
        const p = shortenDisplayPath(String(obj.Path ?? obj.file_path ?? obj.AbsolutePath));
        const start = typeof obj.StartLine === "number" ? obj.StartLine : undefined;
        const end = typeof obj.EndLine === "number" ? obj.EndLine : undefined;
        const range = start !== undefined ? `#L${start}${end !== undefined ? `-L${end}` : ""}` : "";
        return { commandPreview: `${p}${range}` };
      }
    } catch {
      // Keep raw JSON fallback
    }
  }
  return { rawInput: raw };
}

export function pairTraceEvents(events: RunTraceEvent[], filter: TraceFilter): StructuredRenderItem[] {
  const items: StructuredRenderItem[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const ev of events) {
    if (ev.type === "tool.start") {
      const pair: PairedToolCall = {
        id: `tool-${ev.callId}-${ev.seq}`,
        seq: ev.seq,
        ts: ev.ts,
        turnIndex: ev.turnIndex,
        callId: ev.callId,
        toolName: ev.toolName,
        category: ev.category,
        summary: ev.summary,
        inputText: ev.inputText,
        inputTruncated: ev.inputTruncated,
        wbCommand: ev.wbCommand,
        ended: false,
        isError: false,
      };
      toolIndexByCallId.set(ev.callId, items.length);
      items.push({ kind: "tool_pair", tool: pair });
      continue;
    }

    if (ev.type === "tool.end") {
      const existingIdx = toolIndexByCallId.get(ev.callId);
      if (existingIdx !== undefined && items[existingIdx]?.kind === "tool_pair") {
        const prev = items[existingIdx]!.tool;
        items[existingIdx] = {
          kind: "tool_pair",
          tool: {
            ...prev,
            ended: true,
            isError: Boolean(ev.isError),
            durationMs: ev.durationMs ?? Math.max(0, ev.ts - prev.ts),
            outputText: ev.output,
            outputTruncated: ev.outputTruncated,
            filesTouched: ev.filesTouched,
            wbCommand: prev.wbCommand ?? ev.wbCommand,
          },
        };
      } else {
        items.push({
          kind: "tool_pair",
          tool: {
            id: `tool-${ev.callId}-${ev.seq}`,
            seq: ev.seq,
            ts: ev.ts,
            turnIndex: ev.turnIndex,
            callId: ev.callId,
            toolName: ev.toolName,
            category: ev.category,
            summary: ev.summary,
            wbCommand: ev.wbCommand,
            ended: true,
            isError: Boolean(ev.isError),
            durationMs: ev.durationMs,
            outputText: ev.output,
            outputTruncated: ev.outputTruncated,
            filesTouched: ev.filesTouched,
          },
        });
      }
      continue;
    }

    items.push({ kind: "event", event: ev });
  }

  if (filter === "all") return groupConsecutiveReadTools(items, filter);
  const grouped = items.filter((item) => {
    if (item.kind === "tool_pair") {
      if (filter === "tools") return true;
      if (filter === "errors") return item.tool.isError;
      if (filter === "wb") return Boolean(item.tool.wbCommand || item.tool.category === "wb_cli");
      return false;
    }
    if (item.kind !== "event") return false;
    const tType = item.event.type;
    if (filter === "thinking") return tType === "thinking";
    if (filter === "replies") return tType === "assistant.message" || tType === "user.steer" || tType === "run.end";
    if (filter === "errors") {
      return (
        tType === "run.error" ||
        (tType === "run.end" && item.event.status === "failed") ||
        (tType === "approval.resolved" &&
          (item.event.resolution === "denied" || item.event.resolution === "auto_denied"))
      );
    }
    return false;
  });
  return groupConsecutiveReadTools(grouped, filter);
}
