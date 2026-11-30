import { QueryClientContext } from "@tanstack/react-query";
import { diffLines } from "diff";
import {
  Activity,
  ArrowRight,
  Check,
  CircleOff,
  Clock,
  Cpu,
  Eye,
  FileEdit,
  FileText,
  GitBranch,
  Layers,
  Lightbulb,
  Loader2,
  Search,
  ShieldCheck,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import type {
  AgentRunRecord,
  RequirementDetail,
  RunTraceEvent,
  TimelineEvent,
} from "../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t, type MessageKey, type UiLanguage } from "../i18n.ts";
import { parseConsoleLog, reconstructAgyTraceEvents } from "../lib/consoleFormat.ts";
import {
  hydrateRunLog,
  hydrateRunTrace,
  openHandoff,
  openRunConsole,
  useHubStateQuery,
  useProjectQuery,
  useRequirementRunsQuery,
  useRunContextQuery,
} from "../queries.ts";
import {
  AGENT_RUN_TONE,
  formatBytes,
  formatDateTime,
  formatDurationHuman,
  formatPercent,
  formatTokenCount,
  formatUsd,
  matchesRequirementRunScope,
  resolveRequirementRunScope,
} from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import {
  CompositionBar,
  ContextGrowthChart,
  DonutRingChart,
  StackedBarChart,
  StepPayloadChart,
  type ContextTurnPoint,
  type DonutSegment,
  type StackedBarDatum,
  type StepPayloadPoint,
} from "./Charts.tsx";
import { Icon } from "./Icon.tsx";
import { MarkdownView } from "./Primitives.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "./ui/radio-group.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";

function mapRunToneToBadge(tone: "info" | "success" | "warning" | "danger" | "neutral") {
  if (tone === "danger") return "error" as const;
  if (tone === "neutral") return "secondary" as const;
  return tone;
}

type InspectorTab = "usage" | "activity" | "context";
type TimelineFilter = "all" | "agent" | "review" | "verify" | "system";
type ContextSubView = "diff" | "handoff" | "prompt";
type FileFilter = "all" | "read" | "write" | "search";
type CommandFilter = "all" | "edits" | "wb" | "errors";

type ContextCategoryKey = "system" | "handoff" | "files" | "commands" | "thinking" | "reply";

interface ContextCategorySlice {
  key: ContextCategoryKey;
  label: string;
  color: string;
  bytes: number;
  tokens: number;
  count: number;
}

interface FileActivityItem {
  path: string;
  reads: number;
  writes: number;
  searches: number;
  total: number;
}

interface ToolDistItem {
  name: string;
  count: number;
  errors: number;
}

interface CommandExecItem {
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

function categoryIcon(key: ContextCategoryKey) {
  switch (key) {
    case "system":
      return ShieldCheck;
    case "handoff":
      return FileText;
    case "files":
      return Search;
    case "commands":
      return Terminal;
    case "thinking":
      return Lightbulb;
    case "reply":
      return FileEdit;
  }
}

const CONTEXT_CATEGORY_COLORS: Record<ContextCategoryKey, string> = {
  system: "#6366f1",
  handoff: "#06b6d4",
  files: "#10b981",
  commands: "#f59e0b",
  thinking: "#8b5cf6",
  reply: "#ec4899",
};

function handoffModeLabel(language: UiLanguage, mode?: AgentRunRecord["handoffMode"]): string {
  if (mode === "native_resume") return t(language, "audit.handoff.nativeResume");
  if (mode === "fresh_handoff") return t(language, "audit.handoff.freshHandoff");
  return t(language, "audit.handoff.firstRun");
}

function timelineCategory(ev: TimelineEvent): TimelineFilter {
  if (ev.kind.startsWith("review_") || ev.kind === "design_review_submitted") return "review";
  if (ev.kind.startsWith("verification_") || ev.kind === "verified" || ev.kind === "manual_checked") return "verify";
  if (ev.kind === "agent_run_started" || ev.kind === "agent_run_finished" || ev.kind === "agent_handoff" || ev.actor === "agent") {
    return "agent";
  }
  return "system";
}

function RunInspectorSection({
  d,
  reqId,
  runs,
  inspectedRun,
}: {
  d: RequirementDetail;
  reqId: string;
  runs: AgentRunRecord[];
  inspectedRun: AgentRunRecord;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const [subTab, setSubTab] = useState<InspectorTab>("usage");
  const [chartMode, setChartMode] = useState<"area" | "bars">("area");
  const [contextView, setContextView] = useState<ContextSubView>("handoff");
  const [fileFilter, setFileFilter] = useState<FileFilter>("all");
  const [cmdFilter, setCmdFilter] = useState<CommandFilter>("all");
  const [expandedCmdIds, setExpandedCmdIds] = useState<Record<string, boolean>>({});

  const rawLog = useStreamStore((s) => s.liveRunLogs[inspectedRun.id] ?? "");
  const isLogHydrated = useStreamStore((s) => Boolean(s.logHydrated[inspectedRun.id]));
  const traceState = useStreamStore((s) => s.runTraces[inspectedRun.id]);

  const { data: ctxData, isLoading: ctxLoading } = useRunContextQuery(
    activeProjectId,
    reqId,
    inspectedRun.id,
    true,
  );
  const parentRun = inspectedRun.parentRunId ? runs.find((r) => r.id === inspectedRun.parentRunId) ?? null : null;
  const { data: parentCtxData } = useRunContextQuery(
    activeProjectId,
    reqId,
    parentRun?.id ?? null,
    subTab === "context" && Boolean(parentRun?.id) && contextView === "diff",
  );

  useEffect(() => {
    if (!isLogHydrated) {
      void hydrateRunLog(reqId, inspectedRun.id, false);
    }
    if (!traceState?.hydrated) {
      void hydrateRunTrace(reqId, inspectedRun.id, false);
    }
  }, [reqId, inspectedRun.id, isLogHydrated, traceState?.hydrated]);

  const runContext = ctxData?.hasContext ? ctxData.context : undefined;
  const handoffSeed = runContext?.handoffMarkdown ?? "";
  const handoffTotalBytes = runContext?.handoffTotalBytes;
  const handoffEstTokens = runContext?.handoffEstTokens;
  const handoffSectionsCount = runContext?.sections?.length;
  const usage = inspectedRun.usage;

  const analytics = useMemo(() => {
    const rawEvents = traceState?.events ?? [];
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
  }, [traceState?.events, rawLog, handoffSeed, handoffTotalBytes, handoffEstTokens, handoffSectionsCount, language]);

  // Reported usage is independent of captured trace/log activity.
  const exactTokenSegments = useMemo<DonutSegment[]>(() => {
    if (!usage || usage.totalTokens <= 0) return [];
    return [
      {
        key: "cacheRead",
        label: t(language, "audit.tok.cacheRead"),
        value: usage.cacheReadTokens,
        color: "#10b981",
        hint: formatTokenCount(usage.cacheReadTokens),
      },
      {
        key: "uncachedInput",
        label: t(language, "audit.tok.uncachedIn"),
        value: usage.uncachedInputTokens,
        color: "var(--accent)",
        hint: formatTokenCount(usage.uncachedInputTokens),
      },
      {
        key: "cacheWrite",
        label: t(language, "audit.tok.cacheWrite"),
        value: usage.cacheWriteTokens,
        color: "#06b6d4",
        hint: formatTokenCount(usage.cacheWriteTokens),
      },
      {
        key: "output",
        label: t(language, "audit.tok.output"),
        value: usage.outputTokens,
        color: "#ec4899",
        hint: formatTokenCount(usage.outputTokens),
      },
      {
        key: "reasoning",
        label: t(language, "audit.tok.reasoning"),
        value: usage.reasoningTokens,
        color: "#8b5cf6",
        hint: formatTokenCount(usage.reasoningTokens),
      },
    ].filter((s) => s.value > 0);
  }, [usage, language]);

  const donutSegments = useMemo<DonutSegment[]>(() => {
    if (exactTokenSegments.length > 0) return exactTokenSegments;
    return analytics.categories.map((c) => ({
      key: c.key,
      label: c.label,
      value: c.bytes,
      color: c.color,
      hint: `${formatBytes(c.bytes)} · ~${formatTokenCount(c.tokens)}`,
    }));
  }, [exactTokenSegments, analytics.categories]);

  const turnBars = useMemo<StackedBarDatum[]>(() => {
    if (chartMode !== "bars") return [];
    return analytics.realTurns.map((pt) => ({
      key: String(pt.turnIndex),
      label: `#${pt.turnIndex}`,
      tooltip: pt.toolsSummary ? `Turn #${pt.turnIndex} · ${pt.toolsSummary}` : `Turn #${pt.turnIndex}`,
      segments: [
        {
          key: "cacheRead",
          label: t(language, "audit.tok.cacheRead"),
          value: pt.cacheReadTokens ?? 0,
          color: "#10b981",
        },
        {
          key: "uncachedInput",
          label: t(language, "audit.tok.uncachedIn"),
          value: pt.uncachedInputTokens ?? Math.max(0, pt.contextTokens - (pt.cacheReadTokens ?? 0)),
          color: "var(--accent)",
        },
        {
          key: "output",
          label: t(language, "audit.tok.output"),
          value: pt.outputTokens ?? 0,
          color: "#ec4899",
        },
        {
          key: "reasoning",
          label: t(language, "audit.tok.reasoning"),
          value: pt.reasoningTokens ?? 0,
          color: "#8b5cf6",
        },
      ],
    }));
  }, [analytics.realTurns, chartMode, language]);

  const snapshot = runContext;

  const handoffDiffChunks = useMemo(() => {
    if (!snapshot?.handoffMarkdown || !parentCtxData?.hasContext || !parentCtxData.context?.handoffMarkdown) return null;
    return diffLines(parentCtxData.context.handoffMarkdown, snapshot.handoffMarkdown);
  }, [snapshot?.handoffMarkdown, parentCtxData]);

  const filteredFiles = useMemo(() => {
    if (fileFilter === "all") return analytics.files;
    if (fileFilter === "read") return analytics.files.filter((f) => f.reads > 0);
    if (fileFilter === "write") return analytics.files.filter((f) => f.writes > 0);
    return analytics.files.filter((f) => f.searches > 0);
  }, [analytics.files, fileFilter]);

  const filteredCommands = useMemo(() => {
    if (cmdFilter === "all") return analytics.commands;
    if (cmdFilter === "edits") return analytics.commands.filter((c) => c.category === "edit");
    if (cmdFilter === "wb") return analytics.commands.filter((c) => c.isWb);
    return analytics.commands.filter((c) => c.isError);
  }, [analytics.commands, cmdFilter]);

  const cost = inspectedRun.cost?.costSource === "unknown" ? undefined : inspectedRun.cost;
  const ctxWindow = inspectedRun.contextWindow;
  const hasRealPeak = typeof inspectedRun.peakContextTokens === "number";
  const pressureTokens = inspectedRun.peakContextTokens ?? 0;
  const pressureRatio = ctxWindow && ctxWindow > 0 ? pressureTokens / ctxWindow : undefined;
  const pressureTone = pressureRatio !== undefined && pressureRatio >= 0.85 ? "tone-danger" : pressureRatio !== undefined && pressureRatio >= 0.65 ? "tone-warning" : "";
  const hasExactBreakdown = Boolean(usage);
  const usageSourceKey: MessageKey = !usage ? "audit.notCollected"
    : inspectedRun.usageSource === "estimated" ? "audit.source.estimated"
      : inspectedRun.usageSource === "reported" ? "audit.source.reported" : "audit.usageSourceUnknown";
  const unknown = t(language, "audit.notCollected");

  return (
    <section className="doc-section audit-inspector-card" data-testid="run-inspector-panel">
      <div className="doc-section-head" style={{ flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <h3 style={{ margin: 0 }}>
            {t(language, "audit.inspectorTitle", { runId: inspectedRun.id })}
          </h3>
          <Badge variant={mapRunToneToBadge(AGENT_RUN_TONE[inspectedRun.status])}>
            {formatAgentActionLabel(language, inspectedRun.action)} · {formatAgentStatusLabel(language, inspectedRun.status)}
          </Badge>
          <span className="muted xs">
            {inspectedRun.harness} / {inspectedRun.effectiveModel ?? inspectedRun.model}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <SegmentedControl
            size="sm"
            render={
              <RadioGroupPrimitive
                className="flex items-center"
                value={subTab}
                onValueChange={(next) => next && setSubTab(next as InspectorTab)}
              />
            }
          >
            {(["usage", "activity", "context"] as const).map((tab) => (
              <SegmentedControlItem
                key={tab}
                render={<RadioPrimitive.Root value={tab} data-testid={`inspector-tab-${tab}`} />}
              >
                {t(language, `audit.tab.${tab}` as MessageKey)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="inspector-open-drawer-btn"
            onClick={() => void openRunConsole(reqId, inspectedRun.id)}
          >
            {t(language, "timeline.viewOutput")}
          </Button>
        </div>
      </div>

      {subTab === "usage" && (
        <div className="audit-usage-pane" data-testid="inspector-pane-usage">
          <div className="audit-metrics-grid">
            <div className="audit-metric-box">
              {hasRealPeak ? (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <span className="muted xs">{t(language, "audit.contextPressure")}</span>
                    <Badge size="sm" variant={inspectedRun.usageSource === "estimated" ? "warning" : "secondary"}>{t(language, inspectedRun.usageSource === "estimated" ? "audit.source.estimated" : inspectedRun.usageSource === "reported" ? "audit.source.reported" : "audit.usageSourceUnknown")}</Badge>
                  </div>
                  <div className="audit-metric-val">
                    {pressureRatio === undefined ? unknown : `${Math.round(pressureRatio * 100)}%`}{" "}
                    <span className="muted xs">({formatTokenCount(pressureTokens)})</span>
                  </div>
                  {pressureRatio !== undefined && <div className="audit-pressure-bar">
                    <div
                      className={`audit-pressure-fill ${pressureTone}`}
                      style={{ width: `${Math.min(100, Math.max(pressureTokens > 0 ? 3 : 0, Math.round(pressureRatio * 100)))}%` }}
                    />
                  </div>}
                  <div className="muted xs" style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                    <span>{ctxWindow ? t(language, "audit.windowCap", { window: formatTokenCount(ctxWindow) }) : t(language, "audit.windowUnknown")}</span>
                    {(inspectedRun.compactionCount ?? 0) > 0 && (
                      <span>{t(language, "audit.compactionCount", { count: inspectedRun.compactionCount ?? 0 })}</span>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <span className="muted xs">{t(language, "audit.sessionTotalTokens")}</span>
                    <Badge size="sm" variant="secondary">{t(language, usageSourceKey)}</Badge>
                  </div>
                  <div className="audit-metric-val">
                    {usage ? formatTokenCount(usage.totalTokens) : unknown}
                  </div>
                  <div className="muted xs" style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                    <span>{ctxWindow ? t(language, "audit.windowCap", { window: formatTokenCount(ctxWindow) }) : t(language, "audit.windowUnknown")}</span>
                    <span>{t(language, "audit.turnsTools")}: {inspectedRun.turnsCount ?? unknown}/{inspectedRun.toolCallsCount ?? unknown}</span>
                  </div>
                </>
              )}
            </div>

            <div className="audit-metric-box">
              <div className="flex items-center justify-between gap-2">
                <span className="muted xs">{t(language, "audit.tokens")}</span>
                <Badge size="sm" variant={inspectedRun.usageSource === "estimated" ? "warning" : "secondary"}>{t(language, usageSourceKey)}</Badge>
              </div>
              <div className="audit-metric-val">{usage ? formatTokenCount(usage.totalTokens) : unknown}</div>
              {usage && <div className="muted xs">
                {t(language, "audit.tok.uncachedIn")} {formatTokenCount(usage.uncachedInputTokens)} · {t(language, "audit.tok.cacheRead")} {formatTokenCount(usage.cacheReadTokens)} · {t(language, "audit.tok.output")} {formatTokenCount(usage.outputTokens)}
                {usage.reasoningTokens ? ` · ${t(language, "audit.tok.reasoning")} ${formatTokenCount(usage.reasoningTokens)}` : ""}
              </div>}
              {usage && inspectedRun.usageSource === "reported" && usage.inputTokens > 0 && (
                <div className="xs" style={{ marginTop: 4 }}>
                  {t(language, "audit.cacheHitRate")}:{" "}
                  <strong>{formatPercent(usage.cacheReadTokens / usage.inputTokens)}</strong>
                </div>
              )}
            </div>

            <div className="audit-metric-box">
              <div className="flex items-center justify-between gap-2">
                <span className="muted xs">{t(language, "audit.dualCost")}</span>
                <Badge size="sm" variant={cost?.costSource === "estimated" ? "warning" : "secondary"}>
                  {t(language, !cost ? "audit.notCollected" : cost.costSource === "estimated" ? "audit.estimatedCostTag" : cost.costSource === "free" ? "insights.billing.free" : "audit.reportedCostTag")}
                </Badge>
              </div>
              <div className="audit-metric-val">
                {cost ? formatUsd(cost.apiCostUsd) : unknown}{" "}
                {cost && <span className="muted xs">/ {t(language, "audit.equivShort")} {formatUsd(cost.equivalentCostUsd)}</span>}
              </div>
              <div className="muted xs">
                {t(language, "audit.pool")}: <strong>{inspectedRun.quotaPool ?? cost?.quotaPool ?? "—"}</strong> ·{" "}
                {inspectedRun.billingMode || cost?.billingMode ? t(language, `insights.billing.${inspectedRun.billingMode ?? cost?.billingMode}` as MessageKey) : unknown} ·{" "}
                {formatDurationHuman(inspectedRun.durationMs)}
              </div>
            </div>
          </div>

          <div className="audit-section-card" data-testid="context-composition-grid">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{t(language, "audit.compositionTitle")}</strong>
                <Badge size="sm" variant="secondary">
                  {hasExactBreakdown ? t(language, inspectedRun.usageSource === "estimated" ? "audit.estimatedUsageSplit" : inspectedRun.usageSource === "reported" ? "audit.exactUsageSplit" : "audit.recordedUsageSplit") : t(language, "audit.capturedPayloadTitle")}
                </Badge>
              </div>
              <span className="muted xs">
                {t(language, "audit.capturedPayloadTitle")}: {runContext || analytics.totalCapturedBytes > 0 ? `${formatBytes(analytics.totalCapturedBytes)} (~${formatTokenCount(analytics.totalCapturedTokens)} tok)` : unknown}
              </span>
            </div>

            <div className="composition-bar" role="img" aria-label="Captured payload composition bar">
              {analytics.categories.map((cat) => {
                if (cat.bytes <= 0 || analytics.totalCapturedBytes <= 0) return null;
                const pct = (cat.bytes / analytics.totalCapturedBytes) * 100;
                return (
                  <div
                    key={cat.key}
                    className="composition-seg"
                    style={{ width: `${pct}%`, background: cat.color }}
                    title={`${cat.label}: ${formatBytes(cat.bytes)} (~${formatTokenCount(cat.tokens)} tok, ${Math.round(pct)}%)`}
                  />
                );
              })}
            </div>

            <div className="audit-composition-layout">
              <DonutRingChart
                segments={donutSegments}
                centerValue={
                  hasExactBreakdown
                    ? formatTokenCount(usage?.totalTokens ?? 0)
                    : runContext || analytics.totalCapturedBytes > 0 ? formatBytes(analytics.totalCapturedBytes) : unknown
                }
                centerLabel={hasExactBreakdown ? t(language, "audit.compositionTotal") : t(language, "audit.capturedPayloadTitle")}
                size={146}
              />

              <div className="audit-cat-grid">
                {analytics.categories.map((cat) => {
                  const CatGlyph = categoryIcon(cat.key);
                  const pct =
                    analytics.totalCapturedBytes > 0
                      ? Math.round((cat.bytes / analytics.totalCapturedBytes) * 100)
                      : 0;
                  return (
                    <div key={cat.key} className="audit-cat-card" data-testid={`context-cat-${cat.key}`}>
                      <div className="audit-cat-head">
                        <span className="audit-cat-title">
                          <span
                            className="audit-cat-icon"
                            style={{ background: `${cat.color}20`, color: cat.color }}
                          >
                            <Icon icon={CatGlyph} size={14} />
                          </span>
                          <span>{cat.label}</span>
                        </span>
                        <Badge size="sm" variant="secondary">{runContext || analytics.totalCapturedBytes > 0 ? `${pct}%` : "—"}</Badge>
                      </div>
                      <div className="flex items-baseline justify-between gap-2">
                        <strong>{runContext || analytics.totalCapturedBytes > 0 ? formatBytes(cat.bytes) : unknown}</strong>
                        <span className="muted xs">
                          {runContext || analytics.totalCapturedBytes > 0 ? `~${formatTokenCount(cat.tokens)} tok · ${t(language, "audit.catCount", { count: cat.count })}` : "—"}
                        </span>
                      </div>
                      <div className="audit-cat-bar">
                        <div className="audit-cat-bar-fill" style={{ width: `${pct}%`, background: cat.color }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="audit-section-card" data-testid="audit-trend-card">
            {analytics.realTurns.length > 0 ? (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{t(language, "audit.contextStepTrend")}</strong>
                    <Badge size="sm" variant={inspectedRun.usageSource === "estimated" ? "warning" : "secondary"}>{t(language, inspectedRun.usageSource === "estimated" ? "audit.source.estimated" : inspectedRun.usageSource === "reported" ? "audit.source.reported" : "audit.usageSourceUnknown")}</Badge>
                  </div>
                  <SegmentedControl
                    size="sm"
                    render={
                      <RadioGroupPrimitive
                        className="flex items-center"
                        value={chartMode}
                        onValueChange={(next) => next && setChartMode(next as "area" | "bars")}
                      />
                    }
                  >
                    <SegmentedControlItem render={<RadioPrimitive.Root value="area" data-testid="audit-chart-mode-area" />}>
                      {t(language, "audit.chartMode.area")}
                    </SegmentedControlItem>
                    <SegmentedControlItem render={<RadioPrimitive.Root value="bars" data-testid="audit-chart-mode-bars" />}>
                      {t(language, "audit.chartMode.bars")}
                    </SegmentedControlItem>
                  </SegmentedControl>
                </div>
                {chartMode === "area" ? (
                  <ContextGrowthChart
                    turns={analytics.realTurns}
                    contextWindow={ctxWindow}
                    compactions={analytics.compactions}
                    emptyText={t(language, "audit.noTurnMetrics")}
                    cacheLabel={t(language, "audit.tok.cacheRead")}
                    uncachedLabel={t(language, "audit.tok.uncachedIn")}
                  />
                ) : (
                  <StackedBarChart
                    data={turnBars}
                    formatValue={formatTokenCount}
                    emptyText={t(language, "audit.noTurnMetrics")}
                  />
                )}
              </>
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{t(language, "audit.stepPayloadTitle")}</strong>
                    <Badge size="sm" variant="secondary">{t(language, "audit.source.logSteps")}</Badge>
                  </div>
                  <span className="muted xs">{t(language, "audit.stepPayloadHint")}</span>
                </div>
                <StepPayloadChart
                  steps={analytics.logSteps}
                  emptyText={t(language, "audit.noTurnMetrics")}
                />
              </>
            )}
          </div>
        </div>
      )}

      {subTab === "activity" && (
        <div className="audit-activity-pane" data-testid="inspector-pane-activity">
          <div className="audit-activity-grid">
            <div className="audit-activity-card" data-testid="audit-tool-distribution">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{t(language, "audit.toolDistTitle")}</strong>
                <span className="muted xs">{analytics.toolDist.length > 0 ? t(language, "audit.capturedCalls", { count: analytics.toolDist.reduce((a, b) => a + b.count, 0) }) : inspectedRun.toolCallsCount ?? unknown}</span>
              </div>
              {analytics.toolDist.length === 0 ? (
                <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.cmdEmpty")}</div>
              ) : (
                <div className="audit-dist-list">
                  {analytics.toolDist.slice(0, 12).map((item) => {
                    const maxCount = analytics.toolDist[0]?.count ?? 1;
                    const widthPct = Math.max(4, Math.round((item.count / maxCount) * 100));
                    return (
                      <div key={item.name} className="audit-dist-row">
                        <code style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{item.name}</code>
                        <div className="audit-dist-track">
                          <div className="audit-dist-fill" style={{ width: `${widthPct}%` }} />
                        </div>
                        <span className="muted">
                          {item.count}
                          {item.errors > 0 && <span className="danger-text"> ({t(language, "audit.recordedErrors", { count: item.errors })})</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="audit-activity-card" data-testid="audit-file-activity">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>{t(language, "audit.fileActivityTitle")}</strong>
                <SegmentedControl
                  size="sm"
                  render={
                    <RadioGroupPrimitive
                      className="flex items-center"
                      value={fileFilter}
                      onValueChange={(next) => next && setFileFilter(next as FileFilter)}
                    />
                  }
                >
                  {(["all", "read", "write", "search"] as const).map((f) => (
                    <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                      {t(language, `audit.fileFilter.${f}` as MessageKey)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
              {filteredFiles.length === 0 ? (
                <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.fileEmpty")}</div>
              ) : (
                <ScrollArea className="audit-file-list h-auto" overscrollContain>
                  {filteredFiles.map((f) => (
                    <div key={f.path} className="audit-file-row">
                      <span className="audit-file-path">{f.path}</span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {f.reads > 0 && (
                          <Badge size="sm" variant="secondary" title="Read">
                            <Icon icon={Eye} size={14} /> {f.reads}
                          </Badge>
                        )}
                        {f.writes > 0 && (
                          <Badge size="sm" variant="info" title="Edit / Write">
                            <Icon icon={FileEdit} size={14} /> {f.writes}
                          </Badge>
                        )}
                        {f.searches > 0 && (
                          <Badge size="sm" variant="secondary" title="Search">
                            <Icon icon={Search} size={14} /> {f.searches}
                          </Badge>
                        )}
                      </span>
                    </div>
                  ))}
                </ScrollArea>
              )}
            </div>
          </div>

          <div className="audit-activity-card" data-testid="audit-command-list">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>{t(language, "audit.commandListTitle")}</strong>
              <SegmentedControl
                size="sm"
                render={
                  <RadioGroupPrimitive
                    className="flex items-center"
                    value={cmdFilter}
                    onValueChange={(next) => next && setCmdFilter(next as CommandFilter)}
                  />
                }
              >
                {(["all", "edits", "wb", "errors"] as const).map((f) => (
                  <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                    {t(language, `audit.cmdFilter.${f}` as MessageKey)}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
            {filteredCommands.length === 0 ? (
              <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.cmdEmpty")}</div>
            ) : (
              <ScrollArea className="audit-cmd-list h-auto" overscrollContain>
                {filteredCommands.map((c) => {
                  const expanded = Boolean(expandedCmdIds[c.id]);
                  return (
                    <div key={c.id} className="audit-cmd-row">
                      <div className="audit-cmd-head">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="muted xs">#{c.step}</span>
                          <Badge size="sm" variant={c.isError ? "error" : c.category === "edit" ? "info" : "secondary"}>
                            {c.toolName}
                          </Badge>
                          {c.isWb && <Badge size="sm" variant="info">wb</Badge>}
                          <code className="xs">{c.summary}</code>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {c.durationMs !== undefined && <span className="muted xs">{formatDurationHuman(c.durationMs)}</span>}
                          {c.content && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => setExpandedCmdIds((prev) => ({ ...prev, [c.id]: !expanded }))}
                            >
                              {c.linesCount > 0 ? t(language, "console.lines", { count: c.linesCount }) : t(language, "audit.inspectDetails")}
                            </Button>
                          )}
                        </span>
                      </div>
                      {expanded && c.content && (
                        <ScrollArea className="audit-cmd-scroll h-auto" overscrollContain>
                          <pre className="audit-cmd-pre">{c.content}</pre>
                        </ScrollArea>
                      )}
                    </div>
                  );
                })}
              </ScrollArea>
            )}
          </div>
        </div>
      )}

      {subTab === "context" && (
        <div className="audit-context-pane" data-testid="inspector-pane-context">
          {ctxLoading && !snapshot ? (
            <div className="muted xs">{t(language, "common.loading")}</div>
          ) : !snapshot ? (
            <div className="audit-section-card">
              <Alert variant="warning" className="mb-2.5">
                <AlertDescription>{t(language, "audit.currentDocumentsNotice")}</AlertDescription>
              </Alert>
              {d.handoffMarkdown || d.designMarkdown || d.specMarkdown ? (
                <ScrollArea className="audit-context-scroll h-auto" data-testid="context-current-documents" overscrollContain>
                  <MarkdownView markdown={d.handoffMarkdown || d.designMarkdown || d.specMarkdown} />
                </ScrollArea>
              ) : <p className="muted">{t(language, "audit.noContextSnapshot")}</p>}
            </div>
          ) : (
            <>
              <div className="audit-kv-grid">
                <div>
                  <span className="muted xs">{t(language, "audit.handoffMode")}</span>
                  <div className="xs"><strong>{handoffModeLabel(language, snapshot.handoffMode)}</strong></div>
                </div>
                <div>
                  <span className="muted xs">{t(language, "audit.dispatchReason")}</span>
                  <div className="xs"><strong>{snapshot.dispatchReason}</strong></div>
                </div>
                <div>
                  <span className="muted xs">{t(language, "audit.promptFootprint")}</span>
                  <div className="xs">
                    <strong>
                      ~{formatTokenCount(snapshot.promptEstTokens)} tok ({formatBytes(snapshot.promptBytes)})
                    </strong>
                  </div>
                </div>
                {snapshot.resumedSessionId && (
                  <div>
                    <span className="muted xs">{t(language, "audit.resumedSession")}</span>
                    <div className="xs"><code>{snapshot.resumedSessionId}</code></div>
                  </div>
                )}
              </div>

              {snapshot.routeCandidates.length > 0 && (
                <div className="audit-route-candidates">
                  <div className="muted xs" style={{ marginBottom: 4 }}>{t(language, "audit.routeCandidates")}</div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {snapshot.routeCandidates.map((cand, idx) => {
                      const isPicked =
                        cand.harness === snapshot.selectedTarget.harness &&
                        cand.model === snapshot.selectedTarget.model;
                      return (
                        <Badge
                          key={`${cand.harness}-${cand.model}-${idx}`}
                          size="sm"
                          variant={isPicked ? "success" : "secondary"}
                        >
                          {cand.harness}/{cand.model}
                          {cand.reasoningEffort ? ` (${cand.reasoningEffort})` : ""}
                          {!isPicked && cand.skippedReason ? ` · ${cand.skippedReason}` : ""}
                        </Badge>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ marginTop: 10 }}>
                <div className="muted xs" style={{ marginBottom: 6 }}>{t(language, "audit.handoffComposition")}</div>
                <CompositionBar
                  sections={snapshot.sections}
                  totalBytes={snapshot.handoffTotalBytes}
                  budgetBytes={snapshot.handoffBudgetBytes}
                />
                <div className="audit-section-table">
                  {snapshot.sections.map((s) => (
                    <div key={s.key} className="audit-section-row xs">
                      <span>{s.label}</span>
                      <span className="muted">
                        ~{formatTokenCount(s.estTokens)} tok · {formatBytes(s.finalBytes)}
                        {s.truncated && (
                          <Badge size="sm" variant="warning" className="ms-1.5">
                            {t(language, "audit.trimmedFrom", { raw: formatBytes(s.rawBytes) })}
                          </Badge>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="audit-context-view-bar">
                <SegmentedControl
                  size="sm"
                  render={
                    <RadioGroupPrimitive
                      className="flex items-center"
                      value={contextView}
                      onValueChange={(next) => next && setContextView(next as ContextSubView)}
                    />
                  }
                >
                  <SegmentedControlItem render={<RadioPrimitive.Root value="handoff" />}>
                    {t(language, "audit.viewHandoffMd")}
                  </SegmentedControlItem>
                  <SegmentedControlItem render={<RadioPrimitive.Root value="prompt" />}>
                    {t(language, "audit.viewFullPrompt")}
                  </SegmentedControlItem>
                  {parentRun && (
                    <SegmentedControlItem render={<RadioPrimitive.Root value="diff" data-testid="handoff-diff-btn" />}>
                      {t(language, "audit.viewHandoffDiff")}
                    </SegmentedControlItem>
                  )}
                </SegmentedControl>
              </div>

              {contextView === "handoff" && (
                <ScrollArea className="audit-context-scroll h-auto" data-testid="context-handoff-md" overscrollContain>
                  <MarkdownView markdown={snapshot.handoffMarkdown} />
                </ScrollArea>
              )}
              {contextView === "prompt" && (
                <ScrollArea className="audit-context-code-scroll h-auto" overscrollContain>
                  <pre className="audit-context-pre" data-testid="context-full-prompt">
                    {snapshot.promptText}
                  </pre>
                </ScrollArea>
              )}
              {contextView === "diff" && (
                <div className="audit-context-diff" data-testid="context-handoff-diff">
                  {!handoffDiffChunks ? (
                    <div className="muted xs">{t(language, "audit.noParentContextDiff")}</div>
                  ) : (
                    <ScrollArea className="audit-context-code-scroll h-auto" overscrollContain>
                      <pre className="audit-diff-pre">
                        {handoffDiffChunks.map((part, idx) => (
                          <span
                            key={idx}
                            className={part.added ? "diff-add" : part.removed ? "diff-del" : "diff-ctx"}
                          >
                            {part.value}
                          </span>
                        ))}
                      </pre>
                    </ScrollArea>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function LiveRunsMerge({
  reqId,
  initialRuns,
  children,
}: {
  reqId: string;
  initialRuns: AgentRunRecord[];
  children: (runs: AgentRunRecord[]) => React.ReactNode;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const liveRunMetrics = useStreamStore((s) => s.liveRunMetrics);
  const { data: hub } = useHubStateQuery();
  const projectId = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectId);
  const scope = useMemo(() => resolveRequirementRunScope({
    activeProjectId,
    hubActiveProjectId: hub?.activeProjectId,
    projectRoot: project?.root,
    projects: hub?.projects,
  }), [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root]);
  const { data: fetchedRuns } = useRequirementRunsQuery(projectId, reqId, true);

  const mergedRuns = useMemo(() => {
    const byId = new Map<string, AgentRunRecord>();
    for (const r of initialRuns) byId.set(r.id, r);
    for (const r of fetchedRuns ?? []) byId.set(r.id, r);
    for (const r of Object.values(activeRuns)) {
      if (r.requirementId === reqId && matchesRequirementRunScope(r, scope)) byId.set(r.id, r);
    }
    const list = Array.from(byId.values()).map((r) => {
      const m = liveRunMetrics[r.id];
      return m ? { ...r, ...m } : r;
    });
    return list.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  }, [initialRuns, fetchedRuns, activeRuns, liveRunMetrics, reqId, scope]);

  return <>{children(mergedRuns)}</>;
}

function TimelineRunsTabInner({
  d,
  runs,
  hasQueryClient,
}: {
  d: RequirementDetail;
  runs: AgentRunRecord[];
  hasQueryClient: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const setInspectedRunId = useUiStore((s) => s.setInspectedRunId);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("all");

  const events = useMemo(() => {
    const rev = [...d.state.timeline].reverse();
    if (timelineFilter === "all") return rev;
    return rev.filter((ev) => timelineCategory(ev) === timelineFilter);
  }, [d.state.timeline, timelineFilter]);

  return (
    <div className="doc-flow">
      {runs.length > 0 && (
        <section className="doc-section">
          <div className="doc-section-head">
            <h3>{t(language, "timeline.runs")}</h3>
            <Button size="xs" variant="ghost" type="button" onClick={() => void openHandoff(d.state.id)}>
              {t(language, "timeline.viewHandoff")}
            </Button>
          </div>
          {runs.map((r) => (
            <div
              key={r.id}
              className="timeline-item"
              data-testid={`timeline-run-row-${r.id}`}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Badge size="sm" variant={mapRunToneToBadge(AGENT_RUN_TONE[r.status])}>
                  <Icon
                    icon={
                      r.status === "running"
                        ? Loader2
                        : r.status === "succeeded"
                          ? Check
                          : r.status === "cancelled"
                            ? CircleOff
                            : X
                    }
                    size={14}
                    className={r.status === "running" ? "spin" : undefined}
                  />{" "}
                  {formatAgentActionLabel(language, r.action)} · {formatAgentStatusLabel(language, r.status)}
                </Badge>
                <strong className="font-mono text-[12.5px]">
                  {r.harness} / {r.model}
                </strong>
                {r.modelFallback && r.effectiveModel && (
                  <Badge size="sm" variant="warning">
                    {t(language, "timeline.actual", { model: r.effectiveModel })}
                  </Badge>
                )}
                <span className="muted xs tabular-nums">
                  {formatDurationHuman(r.durationMs)}
                </span>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {hasQueryClient && (
                  <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    data-testid={`timeline-inspect-run-btn-${r.id}`}
                    onClick={() => {
                      setInspectedRunId(r.id);
                      setWorkspaceTab("audit");
                    }}
                  >
                    {t(language, "audit.inspectDetails")}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  data-testid={`view-run-output-btn-${r.id}`}
                  onClick={() => void openRunConsole(d.state.id, r.id)}
                >
                  {t(language, "timeline.viewOutput")}
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="doc-section">
        <div className="doc-section-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <h3>{t(language, "timeline.title")}</h3>
          <SegmentedControl
            size="sm"
            render={
              <RadioGroupPrimitive
                className="flex items-center"
                value={timelineFilter}
                onValueChange={(next) => next && setTimelineFilter(next as TimelineFilter)}
              />
            }
          >
            {(["all", "agent", "review", "verify", "system"] as const).map((f) => (
              <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                {t(language, `audit.timelineFilter.${f}` as MessageKey)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        <div className="timeline-rail">
          {events.map((ev, i) => {
            const cat = timelineCategory(ev);
            return (
              <div key={`${ev.at}-${i}`} className="timeline-item timeline-rail-item">
                <span className={`timeline-rail-dot tone-${cat}`} aria-hidden="true" />
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong className="text-[13px] font-medium">{ev.summary}</strong>
                    {ev.runId && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setInspectedRunId(ev.runId!);
                          void openRunConsole(d.state.id, ev.runId!);
                        }}
                      >
                        <Icon icon={Terminal} size={14} /> {ev.runId.slice(-6)}
                      </Button>
                    )}
                  </div>
                  <span className="muted text-xs tabular-nums">
                    {formatDateTime(ev.at, language)}
                  </span>
                </div>
                {ev.detail && (
                  <div className="muted text-xs mt-1">
                    {ev.detail}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function ExecutionAuditTabInner({
  d,
  runs,
  hasQueryClient,
}: {
  d: RequirementDetail;
  runs: AgentRunRecord[];
  hasQueryClient: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const inspectedRunId = useUiStore((s) => s.inspectedRunId);
  const setInspectedRunId = useUiStore((s) => s.setInspectedRunId);

  const inspectedRun = useMemo(() => {
    if (runs.length === 0) return null;
    if (inspectedRunId) {
      const hit = runs.find((r) => r.id === inspectedRunId);
      if (hit) return hit;
    }
    return runs[0] ?? null;
  }, [runs, inspectedRunId]);

  const totals = useMemo(() => {
    let tokens = 0;
    let cacheRead = 0;
    let inputTokens = 0;
    let apiCost = 0;
    let equivCost = 0;
    let durationMs = 0;
    let toolCalls = 0;
    let toolErrors = 0;
    let compactions = 0;
    const coverage = { usageRuns: 0, estimatedUsageRuns: 0, unknownUsageSourceRuns: 0, costRuns: 0, estimatedCostRuns: 0, toolRuns: 0, toolErrorRuns: 0, compactionRuns: 0 };
    for (const r of runs) {
      if (r.usage) {
        coverage.usageRuns++;
        if (r.usageSource === "estimated") coverage.estimatedUsageRuns++;
        else if (r.usageSource !== "reported") coverage.unknownUsageSourceRuns++;
      }
      if (r.cost && r.cost.costSource !== "unknown") {
        coverage.costRuns++;
        if (r.cost.costSource === "estimated") coverage.estimatedCostRuns++;
        apiCost += r.cost.apiCostUsd;
        equivCost += r.cost.equivalentCostUsd;
      }
      if (r.toolCallsCount !== undefined) coverage.toolRuns++;
      if (r.toolErrorCount !== undefined) coverage.toolErrorRuns++;
      if (r.compactionCount !== undefined) coverage.compactionRuns++;
      tokens += r.usage?.totalTokens ?? 0;
      if (r.usageSource === "reported") {
        cacheRead += r.usage?.cacheReadTokens ?? 0;
        inputTokens += r.usage?.inputTokens ?? 0;
      }
      durationMs += r.durationMs ?? 0;
      toolCalls += r.toolCallsCount ?? 0;
      toolErrors += r.toolErrorCount ?? 0;
      compactions += r.compactionCount ?? 0;
    }
    return {
      tokens,
      cacheHitRate: inputTokens > 0 ? cacheRead / inputTokens : null,
      apiCost,
      equivCost,
      durationMs,
      toolCalls,
      toolErrors,
      compactions,
      coverage,
    };
  }, [runs]);

  if (runs.length === 0) {
    return (
      <div className="py-10 text-center text-sm text-muted-foreground" data-testid="audit-empty-state">
        {t(language, "audit.emptyRuns")}
      </div>
    );
  }

  return (
    <>
      <div className="audit-summary-strip" data-testid="req-audit-summary">
        <div className="audit-sum-pill">
          <span className="muted text-xs inline-flex items-center gap-1">
            <Icon icon={Activity} size={14} /> {t(language, "audit.runsLabel")}
          </span>
          <strong className="text-[14px] tabular-nums">{runs.length}</strong>
        </div>
        <div className="audit-sum-pill">
          <span className="muted text-xs inline-flex items-center gap-1">
            <Icon icon={Cpu} size={14} /> {t(language, "audit.tokens")}
          </span>
          <strong className="text-[14px] tabular-nums">
            {totals.coverage.usageRuns > 0 ? formatTokenCount(totals.tokens) : t(language, "audit.notCollected")}{" "}
            {totals.coverage.usageRuns > 0 && <span className="text-xs font-normal text-muted-foreground">
              ({t(language, "audit.cacheShort")} {totals.cacheHitRate !== null ? formatPercent(totals.cacheHitRate) : "—"})
            </span>}
          </strong>
          <span className="muted xs">{t(language, "audit.usageCoverage", { reported: totals.coverage.usageRuns - totals.coverage.estimatedUsageRuns - totals.coverage.unknownUsageSourceRuns, estimated: totals.coverage.estimatedUsageRuns, unknown: totals.coverage.unknownUsageSourceRuns, total: runs.length })}</span>
        </div>
        <div className="audit-sum-pill">
          <span className="muted text-xs">{t(language, "audit.dualCost")}</span>
          <strong className="text-[14px] tabular-nums">
            {totals.coverage.costRuns > 0 ? formatUsd(totals.apiCost) : t(language, "audit.notCollected")}{" "}
            {totals.coverage.costRuns > 0 && <span className="text-xs font-normal text-muted-foreground">
              / {t(language, "audit.equivShort")} {formatUsd(totals.equivCost)}
            </span>}
          </strong>
          <span className="muted xs">{t(language, "audit.costCoverage", { reported: totals.coverage.costRuns - totals.coverage.estimatedCostRuns, estimated: totals.coverage.estimatedCostRuns, total: runs.length })}</span>
        </div>
        <div className="audit-sum-pill">
          <span className="muted text-xs inline-flex items-center gap-1">
            <Icon icon={Clock} size={14} /> {t(language, "audit.cumulativeDuration")}
          </span>
          <strong className="text-[14px] tabular-nums">{formatDurationHuman(totals.durationMs)}</strong>
        </div>
        <div className="audit-sum-pill">
          <span className="muted text-xs inline-flex items-center gap-1">
            <Icon icon={Wrench} size={14} /> {t(language, "audit.toolsLabel")}
          </span>
          <strong className="text-[14px] tabular-nums">
            {totals.coverage.toolRuns > 0 ? totals.toolCalls : t(language, "audit.notCollected")}
            {totals.coverage.toolErrorRuns > 0 && (
              <span className="text-xs font-normal text-muted-foreground"> ({t(language, "audit.recordedErrors", { count: totals.toolErrors })})</span>
            )}
          </strong>
          <span className="muted xs">{t(language, "audit.toolCoverage", { known: totals.coverage.toolRuns, total: runs.length })}</span>
          <span className="muted xs">{t(language, "audit.errorCoverage", { known: totals.coverage.toolErrorRuns, total: runs.length })}</span>
        </div>
        <div className="audit-sum-pill">
          <span className="muted text-xs inline-flex items-center gap-1">
            <Icon icon={Layers} size={14} /> {t(language, "audit.compactionsLabel")}
          </span>
          <strong className="text-[14px] tabular-nums">
            {totals.coverage.compactionRuns > 0 ? totals.compactions : t(language, "audit.notCollected")}
          </strong>
          <span className="muted xs">{t(language, "audit.compactionCoverage", { known: totals.coverage.compactionRuns, total: runs.length })}</span>
        </div>
      </div>

      <section className="doc-section">
        <div className="doc-section-head">
          <h3>{t(language, "audit.runsTableTitle")}</h3>
          <Button size="xs" variant="ghost" type="button" onClick={() => void openHandoff(d.state.id)}>
            {t(language, "timeline.viewHandoff")}
          </Button>
        </div>
        {runs.map((r) => {
          const selected = inspectedRun?.id === r.id;
          const isEstimated = r.usageSource === "estimated";
          const runCost = r.cost?.costSource === "unknown" ? undefined : r.cost;
          return (
            <div
              key={r.id}
              className={`timeline-item audit-run-row ${selected ? "is-selected" : ""}`}
              data-testid={`audit-run-row-${r.id}`}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Badge size="sm" variant={mapRunToneToBadge(AGENT_RUN_TONE[r.status])}>
                  <Icon
                    icon={
                      r.status === "running"
                        ? Loader2
                        : r.status === "succeeded"
                          ? Check
                          : r.status === "cancelled"
                            ? CircleOff
                            : X
                    }
                    size={14}
                    className={r.status === "running" ? "spin" : undefined}
                  />{" "}
                  {formatAgentActionLabel(language, r.action)} · {formatAgentStatusLabel(language, r.status)}
                </Badge>
                <strong className="font-mono text-[12.5px]">
                  {r.harness} / {r.model}
                </strong>
                {r.modelFallback && r.effectiveModel && (
                  <Badge size="sm" variant="warning">
                    {t(language, "timeline.actual", { model: r.effectiveModel })}
                  </Badge>
                )}
                {r.quotaPool && (
                  <Badge size="sm" variant="secondary" title={r.billingMode}>
                    {r.quotaPool} · {r.billingMode ? t(language, `insights.billing.${r.billingMode}`) : t(language, "audit.notCollected")}
                  </Badge>
                )}
                {isEstimated && (
                  <Badge size="sm" variant="warning">{t(language, "audit.estimatedUsageTag")}</Badge>
                )}
                {r.handoffMode && (
                  <span className="muted xs" style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <Icon icon={GitBranch} size={14} />
                    {handoffModeLabel(language, r.handoffMode)}
                    {r.parentRunId && (
                      <>
                        <Icon icon={ArrowRight} size={14} />
                        <code>{r.parentRunId.slice(-6)}</code>
                      </>
                    )}
                  </span>
                )}
                <span className="muted xs tabular-nums">
                  {formatDurationHuman(r.durationMs)}
                  {` · ${t(language, "audit.tokens")}: ${r.usage ? `${formatTokenCount(r.usage.totalTokens)} tok` : t(language, "audit.notCollected")}`}
                  {r.usage && r.usageSource === "reported" && r.usage.inputTokens > 0
                    ? ` (${t(language, "audit.cacheShort")} ${formatPercent(r.usage.cacheReadTokens / r.usage.inputTokens)})`
                    : ""}
                  {` · ${t(language, "audit.dualCost")}: ${runCost ? `${formatUsd(runCost.apiCostUsd)} / ${formatUsd(runCost.equivalentCostUsd)}` : t(language, "audit.notCollected")}`}
                  {` · ${t(language, "audit.toolsLabel")}: ${r.toolCallsCount ?? t(language, "audit.notCollected")}`}
                  {runCost?.costSource === "estimated" && <Badge size="sm" variant="warning" className="ms-1.5">{t(language, "audit.estimatedCostTag")}</Badge>}
                </span>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {hasQueryClient && (
                  <Button
                    size="xs"
                    variant={selected ? "secondary" : "ghost"}
                    type="button"
                    data-testid={`inspect-run-btn-${r.id}`}
                    onClick={() => {
                      setInspectedRunId(r.id);
                      useStreamStore.getState().setSelectedRunForReq(d.state.id, r.id);
                    }}
                  >
                    {t(language, "audit.inspectDetails")}
                  </Button>
                )}
                {!(hasQueryClient && selected) && (
                  <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    data-testid={`audit-view-output-btn-${r.id}`}
                    onClick={() => void openRunConsole(d.state.id, r.id)}
                  >
                    {t(language, "timeline.viewOutput")}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </section>

      {hasQueryClient && inspectedRun && (
        <RunInspectorSection d={d} reqId={d.state.id} runs={runs} inspectedRun={inspectedRun} />
      )}
    </>
  );
}

export function TimelineRunsTab({ d }: { d: RequirementDetail }) {
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  const staticRuns = useMemo(
    () =>
      [...(d.state.agentRuns ?? [])]
        .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)),
    [d.state.agentRuns],
  );

  if (!hasQueryClient) {
    return <TimelineRunsTabInner d={d} runs={staticRuns} hasQueryClient={false} />;
  }

  return (
    <LiveRunsMerge reqId={d.state.id} initialRuns={d.state.agentRuns ?? []}>
      {(runs) => <TimelineRunsTabInner d={d} runs={runs} hasQueryClient={true} />}
    </LiveRunsMerge>
  );
}

export function ExecutionAuditTab({ d }: { d: RequirementDetail }) {
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  const staticRuns = useMemo(
    () =>
      [...(d.state.agentRuns ?? [])]
        .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)),
    [d.state.agentRuns],
  );

  if (!hasQueryClient) {
    return <ExecutionAuditTabInner d={d} runs={staticRuns} hasQueryClient={false} />;
  }

  return (
    <LiveRunsMerge reqId={d.state.id} initialRuns={d.state.agentRuns ?? []}>
      {(runs) => <ExecutionAuditTabInner d={d} runs={runs} hasQueryClient={true} />}
    </LiveRunsMerge>
  );
}
