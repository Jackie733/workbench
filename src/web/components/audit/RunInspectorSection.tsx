import { diffLines } from "diff";
import { useEffect, useMemo, useState } from "react";
import type { AgentRunRecord, RequirementDetail } from "../../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t, type MessageKey } from "../../i18n.ts";
import { hydrateRunLog, hydrateRunTrace, openRunConsole, useRunContextQuery } from "../../queries.ts";
import { AGENT_RUN_TONE, formatBytes, formatTokenCount } from "../../state.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import type { DonutSegment, StackedBarDatum } from "../Charts.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { deriveRunAnalytics } from "./analytics.ts";
import { renderAuditUsage } from "./usage.tsx";
import { renderAuditActivity, type CommandFilter, type FileFilter } from "./activity.tsx";
import { renderAuditContext, type ContextSubView } from "./context.tsx";
import { mapRunToneToBadge } from "./presentation.ts";

type InspectorTab = "usage" | "activity" | "context";

export function RunInspectorSection({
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
    return deriveRunAnalytics({ events: traceState?.events, rawLog, handoffSeed, handoffTotalBytes, handoffEstTokens, handoffSectionsCount, language });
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

      {subTab === "usage" && renderAuditUsage({ language, inspectedRun, hasRealPeak, pressureRatio, unknown, pressureTokens, pressureTone, ctxWindow, usageSourceKey, usage, cost, hasExactBreakdown, runContext, analytics, donutSegments, chartMode, setChartMode, turnBars })}

      {subTab === "activity" && renderAuditActivity({ language, analytics, inspectedRun, unknown, fileFilter, setFileFilter, filteredFiles, cmdFilter, setCmdFilter, filteredCommands, expandedCmdIds, setExpandedCmdIds })}

      {subTab === "context" && renderAuditContext({ language, ctxLoading, snapshot, d, contextView, setContextView, parentRun, handoffDiffChunks })}
    </section>
  );
}
