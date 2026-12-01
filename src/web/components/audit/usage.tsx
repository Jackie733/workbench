import type { Dispatch, SetStateAction } from "react";
import { FileEdit, FileText, Lightbulb, Search, ShieldCheck, Terminal } from "lucide-react";
import type { AgentRunRecord, RunContextSnapshot } from "../../../core/types.ts";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { formatBytes, formatDurationHuman, formatPercent, formatTokenCount, formatUsd } from "../../state.ts";
import { ContextGrowthChart, DonutRingChart, StackedBarChart, StepPayloadChart, type DonutSegment, type StackedBarDatum } from "../Charts.tsx";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import type { ContextCategoryKey, RunAnalytics } from "./analytics.ts";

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

interface AuditUsageProps {
  language: UiLanguage;
  inspectedRun: AgentRunRecord;
  hasRealPeak: boolean;
  pressureRatio: number | undefined;
  unknown: string;
  pressureTokens: number;
  pressureTone: string;
  ctxWindow: number | undefined;
  usageSourceKey: MessageKey;
  usage: AgentRunRecord["usage"];
  cost: AgentRunRecord["cost"];
  hasExactBreakdown: boolean;
  runContext: RunContextSnapshot | null | undefined;
  analytics: RunAnalytics;
  donutSegments: DonutSegment[];
  chartMode: "area" | "bars";
  setChartMode: Dispatch<SetStateAction<"area" | "bars">>;
  turnBars: StackedBarDatum[];
}

export function renderAuditUsage({ language, inspectedRun, hasRealPeak, pressureRatio, unknown, pressureTokens, pressureTone, ctxWindow, usageSourceKey, usage, cost, hasExactBreakdown, runContext, analytics, donutSegments, chartMode, setChartMode, turnBars }: AuditUsageProps) {
  return (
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
  );
}
