import type { RunTraceEvent } from "../../../core/types.ts";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { parseConsoleLog, reconstructAgyTraceEvents } from "../../lib/consoleFormat.ts";
import type { ContextTurnPoint, StepPayloadPoint } from "../Charts.tsx";

export type ContextCategoryKey = "system" | "handoff" | "files" | "commands" | "thinking" | "reply";

export interface ContextCategorySlice {
  key: ContextCategoryKey;
  label: string;
  color: string;
  bytes: number;
  tokens: number;
  count: number;
}

export interface FileActivityItem {
  path: string;
  reads: number;
  writes: number;
  searches: number;
  total: number;
}

export interface ToolDistItem {
  name: string;
  count: number;
  errors: number;
}

export interface CommandExecItem {
  id: string;
  step: number;
  toolName: string;
  summary: string;
  category: "edit" | "file" | "search" | "command";
  isWb: boolean;
  isError: boolean;
  durationMs?: number;
  linesCount: number;
  content: string;
}

function approxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.72 + (text.length - cjk) * 0.26));
}

const textEncoder = new TextEncoder();
function byteLen(text: string): number {
  return text ? textEncoder.encode(text).length : 0;
}

function classifyShellProgram(cmd: string): string {
  const cleaned = cmd.trim().replace(/^[A-Z0-9_]+=\S+\s+/g, "");
  const first = cleaned.split(/[\s|;&]+/)[0] ?? "bash";
  return first.replace(/^.*\//, "").slice(0, 24) || "bash";
}

function extractPathsFromShellCmd(cmd: string): Array<{ path: string; op: "read" | "search" }> {
  const out: Array<{ path: string; op: "read" | "search" }> = [];
  const trimmed = cmd.trim();
  const op: "read" | "search" = /\b(grep|rg|find)\b/.test(trimmed) ? "search" : "read";
  const matches = trimmed.matchAll(/(?:^|\s)((?:\.{0,2}\/|src\/|tests\/|\.workbench\/)[A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+)/g);
  for (const m of matches) {
    const p = m[1]!;
    if (!out.some((x) => x.path === p)) out.push({ path: p, op });
  }
  return out.slice(0, 6);
}

/** Join lifecycle events by call ID before counting activity, including incomplete calls. */
export function collectAuditToolCalls(events: readonly RunTraceEvent[]) {
  const calls = new Map<string, {
    start?: Extract<RunTraceEvent, { type: "tool.start" }>;
    end?: Extract<RunTraceEvent, { type: "tool.end" }>;
  }>();
  for (const event of events) {
    if (event.type !== "tool.start" && event.type !== "tool.end") continue;
    const call = calls.get(event.callId) ?? {};
    if (event.type === "tool.start") call.start ??= event;
    else call.end ??= event;
    calls.set(event.callId, call);
  }
  return [...calls].map(([callId, { start, end }]) => {
    const event = end ?? start!;
    const toolName = event.toolName || start?.toolName || "tool";
    const category = event.category === "other" ? start?.category ?? event.category : event.category;
    const summary = event.summary || start?.summary || "";
    const operation = category === "write" || /edit|write|replace|patch|sed/i.test(toolName)
      ? "write"
      : category === "search" || /grep|glob|search|find|list/i.test(toolName) ? "search" : "read";
    const files = new Map<string, "read" | "write" | "search">();
    for (const path of [...(start?.filesTouched ?? []), ...(end?.filesTouched ?? [])]) {
      const clean = path.trim().replace(/^\.\//, "").replace(/[`,;)]+$/, "");
      if (clean) files.set(clean, operation);
    }
    if (category === "bash" || /^(bash|shell|exec|terminal)$/i.test(toolName)) {
      for (const file of extractPathsFromShellCmd(start?.summary || summary)) {
        const path = file.path.replace(/^\.\//, "");
        if (!files.has(path) || category === "bash") files.set(path, file.op);
      }
    }
    return { callId, start, end, toolName, category, summary, files };
  });
}

const CONTEXT_CATEGORY_COLORS: Record<ContextCategoryKey, string> = {
  system: "#6366f1",
  handoff: "#06b6d4",
  files: "#10b981",
  commands: "#f59e0b",
  thinking: "#8b5cf6",
  reply: "#ec4899",
};

export function deriveRunAnalytics({
  events: traceEvents, rawLog, handoffSeed, handoffTotalBytes, handoffEstTokens, handoffSectionsCount, language,
}: {
  events: RunTraceEvent[] | undefined;
  rawLog: string;
  handoffSeed: string;
  handoffTotalBytes: number | undefined;
  handoffEstTokens: number | undefined;
  handoffSectionsCount: number | undefined;
  language: UiLanguage;
}) {
    const rawEvents = traceEvents ?? [];
    const hasRawRichTrace = rawEvents.some(
      (ev) => ev.type === "tool.start" || ev.type === "tool.end" || ev.type === "turn.end" || ev.type === "thinking" || ev.type === "assistant.message",
    );
    const events = hasRawRichTrace ? rawEvents : reconstructAgyTraceEvents(rawLog, rawEvents) ?? rawEvents;
    const traceSnapshot = rawEvents.find((ev) => ev.type === "handoff.snapshot");
    const compactions: Array<{ turnIndex: number; mode: string; reclaimedTokens?: number }> = [];
    const realTurns: ContextTurnPoint[] = [];
    const toolsByTurn = new Map<number, string[]>();
    const logSteps: StepPayloadPoint[] = [];
    const fileMap = new Map<string, FileActivityItem>();
    const toolMap = new Map<string, ToolDistItem>();
    const cmdList: CommandExecItem[] = [];

    const bumpFile = (filePath: string, kind: "read" | "write" | "search") => {
      const cleanPath = filePath.trim().replace(/[`,;)]+$/, "");
      if (!cleanPath || cleanPath.length > 220) return;
      const cur = fileMap.get(cleanPath) ?? { path: cleanPath, reads: 0, writes: 0, searches: 0, total: 0 };
      if (kind === "write") cur.writes++;
      else if (kind === "search") cur.searches++;
      else cur.reads++;
      cur.total++;
      fileMap.set(cleanPath, cur);
    };
    const bumpTool = (name: string, isErr = false) => {
      const key = name || "tool";
      const cur = toolMap.get(key) ?? { name: key, count: 0, errors: 0 };
      cur.count++;
      if (isErr) cur.errors++;
      toolMap.set(key, cur);
    };

    const weights: Record<ContextCategoryKey, { bytes: number; tokens: number; count: number }> = {
      system: { bytes: 0, tokens: 0, count: 0 },
      handoff: {
        bytes: handoffTotalBytes ?? traceSnapshot?.handoffTotalBytes ?? byteLen(handoffSeed),
        tokens: handoffEstTokens ?? traceSnapshot?.handoffEstTokens ?? approxTokens(handoffSeed),
        count: handoffSectionsCount ?? traceSnapshot?.sections.length ?? (handoffSeed ? 1 : 0),
      },
      files: { bytes: 0, tokens: 0, count: 0 },
      commands: { bytes: 0, tokens: 0, count: 0 },
      thinking: { bytes: 0, tokens: 0, count: 0 },
      reply: { bytes: 0, tokens: 0, count: 0 },
    };

    const calls = collectAuditToolCalls(events);
    const hasTraceEvents = events.some((ev) => ev.type === "tool.start" || ev.type === "tool.end" || ev.type === "turn.end" || ev.type === "thinking" || ev.type === "assistant.message");
    if (hasTraceEvents) {
      for (const call of calls) {
        const turnIndex = call.start?.turnIndex ?? call.end!.turnIndex;
        const list = toolsByTurn.get(turnIndex) ?? [];
        list.push(call.toolName);
        toolsByTurn.set(turnIndex, list);
      }
      for (const ev of events) {
        if (ev.type === "turn.end") {
          const turnUsage = ev.usage;
          const ctx = ev.contextTokens ?? 0;
          const turnTools = toolsByTurn.get(ev.turnIndex);
          if (ctx > 0) {
            realTurns.push({
              turnIndex: ev.turnIndex,
              contextTokens: ctx,
              cacheReadTokens: turnUsage?.cacheReadTokens,
              uncachedInputTokens: turnUsage
                ? turnUsage.uncachedInputTokens + (turnUsage.cacheWriteTokens ?? 0)
                : undefined,
              outputTokens: turnUsage?.outputTokens,
              reasoningTokens: turnUsage?.reasoningTokens,
              durationMs: ev.durationMs,
              toolsSummary: turnTools ? turnTools.slice(0, 4).join(", ") + (turnTools.length > 4 ? ` +${turnTools.length - 4}` : "") : undefined,
            });
          }
        } else if (ev.type === "context.compaction") {
          compactions.push({ turnIndex: ev.turnIndex, mode: ev.mode, reclaimedTokens: ev.reclaimedTokens });
        } else if (ev.type === "thinking") {
          weights.thinking.bytes += byteLen(ev.text);
          weights.thinking.tokens += approxTokens(ev.text);
          weights.thinking.count++;
        } else if (ev.type === "assistant.message") {
          weights.reply.bytes += byteLen(ev.text);
          weights.reply.tokens += approxTokens(ev.text);
          weights.reply.count++;
        }
      }
      let stepSeq = 0;
      for (const call of calls) {
          stepSeq++;
          const st = call.start;
          const ev = call.end;
          const name = call.toolName;
          const cat = call.category;
          const summary = call.summary;
          const outText = ev?.output ?? "";
          const inText = st?.inputText ?? "";
          const payloadText = inText + outText || summary;
          const isErr = Boolean(ev?.isError);
          bumpTool(name, isErr);
          for (const [path, operation] of call.files) bumpFile(path, operation);
          const isEdit = cat === "write" || /edit|write|replace|patch|sed/i.test(name);
          const isFileRead = cat === "read" || cat === "search" || /read|view|grep|glob|search|find|list/i.test(name);
          const targetCat: ContextCategoryKey = isEdit ? "reply" : isFileRead ? "files" : "commands";
          const bLen = byteLen(payloadText);
          const tokEst = approxTokens(payloadText);
          weights[targetCat].bytes += bLen;
          weights[targetCat].tokens += tokEst;
          weights[targetCat].count++;

          logSteps.push({
            stepIndex: stepSeq,
            label: `#${stepSeq}`,
            tokens: tokEst,
            bytes: bLen,
            linesCount: outText ? outText.split("\n").length : 1,
            category: targetCat,
            categoryLabel: t(language, `audit.cat.${targetCat}` as MessageKey),
            color: CONTEXT_CATEGORY_COLORS[targetCat],
            summary: `${name}: ${summary}`,
          });

          cmdList.push({
            id: call.callId,
            step: stepSeq,
            toolName: name,
            summary: summary.slice(0, 120),
            category: isEdit ? "edit" : /grep|glob|search/i.test(name) ? "search" : isFileRead ? "file" : "command",
            isWb: Boolean(st?.wbCommand || ev?.wbCommand) || /\bwb\b/.test(summary),
            isError: isErr,
            durationMs: ev?.durationMs ?? (ev && st ? Math.max(0, ev.ts - st.ts) : undefined),
            linesCount: outText ? outText.split("\n").length : 0,
            content: [inText, outText].filter(Boolean).join("\n---\n"),
          });
        }
    } else if (rawLog.trim()) {
      const blocks = parseConsoleLog(rawLog, language);
      let stepSeq = 0;
      let rawStepSeq = 0;
      for (const blk of blocks) {
        const tok = approxTokens(blk.content);
        const bLen = byteLen(blk.content);
        let stepCat: ContextCategoryKey | null = null;
        if (blk.kind === "command_env" || blk.kind === "lifecycle_noise") {
          stepCat = "system";
        } else if (blk.kind === "prompt_context") {
          stepCat = "handoff";
        } else if (blk.kind === "thinking") {
          stepCat = "thinking";
        } else if (blk.kind === "message") {
          stepCat = "reply";
        } else if (blk.kind === "tool_call") {
          stepSeq++;
          const toolName = blk.meta?.toolName ?? (blk.meta?.command ? "Bash" : "Tool");
          const summary = blk.meta?.command || blk.summary || blk.title;
          const isEdit = /^(Edit|Write|MultiEdit|Patch|NotebookEdit)$/i.test(toolName);
          const isRead = /^(Read|View|Open)$/i.test(toolName);
          const isSearch = /^(Grep|Glob|Search|Find|WebSearch)$/i.test(toolName);
          const prog = toolName === "Bash" ? classifyShellProgram(summary) : toolName;
          const isErr = blk.tone === "danger";
          bumpTool(prog, isErr);

          if (isEdit) {
            const p = summary.split(/\s+/)[0] ?? "";
            if (p && !p.startsWith("-")) bumpFile(p, "write");
            stepCat = "reply";
          } else if (isRead) {
            const p = summary.split(/\s+/)[0] ?? "";
            if (p && !p.startsWith("-")) bumpFile(p, "read");
            stepCat = "files";
          } else if (isSearch) {
            const inMatch = /\bin\s+([^\s]+)/.exec(summary);
            if (inMatch?.[1]) bumpFile(inMatch[1], "search");
            stepCat = "files";
          } else {
            for (const fp of extractPathsFromShellCmd(summary)) {
              bumpFile(fp.path, fp.op);
            }
            stepCat = /\b(grep|rg|find|cat|sed|head|tail)\b/.test(prog) ? "files" : "commands";
          }

          cmdList.push({
            id: blk.id,
            step: stepSeq,
            toolName: prog,
            summary: summary.slice(0, 120),
            category: isEdit ? "edit" : isSearch ? "search" : isRead ? "file" : "command",
            isWb: /\bwb\b/.test(summary),
            isError: isErr,
            linesCount: blk.linesCount,
            content: blk.content,
          });
        } else if (blk.kind === "error") {
          stepCat = "commands";
        }

        if (stepCat && bLen > 0) {
          rawStepSeq++;
          logSteps.push({
            stepIndex: rawStepSeq,
            label: `#${rawStepSeq}`,
            tokens: tok,
            bytes: bLen,
            linesCount: blk.linesCount,
            category: stepCat,
            categoryLabel: t(language, `audit.cat.${stepCat}` as MessageKey),
            color: CONTEXT_CATEGORY_COLORS[stepCat],
            summary: `${blk.title}${blk.summary ? `: ${blk.summary}` : ""}`,
          });
        }
      }
    }

    // Honest captured activity volumes — never rescaled to fake cumulative totals
    const categories: ContextCategorySlice[] = (
      ["system", "handoff", "files", "commands", "thinking", "reply"] as const
    ).map((key) => ({
      key,
      label: t(language, `audit.cat.${key}` as MessageKey),
      color: CONTEXT_CATEGORY_COLORS[key],
      bytes: weights[key].bytes,
      tokens: weights[key].tokens,
      count: weights[key].count,
    }));
    const totalCapturedBytes = categories.reduce((acc, c) => acc + c.bytes, 0);
    const totalCapturedTokens = categories.reduce((acc, c) => acc + c.tokens, 0);

    const files = Array.from(fileMap.values()).sort((a, b) => b.total - a.total || a.path.localeCompare(b.path));
    const toolDist = Array.from(toolMap.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    return {
      categories,
      totalCapturedBytes,
      totalCapturedTokens,
      realTurns,
      compactions,
      logSteps,
      files,
      toolDist,
      commands: cmdList,
    };
}

export type RunAnalytics = ReturnType<typeof deriveRunAnalytics>;
