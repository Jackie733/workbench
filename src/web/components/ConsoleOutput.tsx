import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Copy,
  FileText,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
} from "lucide-react";
import type { RunTraceEvent } from "../../core/types.ts";
import { t, type UiLanguage } from "../i18n.ts";
import {
  parseConsoleLog,
  reconstructAgyTraceEvents,
  shortenDisplayPath,
  type ConsoleBlock,
  type ConsoleBlockKind,
} from "../lib/consoleFormat.ts";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { formatDurationHuman, formatPercent, formatTokenCount, formatUsd } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { ConsoleMarkdown } from "./ConsoleMarkdown.tsx";
import { Icon } from "./Icon.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "./ui/radio-group.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import {
  compactSingleLineText,
  formatSmartToolInput,
  formatToolRowDisplay,
  pairTraceEvents,
  toolCategoryIcon,
  toolCategoryLabel,
  type PairedToolCall,
  type ToolGroupItem,
  type TraceFilter,
} from "./consoleOutput/traceModel.ts";

export interface ConsoleOutputProps {
  runId: string;
  rawLog: string;
  traceEvents?: RunTraceEvent[];
  hasTrace?: boolean;
  traceHydrated?: boolean;
  isRunning?: boolean;
  emptyText?: string;
  language?: UiLanguage;
  defaultViewMode?: "structured" | "raw";
  compact?: boolean;
  trailingActions?: ReactNode;
}


function blockIcon(kind: ConsoleBlockKind, tone: ConsoleBlock["tone"]) {
  switch (kind) {
    case "command_env":
      return Terminal;
    case "prompt_context":
      return FileText;
    case "lifecycle_noise":
      return Layers;
    case "thinking":
      return Sparkles;
    case "tool_call":
      return tone === "danger" ? AlertTriangle : Wrench;
    case "status":
      return tone === "success" ? CheckCircle2 : tone === "warning" ? AlertTriangle : Zap;
    case "error":
      return AlertTriangle;
    case "message":
      return Terminal;
  }
}

export const ConsoleOutput = memo(function ConsoleOutput({
  runId,
  rawLog,
  traceEvents,
  hasTrace,
  traceHydrated = false,
  isRunning = false,
  emptyText,
  language: languageProp,
  defaultViewMode = "structured",
  compact = false,
  trailingActions,
}: ConsoleOutputProps) {
  const storeLanguage = useUiStore((s) => s.language);
  const language = languageProp ?? storeLanguage;
  const [viewMode, setViewMode] = useState<"structured" | "raw">(defaultViewMode);
  const [traceFilter, setTraceFilter] = useState<TraceFilter>("all");
  const [collapseOverrides, setCollapseOverrides] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [tallView, setTallView] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hasRichRawTrace = Boolean(
    traceEvents?.some(
      (ev) =>
        ev.type === "thinking" ||
        ev.type === "tool.start" ||
        ev.type === "tool.end" ||
        ev.type === "assistant.message" ||
        ev.type === "user.steer" ||
        ev.type === "approval.requested" ||
        ev.type === "approval.resolved" ||
        ev.type === "turn.end" ||
        ev.type === "context.compaction",
    ),
  );
  const reconstructedAgyTrace = useMemo(
    () => (hasRichRawTrace || viewMode === "raw" ? null : reconstructAgyTraceEvents(rawLog, traceEvents)),
    [hasRichRawTrace, viewMode, rawLog, traceEvents],
  );
  const effectiveTraceEvents = hasRichRawTrace ? traceEvents : reconstructedAgyTrace ?? traceEvents;
  const hasRichTrace = hasRichRawTrace || Boolean(reconstructedAgyTrace && reconstructedAgyTrace.length > 0);
  const hasStructuredTrace = Boolean(
    effectiveTraceEvents &&
      effectiveTraceEvents.length > 0 &&
      (Boolean(reconstructedAgyTrace) || (hasTrace !== false && (hasRichTrace || !rawLog))),
  );
  const traceItems = useMemo(
    () => (hasStructuredTrace && viewMode !== "raw" && effectiveTraceEvents ? pairTraceEvents(effectiveTraceEvents, traceFilter) : []),
    [hasStructuredTrace, viewMode, effectiveTraceEvents, traceFilter],
  );
  // Gate raw log parsing: skip entirely when structured trace or raw view is active (avoids O(N^2) regex scans).
  const blocks = useMemo(
    () => (viewMode === "structured" && !hasStructuredTrace ? parseConsoleLog(rawLog, language) : []),
    [viewMode, hasStructuredTrace, rawLog, language],
  );
  const [showAllTraceItems, setShowAllTraceItems] = useState(false);
  const [showAllBlocks, setShowAllBlocks] = useState(false);
  const MAX_INITIAL_ITEMS = 160;
  const hiddenTraceCount = !showAllTraceItems && traceItems.length > MAX_INITIAL_ITEMS ? traceItems.length - MAX_INITIAL_ITEMS : 0;
  const visibleTraceItems = hiddenTraceCount > 0 ? traceItems.slice(hiddenTraceCount) : traceItems;
  const hiddenBlocksCount = !showAllBlocks && blocks.length > MAX_INITIAL_ITEMS ? blocks.length - MAX_INITIAL_ITEMS : 0;
  const visibleBlocks = hiddenBlocksCount > 0 ? blocks.slice(hiddenBlocksCount) : blocks;

  useEffect(() => {
    setCollapseOverrides({});
    setTraceFilter("all");
    setShowAllTraceItems(false);
    setShowAllBlocks(false);
    setTallView(false);
    isAtBottomRef.current = true;
    setShowJumpBottom(false);
  }, [runId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Coalesce auto-scroll into a single animation frame instead of synchronous useLayoutEffect reflows per chunk.
  useEffect(() => {
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            const el = scrollRef.current;
            if (!el) return;
            if (isAtBottomRef.current) {
              el.scrollTop = el.scrollHeight;
              setShowJumpBottom(false);
            } else {
              const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
              setShowJumpBottom(dist > 24 && el.scrollHeight > el.clientHeight + 24);
            }
          })
        : null;
    if (rafId === null) {
      const el = scrollRef.current;
      if (el && isAtBottomRef.current) el.scrollTop = el.scrollHeight;
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
  }, [rawLog, traceEvents?.length, viewMode, traceFilter, runId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = dist <= 24;
    isAtBottomRef.current = atBottom;
    setShowJumpBottom(!atBottom && el.scrollHeight > el.clientHeight + 24);
  };

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isAtBottomRef.current = true;
    setShowJumpBottom(false);
  };

  const isExpanded = (block: ConsoleBlock): boolean =>
    collapseOverrides[block.id] ?? !block.defaultCollapsed;

  const secondaryBlocks = blocks.filter((b) => b.collapsible && b.defaultCollapsed);
  const hasCollapsedSecondary = secondaryBlocks.some((b) => !isExpanded(b));

  const toggleAllSecondary = () => {
    if (hasCollapsedSecondary) {
      const next: Record<string, boolean> = { ...collapseOverrides };
      for (const b of blocks) {
        if (b.collapsible) next[b.id] = true;
      }
      setCollapseOverrides(next);
    } else {
      const next: Record<string, boolean> = { ...collapseOverrides };
      for (const b of secondaryBlocks) {
        next[b.id] = false;
      }
      setCollapseOverrides(next);
    }
  };

  const toggleAllTraceCards = () => {
    const pairs = traceItems.filter((i): i is { kind: "tool_pair"; tool: PairedToolCall } => i.kind === "tool_pair");
    const groups = traceItems.filter((i): i is { kind: "tool_group"; group: ToolGroupItem } => i.kind === "tool_group");
    const anyCollapsed =
      pairs.some((p) => !(collapseOverrides[p.tool.id] ?? p.tool.isError)) ||
      groups.some(
        (g) =>
          !(collapseOverrides[g.group.id] ?? false) ||
          g.group.tools.some((tool) => !(collapseOverrides[tool.id] ?? tool.isError)),
      );
    const next: Record<string, boolean> = { ...collapseOverrides };
    for (const p of pairs) {
      next[p.tool.id] = anyCollapsed;
    }
    for (const g of groups) {
      next[g.group.id] = anyCollapsed;
      for (const tool of g.group.tools) {
        next[tool.id] = anyCollapsed;
      }
    }
    setCollapseOverrides(next);
  };

  const toggleBlock = (id: string, current: boolean) => {
    setCollapseOverrides((prev) => ({ ...prev, [id]: !current }));
  };

  const handleCopy = async () => {
    const textToCopy = rawLog || (traceEvents ? JSON.stringify(traceEvents, null, 2) : "");
    const ok = await copyTextToClipboard(textToCopy);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  const isLegacyWithoutTrace = traceHydrated && hasTrace === false && !hasStructuredTrace;
  const toolPairsInView = traceItems.filter((i) => i.kind === "tool_pair" || i.kind === "tool_group");

  const effectiveViewMode = compact ? "structured" : viewMode;

  return (
    <>
      {compact ? (
        <div className="console-compact-toolbar" data-testid="console-controls-bar">
          {hasStructuredTrace ? (
            <div className="trace-filter-bar is-inline" data-testid="trace-filter-bar">
              {(["all", "tools", "thinking", "replies", "errors", "wb"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`trace-filter-pill ${traceFilter === f ? "active" : ""}`}
                  data-testid={`trace-filter-${f}`}
                  onClick={() => setTraceFilter(f)}
                >
                  {t(language, `console.filter.${f}`)}
                </button>
              ))}
            </div>
          ) : (
            <span />
          )}

          <div className="console-controls-actions">
            {hasStructuredTrace && toolPairsInView.length > 0 && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                data-testid="trace-toggle-tools-btn"
                title={t(language, "console.toggleTools")}
                aria-label={t(language, "console.toggleTools")}
                onClick={toggleAllTraceCards}
              >
                <Icon icon={ChevronsUpDown} size={14} />
              </Button>
            )}
            {!hasStructuredTrace && secondaryBlocks.length > 0 && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                data-testid="console-toggle-secondary-btn"
                title={t(language, hasCollapsedSecondary ? "console.expandAll" : "console.collapseSecondary")}
                aria-label={t(language, hasCollapsedSecondary ? "console.expandAll" : "console.collapseSecondary")}
                onClick={toggleAllSecondary}
              >
                <Icon icon={ChevronsUpDown} size={14} />
              </Button>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              data-testid="console-toggle-height-btn"
              title={
                tallView
                  ? language === "en"
                    ? "Compact height"
                    : "收起高度"
                  : language === "en"
                    ? "Expand height"
                    : "展开更高视图"
              }
              aria-label={
                tallView
                  ? language === "en"
                    ? "Compact height"
                    : "收起高度"
                  : language === "en"
                    ? "Expand height"
                    : "展开更高视图"
              }
              onClick={() => setTallView((prev) => !prev)}
            >
              <Icon icon={tallView ? Minimize2 : Maximize2} size={14} />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              data-testid="console-copy-btn"
              title={t(language, copied ? "console.copied" : "console.copy")}
              aria-label={t(language, copied ? "console.copied" : "console.copy")}
              disabled={!rawLog && !hasStructuredTrace}
              onClick={() => void handleCopy()}
            >
              <Icon icon={copied ? Check : Copy} size={14} />
            </Button>
            {trailingActions}
          </div>
        </div>
      ) : (
        <>
          <div className="console-controls-bar" data-testid="console-controls-bar">
            <SegmentedControl
              size="sm"
              render={
                <RadioGroupPrimitive
                  aria-label={t(language, "console.modeAria")}
                  className="flex items-center"
                  value={viewMode}
                  onValueChange={(next) => next && setViewMode(next as "structured" | "raw")}
                />
              }
            >
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="structured" data-testid="console-mode-structured" />}
              >
                <Icon icon={Layers} size={14} /> {t(language, "console.modeStructured")}
              </SegmentedControlItem>
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="raw" data-testid="console-mode-raw" />}
              >
                <Icon icon={Terminal} size={14} /> {t(language, "console.modeRaw")}
              </SegmentedControlItem>
            </SegmentedControl>

            <div className="console-controls-actions">
              {viewMode === "structured" && hasStructuredTrace && toolPairsInView.length > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="trace-toggle-tools-btn"
                  onClick={toggleAllTraceCards}
                >
                  {t(language, "console.toggleTools")}
                </Button>
              )}
              {viewMode === "structured" && !hasStructuredTrace && secondaryBlocks.length > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="console-toggle-secondary-btn"
                  onClick={toggleAllSecondary}
                >
                  <Icon icon={hasCollapsedSecondary ? ChevronRight : ChevronDown} size={14} />{" "}
                  {t(language, hasCollapsedSecondary ? "console.expandAll" : "console.collapseSecondary")}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="console-copy-btn"
                disabled={!rawLog && !hasStructuredTrace}
                onClick={() => void handleCopy()}
              >
                {t(language, copied ? "console.copied" : "console.copy")}
              </Button>
            </div>
          </div>

          {viewMode === "structured" && hasStructuredTrace && (
            <div className="trace-filter-bar" data-testid="trace-filter-bar">
              {(["all", "tools", "thinking", "replies", "errors", "wb"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`trace-filter-pill ${traceFilter === f ? "active" : ""}`}
                  data-testid={`trace-filter-${f}`}
                  onClick={() => setTraceFilter(f)}
                >
                  {t(language, `console.filter.${f}`)}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {isLegacyWithoutTrace && rawLog && (
        <Alert variant="info" className="console-legacy-notice py-2 text-xs" data-testid="legacy-no-trace-notice">
          <Icon icon={Info} size={14} />
          <AlertDescription className="text-foreground">{t(language, "console.legacyNoTrace")}</AlertDescription>
        </Alert>
      )}

      <div className={`console-shell ${compact ? "is-compact" : ""} ${compact && tallView ? "is-tall" : ""}`}>
        <ScrollArea
          className="console-log h-auto"
          scrollFade={compact}
          overscrollContain={compact}
          viewportProps={{
            "data-testid": "console-log-output",
            ref: scrollRef,
            onScroll: handleScroll,
          }}
        >
          {effectiveViewMode === "raw" ? (
            !rawLog ? (
              <div className="console-empty">
                {isRunning ? (emptyText ?? t(language, "console.waiting")) : t(language, "console.empty")}
              </div>
            ) : (
              <pre className="console-raw-pre" data-testid="console-raw-pre">
                {rawLog}
              </pre>
            )
          ) : hasStructuredTrace ? (
            <div className="console-blocks trace-event-list" data-testid="trace-event-list">
              {traceItems.length === 0 ? (
                <div className="console-empty">{t(language, "console.filterEmpty")}</div>
              ) : (
                <>
                  {hiddenTraceCount > 0 && (
                    <button
                      type="button"
                      className="trace-earlier-btn"
                      onClick={() => setShowAllTraceItems(true)}
                    >
                      <span className="trace-earlier-line" aria-hidden="true" />
                      <span>
                        {language === "en"
                          ? `Show ${hiddenTraceCount} earlier events`
                          : `展开更早的 ${hiddenTraceCount} 条轨迹`}
                      </span>
                      <span className="trace-earlier-line" aria-hidden="true" />
                    </button>
                  )}
                  {visibleTraceItems.map((item) => {
                  const renderToolCard = (tool: PairedToolCall) => {
                    const expanded = collapseOverrides[tool.id] ?? tool.isError;
                    const toneCls = tool.isError ? "tone-danger" : tool.ended ? "tone-success" : "tone-info";
                    const CatIcon = toolCategoryIcon(tool.category);
                    const rowDisplay = formatToolRowDisplay(tool, language);
                    // Defer JSON.parse smart input formatting until a tool card is actually expanded.
                    const smartInput = expanded ? formatSmartToolInput(tool) : null;
                    return (
                      <div
                        key={tool.id}
                        className={`console-block trace-tool-card cat-${tool.category} ${toneCls} ${expanded ? "is-expanded" : ""}`}
                        data-testid="trace-tool-card"
                        data-tool-name={tool.toolName}
                      >
                        <button
                          type="button"
                          className="console-fold-btn"
                          aria-expanded={expanded}
                          onClick={() => toggleBlock(tool.id, expanded)}
                        >
                          <span className="console-fold-left">
                            <Icon
                              icon={expanded ? ChevronDown : ChevronRight}
                              size={14}
                              className="trace-row-chevron"
                            />
                            {!tool.ended && isRunning ? (
                              <Icon icon={Loader2} size={14} className="spin trace-row-icon" />
                            ) : (
                              <Icon icon={CatIcon} size={14} className="trace-row-icon" />
                            )}
                            <span className="console-fold-title" title={tool.toolName}>
                              {rowDisplay.label}
                            </span>
                            {!compact && (
                              <span className="trace-cat-badge">{toolCategoryLabel(language, tool.category)}</span>
                            )}
                            {tool.wbCommand && rowDisplay.label !== "wb" && (
                              <Badge size="sm" variant="info">wb</Badge>
                            )}
                            {rowDisplay.detail && (
                              <span className="console-fold-summary" title={rowDisplay.fullDetail}>
                                {rowDisplay.detail}
                              </span>
                            )}
                          </span>
                          <span className="console-fold-meta">
                            {tool.isError
                              ? t(language, "console.toolError")
                              : tool.ended
                                ? formatDurationHuman(tool.durationMs ?? 0)
                                : t(language, "console.toolRunning")}
                          </span>
                        </button>
                        {expanded && (
                          <div className="trace-tool-body" data-testid="trace-tool-body">
                            {tool.filesTouched && tool.filesTouched.length > 0 && (
                              <div className="trace-files-row">
                                {tool.filesTouched.map((fp) => (
                                  <span key={fp} className="trace-file-chip" title={fp}>
                                    {shortenDisplayPath(fp)}
                                  </span>
                                ))}
                              </div>
                            )}
                            {smartInput?.commandPreview && (
                              <div className="trace-io-section">
                                <div className="trace-io-label">
                                  {t(language, "console.toolInput")}
                                  {tool.inputTruncated && <Badge size="sm" variant="warning">truncated</Badge>}
                                </div>
                                <ScrollArea className="trace-tool-scroll h-auto" overscrollContain>
                                  <pre className="trace-tool-pre trace-tool-cmd">{smartInput.commandPreview}</pre>
                                </ScrollArea>
                              </div>
                            )}
                            {smartInput?.rawInput && (
                              <div className="trace-io-section">
                                <div className="trace-io-label">
                                  {t(language, "console.toolInput")}
                                  {tool.inputTruncated && <Badge size="sm" variant="warning">truncated</Badge>}
                                </div>
                                <ScrollArea className="trace-tool-scroll h-auto" overscrollContain>
                                  <pre className="trace-tool-pre">{smartInput.rawInput}</pre>
                                </ScrollArea>
                              </div>
                            )}
                            {tool.outputText && (
                              <div className="trace-io-section">
                                <div className="trace-io-label">
                                  {t(language, "console.toolOutput")}
                                  {tool.outputTruncated && <Badge size="sm" variant="warning">clipped 32KB</Badge>}
                                </div>
                                <ScrollArea className="trace-tool-scroll h-auto" overscrollContain>
                                  <pre className={`trace-tool-pre ${tool.isError ? "is-error" : ""}`}>
                                    {tool.outputText}
                                  </pre>
                                </ScrollArea>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  };

                  if (item.kind === "tool_pair") {
                    return renderToolCard(item.tool);
                  }

                  if (item.kind === "tool_group") {
                    const grp = item.group;
                    const expanded = collapseOverrides[grp.id] ?? false;
                    return (
                      <div key={grp.id} className="console-block trace-tool-group" data-testid="trace-tool-group">
                        <button
                          type="button"
                          className="console-fold-btn"
                          aria-expanded={expanded}
                          onClick={() => toggleBlock(grp.id, expanded)}
                        >
                          <span className="console-fold-left">
                            <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
                            <Icon icon={Search} size={14} />
                            <span className="console-fold-title">
                              {t(language, "console.toolGroupSummary", { count: grp.tools.length })}
                            </span>
                            <span className="trace-group-badges">
                              {grp.countsByTool.map((c) => (
                                <span key={c.toolName} className="trace-cat-badge">
                                  {c.toolName} ({c.count})
                                </span>
                              ))}
                            </span>
                          </span>
                          <span className="console-fold-meta">
                            {formatDurationHuman(grp.totalDurationMs)}
                          </span>
                        </button>
                        {expanded && (
                          <div className="trace-tool-group-body">
                            {grp.tools.map((tool) => renderToolCard(tool))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const ev = item.event;
                  if (ev.type === "run.init") {
                    return (
                      <div key={`ev-${ev.seq}`} className="trace-meta-pill" data-testid="trace-run-init">
                        <Icon icon={Zap} size={14} />
                        <span>
                          <strong>{ev.harness}</strong>/{ev.model}
                          {ev.reasoningEffort ? ` (${ev.reasoningEffort})` : ""} · {ev.quotaPool} ({ev.billingMode}) ·{" "}
                          {ev.handoffMode} · {ev.dispatchReason}
                        </span>
                      </div>
                    );
                  }

                  if (ev.type === "handoff.snapshot") {
                    const collapsed = collapseOverrides[`handoff-${ev.seq}`] ?? true;
                    return (
                      <div key={`ev-${ev.seq}`} className="console-block console-block-prompt_context">
                        <button
                          type="button"
                          className="console-fold-btn"
                          onClick={() => toggleBlock(`handoff-${ev.seq}`, !collapsed)}
                        >
                          <span className="console-fold-left">
                            <Icon icon={collapsed ? ChevronRight : ChevronDown} size={14} />
                            <Icon icon={FileText} size={14} />
                            <span className="console-fold-title">{t(language, "console.handoffSnapshot")}</span>
                            <span className="console-fold-summary">
                              handoff ~{formatTokenCount(ev.handoffEstTokens)} tok · prompt ~
                              {formatTokenCount(ev.promptEstTokens)} tok
                              {ev.truncatedSections.length > 0 ? ` · trimmed: ${ev.truncatedSections.join(", ")}` : ""}
                            </span>
                          </span>
                        </button>
                        {!collapsed && (
                          <div className="trace-tool-body">
                            {ev.sections.map((sec) => (
                              <div key={sec.key} className="trace-section-row">
                                <span>{sec.label}</span>
                                <span className="muted">
                                  ~{formatTokenCount(sec.estTokens)} tok ({sec.finalBytes}B)
                                  {sec.truncated ? " [trimmed]" : ""}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  if (ev.type === "thinking") {
                    const key = `think-${ev.seq}`;
                    const expanded = collapseOverrides[key] ?? false;
                    const thinkingPreview = compactSingleLineText(ev.text).slice(0, 140);
                    return (
                      <div key={key} className={`console-block console-block-thinking ${expanded ? "is-expanded" : ""}`}>
                        <button
                          type="button"
                          className="console-fold-btn"
                          aria-expanded={expanded}
                          onClick={() => toggleBlock(key, expanded)}
                        >
                          <span className="console-fold-left">
                            <Icon
                              icon={expanded ? ChevronDown : ChevronRight}
                              size={14}
                              className="trace-row-chevron"
                            />
                            <Icon icon={Sparkles} size={14} className="trace-row-icon is-thinking" />
                            <span className="console-fold-title">{t(language, "console.thinking")}</span>
                            <span className="console-fold-summary" title={thinkingPreview}>
                              {thinkingPreview}
                            </span>
                          </span>
                        </button>
                        {expanded && (
                          <ScrollArea className="console-block-body trace-thinking-body h-auto">
                            <ConsoleMarkdown text={ev.text} language={language} variant="thinking" />
                          </ScrollArea>
                        )}
                      </div>
                    );
                  }

                  if (ev.type === "assistant.message") {
                    return (
                      <div key={`msg-${ev.seq}`} className="console-block console-block-message">
                        <ScrollArea className="console-block-body h-auto">
                          <ConsoleMarkdown text={ev.text} language={language} />
                        </ScrollArea>
                      </div>
                    );
                  }

                  if (ev.type === "user.steer") {
                    return (
                      <div
                        key={`steer-${ev.seq}`}
                        className="console-block trace-user-steer"
                        data-testid="trace-user-steer"
                        data-steer-mode={ev.mode}
                      >
                        <div className="trace-user-steer-head">
                          <Badge size="sm" variant="info">{t(language, "console.userSteer")}</Badge>
                          <span className="trace-user-steer-meta">
                            {t(
                              language,
                              ev.mode === "native_mid_turn"
                                ? "console.steerModeNative"
                                : "console.steerModeContinue",
                            )}
                          </span>
                        </div>
                        <div className="trace-user-steer-body">{ev.text}</div>
                      </div>
                    );
                  }

                  if (ev.type === "approval.requested") {
                    return (
                      <div
                        key={`apr-req-${ev.seq}`}
                        className="console-block trace-approval-row"
                        data-testid="trace-approval-requested"
                      >
                        <Badge size="sm" variant={ev.riskLevel === "high" ? "error" : "warning"}>
                          {t(language, "console.approvalRequested")}
                        </Badge>
                        <span className="trace-approval-text">
                          <strong>{ev.toolName}</strong> · <code>{ev.ruleKey}</code> — {ev.summary}
                        </span>
                      </div>
                    );
                  }

                  if (ev.type === "approval.resolved") {
                    const statusVariant =
                      ev.resolution === "approved_once" ||
                      ev.resolution === "approved_for_run" ||
                      ev.resolution === "auto_allowed"
                        ? "success"
                        : ev.resolution === "cancelled"
                          ? "secondary"
                          : "error";
                    return (
                      <div
                        key={`apr-res-${ev.seq}`}
                        className="console-block trace-approval-row"
                        data-testid="trace-approval-resolved"
                      >
                        <Badge size="sm" variant={statusVariant}>
                          {t(language, `console.approvalStatus.${ev.resolution}`)}
                        </Badge>
                        <span className="trace-approval-text">
                          {ev.ruleKey ? <code>{ev.ruleKey}</code> : null}
                          {ev.reason ? ` — ${ev.reason}` : ""}
                        </span>
                      </div>
                    );
                  }

                  if (ev.type === "turn.end") {
                    const cachePct =
                      ev.usage && ev.usage.inputTokens > 0
                        ? formatPercent(ev.usage.cacheReadTokens / ev.usage.inputTokens)
                        : "0%";
                    return (
                      <div key={`turn-${ev.seq}`} className="trace-turn-divider" data-testid="trace-turn-end">
                        <span>Turn #{ev.turnIndex}</span>
                        {ev.usage && (
                          <span>
                            {formatTokenCount(ev.usage.totalTokens)} tok (in {formatTokenCount(ev.usage.inputTokens)} · out{" "}
                            {formatTokenCount(ev.usage.outputTokens)} · cache {cachePct})
                          </span>
                        )}
                        {ev.contextTokens ? <span>ctx {formatTokenCount(ev.contextTokens)}</span> : null}
                        {typeof ev.costUsd === "number" && ev.costUsd > 0 ? <span>{formatUsd(ev.costUsd)}</span> : null}
                      </div>
                    );
                  }

                  if (ev.type === "context.compaction") {
                    return (
                      <Alert key={`cmp-${ev.seq}`} variant="warning" className="trace-compaction-pill py-2 text-xs">
                        <Icon icon={Layers} size={14} />
                        <AlertDescription className="text-foreground">
                          {ev.summary ??
                            t(language, "console.compactionNotice", {
                              turn: ev.turnIndex,
                              mode: ev.mode,
                              reclaimed: ev.reclaimedTokens ?? 0,
                            })}
                        </AlertDescription>
                      </Alert>
                    );
                  }

                  if (ev.type === "trace.truncated") {
                    return (
                      <Alert key={`trunc-${ev.seq}`} variant="info" className="py-2 text-xs">
                        <Icon icon={Info} size={14} />
                        <AlertDescription className="text-foreground">{t(language, "console.traceTruncated")}</AlertDescription>
                      </Alert>
                    );
                  }

                  if (ev.type === "run.error") {
                    return (
                      <div key={`err-${ev.seq}`} className="console-block console-block-error tone-danger">
                        <ScrollArea className="console-block-body h-auto">{ev.message}</ScrollArea>
                      </div>
                    );
                  }

                  if (ev.type === "run.end") {
                    return (
                      <div
                        key={`end-${ev.seq}`}
                        className={`console-block console-block-status tone-${ev.status === "succeeded" ? "success" : ev.status === "cancelled" ? "neutral" : "danger"}`}
                        data-testid="trace-run-end"
                      >
                        <span className="console-status-icon">
                          <Icon icon={ev.status === "succeeded" ? CheckCircle2 : AlertTriangle} size={14} />
                        </span>
                        <span className="console-status-text">
                          {ev.status} · {formatDurationHuman(ev.durationMs)} · {ev.turnsCount} turns · {ev.toolCallsCount}{" "}
                          tools · {formatUsd(ev.cost?.equivalentCostUsd ?? 0)}
                        </span>
                      </div>
                    );
                  }

                  if (ev.type === "raw.line") {
                    const agyErrMatch = /^AGY_ERROR:\s*(\{.*\})\s*$/m.exec(ev.text);
                    if (agyErrMatch?.[1]) {
                      try {
                        const errObj = JSON.parse(agyErrMatch[1]) as Record<string, unknown>;
                        const shortErr =
                          typeof errObj.short_error === "string" && errObj.short_error.trim()
                            ? errObj.short_error.trim()
                            : ev.text;
                        return (
                          <div key={`raw-${ev.seq}`} className="console-block console-block-error tone-danger">
                            <ScrollArea className="console-block-body h-auto">{shortErr}</ScrollArea>
                          </div>
                        );
                      } catch {
                        // fall through
                      }
                    }
                    return (
                      <div
                        key={`raw-${ev.seq}`}
                        className={`trace-raw-line ${ev.stream === "stderr" ? "is-stderr" : ""}`}
                      >
                        {ev.text}
                      </div>
                    );
                  }

                  return null;
                })}
                </>
              )}
            </div>
          ) : !rawLog ? (
            <div className="console-empty">
              {isRunning ? (emptyText ?? t(language, "console.waiting")) : t(language, "console.empty")}
            </div>
          ) : blocks.length === 0 ? (
            <pre className="console-raw-pre">{rawLog}</pre>
          ) : (
            <div className="console-blocks" data-testid="console-blocks">
              {hiddenBlocksCount > 0 && (
                <button
                  type="button"
                  className="trace-earlier-btn"
                  onClick={() => setShowAllBlocks(true)}
                >
                  <span className="trace-earlier-line" aria-hidden="true" />
                  <span>
                    {language === "en"
                      ? `Show ${hiddenBlocksCount} earlier log blocks`
                      : `展开更早的 ${hiddenBlocksCount} 条日志块`}
                  </span>
                  <span className="trace-earlier-line" aria-hidden="true" />
                </button>
              )}
              {visibleBlocks.map((block) => {
                const Glyph = blockIcon(block.kind, block.tone);

                if (block.kind === "status") {
                  return (
                    <div
                      key={block.id}
                      className={`console-block console-block-status tone-${block.tone}`}
                      data-testid="console-block"
                      data-block-kind={block.kind}
                    >
                      <span className="console-status-icon">
                        <Icon icon={Glyph} size={14} />
                      </span>
                      <span className="console-status-text">{block.content}</span>
                    </div>
                  );
                }

                if (block.kind === "tool_call" && !block.collapsible) {
                  return (
                    <div
                      key={block.id}
                      className={`console-block console-block-tool_call tone-${block.tone}`}
                      data-testid="console-block"
                      data-block-kind={block.kind}
                    >
                      <div className="console-block-head-static">
                        <Icon icon={Glyph} size={14} />
                        <span>{block.title}</span>
                        <span className="console-fold-summary">{block.summary}</span>
                      </div>
                    </div>
                  );
                }

                if (!block.collapsible) {
                  return (
                    <div
                      key={block.id}
                      className={`console-block console-block-${block.kind} tone-${block.tone}`}
                      data-testid="console-block"
                      data-block-kind={block.kind}
                    >
                      {block.kind === "error" && (
                        <div className="console-block-head-static">
                          <Icon icon={Glyph} size={14} />
                          <span>{block.title}</span>
                        </div>
                      )}
                      <ScrollArea className="console-block-body h-auto">
                        {block.kind === "message" ? (
                          <ConsoleMarkdown text={block.content} language={language} />
                        ) : (
                          block.content
                        )}
                      </ScrollArea>
                    </div>
                  );
                }

                const expanded = isExpanded(block);
                return (
                  <div
                    key={block.id}
                    className={`console-block console-block-${block.kind} tone-${block.tone}`}
                    data-testid="console-block"
                    data-block-kind={block.kind}
                  >
                    <button
                      type="button"
                      className="console-fold-btn"
                      aria-expanded={expanded}
                      data-testid={`console-fold-${block.kind}`}
                      onClick={() => toggleBlock(block.id, expanded)}
                    >
                      <span className="console-fold-left">
                        <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
                        <Icon icon={Glyph} size={14} />
                        <span className="console-fold-title">{block.title}</span>
                        <span className="console-fold-summary">{block.summary}</span>
                      </span>
                      <span className="console-fold-meta">{t(language, "console.lines", { count: block.linesCount })}</span>
                    </button>
                    {expanded && (
                      <ScrollArea className="console-block-body h-auto" data-testid="console-block-body">
                        {block.kind === "thinking" ? (
                          <ConsoleMarkdown text={block.content} language={language} variant="thinking" />
                        ) : (
                          block.content
                        )}
                      </ScrollArea>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </ScrollArea>

        {showJumpBottom && (
          <div className="absolute right-3.5 bottom-3.5 z-10 rounded-md shadow-md">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="console-scroll-bottom-btn"
              onClick={jumpToBottom}
            >
              <Icon icon={ArrowDown} size={14} />
              {t(language, "console.jumpBottom")}
            </Button>
          </div>
        )}
      </div>
    </>
  );
});
