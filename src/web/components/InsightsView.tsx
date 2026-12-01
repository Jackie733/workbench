import { AsyncButton } from "./ui/async-button.tsx";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentAction, RunBillingMode } from "../../core/types.ts";
import type { MetricsCoverage } from "../../hub/ledger.ts";
import { api, type InsightsQueryFilter } from "../api.ts";
import { formatAgentActionLabel, t, type MessageKey, type UiLanguage } from "../i18n.ts";
import {
  jumpToRequirementFromInsights,
  runBusy,
  useHubInsightsQuery,
} from "../queries.ts";
import { formatDurationHuman, formatPercent, formatTokenCount, formatUsd } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { ActivityHeatmap, DonutRingChart, StackedBarChart, type DonutSegment, type StackedBarDatum } from "./Charts.tsx";
import { Icon } from "./Icon.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "./ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { Spinner } from "./ui/spinner.tsx";

type DailyMetricMode = "tokens" | "cost" | "runs";
type ModelSortKey =
  | "runs"
  | "successRate"
  | "avgDurationMs"
  | "avgTokens"
  | "cacheHitRate"
  | "totalEquivalentCostUsd";

const INSIGHT_ACTIONS: readonly AgentAction[] = ["ask", "design", "implement", "fix", "review"];

function coverageLabel(language: UiLanguage, known: number, total: number, estimated = 0, unknownSource = 0): string {
  const parts = [t(language, "insights.coverage", { known, total })];
  if (estimated > 0) parts.push(t(language, "insights.estimatedRuns", { count: estimated }));
  if (unknownSource > 0) parts.push(t(language, "insights.unknownSourceRuns", { count: unknownSource }));
  return parts.join(" · ");
}

function CoverageNote({ coverage, total, metric }: {
  coverage: MetricsCoverage;
  total: number;
  metric: "usage" | "cost" | "tool";
}) {
  const language = useUiStore((s) => s.language);
  const known = coverage[`${metric}Runs`];
  const estimated = metric === "usage" ? coverage.estimatedUsageRuns : metric === "cost" ? coverage.estimatedCostRuns : 0;
  return <div className="insights-coverage">
    {t(language, `insights.coverageMetric.${metric}`)} · {coverageLabel(language, known, total, estimated, metric === "usage" ? coverage.unknownUsageSourceRuns : 0)}
  </div>;
}

const POOL_COLORS = [
  "var(--accent)",
  "var(--success)",
  "#8b5cf6",
  "var(--warning)",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
];

const ACTION_COLORS: Record<AgentAction, string> = {
  design: "#8b5cf6",
  implement: "var(--accent)",
  fix: "var(--warning)",
  review: "var(--success)",
  ask: "#06b6d4",
};

function InsightsLoadingState({ language }: { language: UiLanguage }) {
  return (
    <div className="insights-loading" data-testid="insights-loading" role="status" aria-live="polite" aria-busy="true">
      <div className="insights-loading-skeleton" aria-hidden="true">
        <div className="insights-kpi-grid">
          {Array.from({ length: 6 }, (_, index) => (
            <div className="insights-kpi-card" key={index}>
              <Skeleton className="h-3 w-28 max-w-full" />
              <Skeleton className="my-3 h-7 w-20 max-w-full" />
              <Skeleton className="h-3 w-36 max-w-full" />
              <Skeleton className="mt-2 h-3 w-24 max-w-full" />
            </div>
          ))}
        </div>
        <div className="insights-charts-grid">
          {[0, 1].map((index) => (
            <div className="insights-panel" key={index}>
              <Skeleton className="h-4 w-36" />
              <Skeleton className="mt-3 h-3 w-3/4" />
              <div className="insights-loading-plot">
                <Skeleton className="h-2/5" />
                <Skeleton className="h-3/5" />
                <Skeleton className="h-1/2" />
                <Skeleton className="h-4/5" />
                <Skeleton className="h-3/5" />
                <Skeleton className="h-full" />
                <Skeleton className="h-4/5" />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="ws-loading-overlay">
        <div className="ws-loading-card">
          <div className="ws-loading-orbit" aria-hidden="true">
            <Spinner aria-hidden="true" aria-label={undefined} role={undefined} className="ws-loading-spinner size-5" />
          </div>
          <p className="ws-loading-title">{t(language, "insights.loading")}</p>
        </div>
      </div>
    </div>
  );
}

export function InsightsView() {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const setModal = useUiStore((s) => s.setModal);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const unavailable = t(language, "audit.notCollected");

  const [days, setDays] = useState<number>(7);
  const [projectId, setProjectId] = useState<string>("");
  const [quotaPool, setQuotaPool] = useState<string>("");
  const [harness, setHarness] = useState<string>("");
  const [action, setAction] = useState<AgentAction | "">("");
  const [billingMode, setBillingMode] = useState<RunBillingMode | "">("");
  const [metricMode, setMetricMode] = useState<DailyMetricMode>("tokens");
  const [sortBy, setSortBy] = useState<ModelSortKey>("runs");
  const [sortAsc, setSortAsc] = useState<boolean>(false);

  const filter: InsightsQueryFilter = useMemo(
    () => ({
      days,
      ...(projectId ? { projectId } : {}),
      ...(quotaPool ? { quotaPool } : {}),
      ...(harness ? { harness } : {}),
      ...(action ? { action } : {}),
      ...(billingMode ? { billingMode } : {}),
    }),
    [days, projectId, quotaPool, harness, action, billingMode],
  );

  const { data: insights, isLoading, isError, refetch } = useHubInsightsQuery(filter, true);

  const activeActions = useMemo(() => {
    const present = INSIGHT_ACTIONS.filter((act) =>
      insights?.dailySeries.some((day) => (day.byAction[act]?.runs ?? 0) > 0) ?? false);
    return present.length > 0 ? present : INSIGHT_ACTIONS;
  }, [insights?.dailySeries]);

  const stackedData = useMemo<StackedBarDatum[]>(() => insights?.dailySeries.map((day) => {
    const runsLabel = t(language, "insights.runCount", { count: day.runs });
    if (metricMode === "cost") {
      return {
        key: day.date,
        label: day.date.slice(5),
        tooltip: `${day.date} · ${coverageLabel(language, day.coverage.costRuns, day.runs, day.coverage.estimatedCostRuns)}`,
        segments: [{
          key: "equivalent",
          label: t(language, "audit.equivShort"),
          value: day.runs > 0 && day.coverage.costRuns === 0 ? null : day.equivalentCostUsd,
          color: "var(--accent)",
        }],
      };
    }
    return {
      key: day.date,
      label: day.date.slice(5),
      tooltip: `${day.date} · ${runsLabel}${metricMode === "tokens" ? ` · ${coverageLabel(language, day.coverage.usageRuns, day.runs, day.coverage.estimatedUsageRuns, day.coverage.unknownUsageSourceRuns)}` : ""}`,
      segments: activeActions.map((act) => ({
        key: act,
        label: formatAgentActionLabel(language, act),
        value: metricMode === "runs" ? day.byAction[act]?.runs ?? 0
          : day.byAction[act]?.runs && day.byAction[act]!.coverage.usageRuns === 0 ? null : day.byAction[act]?.tokens ?? 0,
        color: ACTION_COLORS[act],
      })),
    };
  }) ?? [], [insights?.dailySeries, metricMode, language, activeActions]);

  const quotaPoolSegments = useMemo<DonutSegment[]>(
    () => insights?.byQuotaPool.map((p, idx) => ({
      key: `${p.quotaPool}-${p.billingMode}`,
      label: p.label,
      value: p.equivalentCostUsd,
      color: POOL_COLORS[idx % POOL_COLORS.length]!,
      hint: `${formatUsd(p.equivalentCostUsd)} · ${coverageLabel(language, p.coverage.costRuns, p.runs, p.coverage.estimatedCostRuns)}`,
    })) ?? [],
    [insights?.byQuotaPool, language],
  );

  const actionSegments = useMemo<DonutSegment[]>(
    () => insights?.byAction.map((a) => ({
      key: a.action,
      label: formatAgentActionLabel(language, a.action),
      value: a.runs,
      color: ACTION_COLORS[a.action] ?? "var(--accent)",
      hint: t(language, "insights.runCount", { count: a.runs }),
    })) ?? [],
    [insights?.byAction, language],
  );

  const sortedModels = useMemo(() => {
    const list = [...(insights?.byModel ?? [])];
    list.sort((a, b) => {
      const valFor = (item: typeof a): number | null => {
        if (sortBy === "successRate") return item.runs > 0 ? item.succeededRuns / item.runs : 0;
        if (sortBy === "avgTokens" && item.coverage.usageRuns === 0) return null;
        if (sortBy === "cacheHitRate") return item.cacheHitRate;
        if (sortBy === "totalEquivalentCostUsd" && item.coverage.costRuns === 0) return null;
        return Number(item[sortBy]);
      };
      const av = valFor(a);
      const bv = valFor(b);
      if (av === null) return bv === null ? 0 : 1;
      if (bv === null) return -1;
      return sortAsc ? av - bv : bv - av;
    });
    return list;
  }, [insights?.byModel, sortBy, sortAsc]);

  const handleSort = (key: ModelSortKey) => {
    if (sortBy === key) {
      setSortAsc((v) => !v);
    } else {
      setSortBy(key);
      setSortAsc(false);
    }
  };

  const handleExportJson = () => {
    if (!insights || typeof document === "undefined") return;
    const blob = new Blob([JSON.stringify(insights, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `workbench-insights-${days}d.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const kpi = insights?.kpi;
  const rangeLabel = useMemo(() => {
    if (!insights) return "";
    const date = new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : "en-US", {
      timeZone: insights.period.timeZone, year: "numeric", month: "short", day: "numeric",
    });
    return t(language, "insights.period", {
      from: insights.period.from === null ? t(language, "insights.days.0") : date.format(insights.period.from),
      to: date.format(insights.period.to),
    });
  }, [insights?.period, language]);

  return (
    <div className="insights-page" data-testid="insights-view">
      <div className="insights-header">
        <div>
          <h1 className="insights-title">
            {t(language, "insights.title")}
          </h1>
          <p className="insights-subtitle">{t(language, "insights.scopeNote")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="insights-pricing-btn"
            onClick={() => setModal({ kind: "observability_pricing" })}
          >
            {t(language, "insights.configPricing")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="insights-export-btn"
            disabled={!insights}
            onClick={handleExportJson}
          >
            {t(language, "insights.exportJson")}
          </Button>
        </div>
      </div>

      <div className="insights-filter-bar" data-testid="insights-filter-bar">
        <SegmentedControl
          size="sm"
          render={
            <RadioGroupPrimitive
              className="flex items-center"
              value={String(days)}
              onValueChange={(next) => next && setDays(Number(next))}
            />
          }
        >
          {([7, 30, 0] as const).map((dOpt) => (
            <SegmentedControlItem
              key={dOpt}
              render={<RadioPrimitive.Root value={String(dOpt)} data-testid={`insights-days-${dOpt}`} />}
            >
              {t(language, `insights.days.${dOpt}` as MessageKey)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>

        <SimpleSelect
          aria-label={t(language, "insights.filterProject")}
          className="w-auto min-w-[130px] text-xs"
          options={[
            { value: "", label: t(language, "insights.allProjects") },
            ...(insights?.facets.projects ?? []).map((p) => ({ value: p.id, label: p.name })),
          ]}
          size="sm"
          value={projectId}
          onValueChange={setProjectId}
        />

        <SimpleSelect
          aria-label={t(language, "insights.filterAction")}
          className="w-auto min-w-[130px] text-xs"
          options={[
            { value: "", label: t(language, "insights.allActions") },
            ...INSIGHT_ACTIONS.map((a) => ({ value: a, label: formatAgentActionLabel(language, a) })),
          ]}
          size="sm"
          value={action}
          onValueChange={(next) => setAction(next as AgentAction | "")}
        />

        <SimpleSelect
          aria-label={t(language, "insights.filterQuotaPool")}
          className="w-auto min-w-[130px] text-xs"
          data-testid="insights-pool-filter"
          options={[
            { value: "", label: t(language, "insights.allPools") },
            ...(insights?.facets.quotaPools ?? []).map((q) => ({ value: q.id, label: q.label })),
          ]}
          size="sm"
          value={quotaPool}
          onValueChange={setQuotaPool}
        />

        <SimpleSelect
          aria-label={t(language, "insights.filterBilling")}
          className="w-auto min-w-[120px] text-xs"
          options={[
            { value: "", label: t(language, "insights.allBilling") },
            { value: "subscription", label: t(language, "insights.billing.subscription") },
            { value: "api", label: t(language, "insights.billing.api") },
            { value: "free", label: t(language, "insights.billing.free") },
          ]}
          size="sm"
          value={billingMode}
          onValueChange={(next) => setBillingMode(next as RunBillingMode | "")}
        />

        <SimpleSelect
          aria-label={t(language, "insights.filterHarness")}
          className="w-auto min-w-[120px] text-xs"
          options={[
            { value: "", label: t(language, "insights.allHarnesses") },
            ...(insights?.facets.harnesses ?? []).map((h) => ({ value: h, label: h })),
          ]}
          size="sm"
          value={harness}
          onValueChange={setHarness}
        />

        {(projectId || quotaPool || harness || action || billingMode) && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              setProjectId("");
              setQuotaPool("");
              setHarness("");
              setAction("");
              setBillingMode("");
            }}
          >
            {t(language, "insights.resetFilters")}
          </Button>
        )}
      </div>
      {insights && (
        <div className="insights-methodology" data-testid="insights-methodology">
          <span>{t(language, "insights.calendarNote", { zone: insights.period.timeZone })}</span>
          <span>{rangeLabel}</span>
          <span>{t(language, "insights.knownTotalsNote")}</span>
        </div>
      )}

      {isError && (
        <Alert variant="error">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            {t(language, "insights.loadFailed")}
            <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>{t(language, "insights.retry")}</Button>
          </AlertDescription>
        </Alert>
      )}

      {kpi && kpi.totalRuns === 0 && (
        <div className="rounded-md border p-4 text-sm text-muted-foreground">
          {t(language, "insights.empty")}
        </div>
      )}
      {isLoading && !insights ? (
        <InsightsLoadingState language={language} />
      ) : kpi ? (
        <div className="insights-content">
          <div className="insights-kpi-grid" data-testid="insights-kpi-grid">
            <div className="insights-kpi-card">
              <div className="muted xs inline-flex items-center gap-1"><Icon icon={Activity} size={14} /> {t(language, "insights.kpi.runs")}</div>
              <div className="insights-kpi-val">{kpi.totalRuns}</div>
              <div className="muted xs tabular-nums">
                {t(language, "insights.kpi.successRate")}: <strong>{kpi.totalRuns > 0 ? formatPercent(kpi.successRate) : "—"}</strong>
              </div>
              <div className="insights-coverage">{t(language, "insights.outcomes", {
                succeeded: kpi.succeededRuns, failed: kpi.failedRuns, cancelled: kpi.cancelledRuns,
              })}</div>
            </div>
            <div className="insights-kpi-card">
              <div className="muted xs inline-flex items-center gap-1"><Icon icon={Cpu} size={14} /> {t(language, "insights.kpi.tokens")}</div>
              <div className="insights-kpi-val">{kpi.coverage.usageRuns > 0 ? formatTokenCount(kpi.totalTokens) : unavailable}</div>
              <div className="muted xs tabular-nums">
                {t(language, "audit.cacheHitRate")}: <strong>{kpi.cacheHitRate !== null ? formatPercent(kpi.cacheHitRate) : unavailable}</strong>
                <div className="insights-coverage">{t(language, "insights.coverageMetric.cache")} · {coverageLabel(language, kpi.coverage.cacheRuns, kpi.totalRuns)}</div>
              </div>
              <CoverageNote coverage={kpi.coverage} total={kpi.totalRuns} metric="usage" />
            </div>
            <div className="insights-kpi-card">
              <div className="muted xs">{t(language, "insights.apiCost")}</div>
              <div className="insights-kpi-val">{kpi.coverage.costRuns > 0 ? formatUsd(kpi.apiCostUsd) : unavailable}</div>
              <div className="muted xs tabular-nums">
                {t(language, "audit.equivShort")}: <strong>{kpi.coverage.costRuns > 0 ? formatUsd(kpi.equivalentCostUsd) : unavailable}</strong>
              </div>
              <CoverageNote coverage={kpi.coverage} total={kpi.totalRuns} metric="cost" />
            </div>
            <div className="insights-kpi-card">
              <div className="muted xs inline-flex items-center gap-1"><Icon icon={Clock} size={14} /> {t(language, "insights.kpi.duration")}</div>
              <div className="insights-kpi-val">{kpi.totalRuns > 0 ? formatDurationHuman(kpi.avgDurationMs) : "—"}</div>
              <div className="muted xs tabular-nums">
                P50 {kpi.totalRuns > 0 ? formatDurationHuman(kpi.p50DurationMs) : "—"} · P95 {kpi.totalRuns > 0 ? formatDurationHuman(kpi.p95DurationMs) : "—"}
              </div>
              <div className="insights-coverage">{t(language, "insights.percentileNote", { count: kpi.totalRuns })}</div>
            </div>
            <div className="insights-kpi-card">
              <div className="muted xs inline-flex items-center gap-1"><Icon icon={Wrench} size={14} /> {t(language, "insights.kpi.tools")}</div>
              <div className="insights-kpi-val">{kpi.coverage.toolRuns > 0 ? kpi.totalToolCalls.toLocaleString() : unavailable}</div>
              <div className="muted xs tabular-nums">
                {t(language, "insights.kpi.toolErrors")}: <strong>{kpi.coverage.toolErrorRuns > 0 ? kpi.totalToolErrors : unavailable}</strong>
              </div>
              <div className="insights-coverage">
                {t(language, "insights.coverageMetric.tool")} · {coverageLabel(language, kpi.coverage.toolRuns, kpi.totalRuns)}
              </div>
              <div className="insights-coverage">
                {t(language, "insights.coverageMetric.toolError")} · {coverageLabel(language, kpi.coverage.toolErrorRuns, kpi.totalRuns)}
              </div>
            </div>
            <div className="insights-kpi-card">
              <div className="muted xs">{t(language, "insights.kpi.reliability")}</div>
              <div className="insights-kpi-val">{kpi.coverage.compactionRuns > 0 ? kpi.totalCompactions : unavailable}</div>
              <div className="muted xs tabular-nums">
                {t(language, "insights.recordedAnomalies", { limited: kpi.rateLimitedRuns, timeout: kpi.timedOutRuns, fallback: kpi.degradedRuns })}
              </div>
              <div className="insights-coverage">
                {t(language, "insights.coverageMetric.compaction")} · {coverageLabel(language, kpi.coverage.compactionRuns, kpi.totalRuns)}
              </div>
            </div>
          </div>

          <div className="insights-charts-grid">
            <section className="insights-panel">
              <div className="doc-section-head">
                <h3>{t(language, "insights.dailyTrend")}</h3>
                <SegmentedControl
                  size="sm"
                  render={
                    <RadioGroupPrimitive
                      className="flex items-center"
                      value={metricMode}
                      onValueChange={(next) => next && setMetricMode(next as DailyMetricMode)}
                    />
                  }
                >
                  {(["tokens", "cost", "runs"] as const).map((m) => (
                    <SegmentedControlItem
                      key={m}
                      render={<RadioPrimitive.Root value={m} />}
                    >
                      {t(language, `insights.metric.${m}` as MessageKey)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
              <StackedBarChart
                data={stackedData}
                formatValue={metricMode === "cost" ? formatUsd : metricMode === "tokens" ? formatTokenCount : undefined}
              />
              <p className="insights-coverage">{t(language, metricMode === "cost" ? "insights.costNote" : metricMode === "tokens" ? "insights.knownTotalsNote" : "insights.runScopeNote")}</p>
            </section>

            <section className="insights-panel">
              <div className="doc-section-head">
                <h3>{t(language, "insights.heatmap84d")}</h3>
              </div>
              <p className="insights-coverage">{t(language, "insights.heatmapNote")}</p>
              <ActivityHeatmap
                days={insights.heatmap}
                formatTooltip={(d) => `${d.date}: ${t(language, "insights.runCount", { count: d.runs })}`}
              />
            </section>
          </div>

          <div className="insights-charts-grid">
            <section className="insights-panel" data-testid="insights-quota-pools-card">
              <div className="doc-section-head">
                <h3>{t(language, "insights.byQuotaPool")}</h3>
              </div>
              <DonutRingChart
                centerValue={kpi.coverage.costRuns > 0 ? formatUsd(kpi.equivalentCostUsd) : unavailable}
                centerLabel={t(language, "audit.equivShort")}
                segments={quotaPoolSegments}
                emptyText={t(language, "insights.noCostDistribution")}
              />
              <p className="insights-coverage">{t(language, "insights.costDistributionNote")}</p>
              <div className="audit-section-table" style={{ marginTop: 10 }}>
                {insights.byQuotaPool.map((p) => (
                  <div key={`${p.quotaPool}-${p.billingMode}`} className="insights-pool-row" data-testid={`pool-row-${p.quotaPool}`}>
                    <span>
                      <strong>{p.label}</strong>{" "}
                      <Badge size="sm" variant={p.billingMode === "api" ? "warning" : p.billingMode === "free" ? "success" : "info"}>
                        {t(language, `insights.billing.${p.billingMode}` as MessageKey)}
                      </Badge>
                    </span>
                    <div className="muted xs tabular-nums">
                      <div>{t(language, "insights.runCount", { count: p.runs })} · {p.coverage.usageRuns > 0 ? formatTokenCount(p.tokens) : unavailable}</div>
                      <div>{t(language, "insights.apiCost")} {p.coverage.costRuns > 0 ? formatUsd(p.apiCostUsd) : unavailable} · {t(language, "audit.equivShort")} {p.coverage.costRuns > 0 ? formatUsd(p.equivalentCostUsd) : unavailable}</div>
                      <CoverageNote coverage={p.coverage} total={p.runs} metric="usage" />
                      <CoverageNote coverage={p.coverage} total={p.runs} metric="cost" />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="insights-panel">
              <div className="doc-section-head">
                <h3>{t(language, "insights.byStage")}</h3>
              </div>
              <DonutRingChart
                centerValue={String(kpi.totalRuns)}
                centerLabel={t(language, "insights.metric.runs")}
                segments={actionSegments}
              />
            </section>
          </div>

          {insights.diagnostics.length > 0 && (
            <section className="doc-section" data-testid="insights-diagnostics-card">
              <div className="doc-section-head">
                <h3>{t(language, "insights.diagnosticsTitle")}</h3>
              </div>
              <div className="flex flex-col gap-2">
                {insights.diagnostics.map((diag) => (
                  <Alert
                    key={diag.id}
                    variant={diag.severity === "info" ? "info" : diag.severity === "warning" ? "warning" : "error"}
                    className="text-xs"
                  >
                    <Icon icon={diag.severity === "info" ? CheckCircle2 : AlertTriangle} size={14} />
                    <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2 text-foreground">
                      <div>
                        <strong>{t(language, diag.titleKey as MessageKey, diag.params)}</strong>
                        <div className="mt-0.5 text-muted-foreground">
                          {t(language, diag.detailKey as MessageKey, diag.params)}
                        </div>
                      </div>
                      {diag.requirementId && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void jumpToRequirementFromInsights(diag.projectId, diag.requirementId!)}
                        >
                          {diag.requirementId} →
                        </Button>
                      )}
                    </AlertDescription>
                  </Alert>
                ))}
              </div>
            </section>
          )}

          <section className="doc-section" data-testid="insights-model-table-card">
            <div className="doc-section-head">
              <h3>{t(language, "insights.modelEfficiencyTitle")}</h3>
            </div>
            <p className="insights-coverage">{t(language, "insights.modelNote")}</p>
            <Table className="text-xs tabular-nums">
              <TableHeader>
                <TableRow>
                  <TableHead>{t(language, "insights.col.model")}</TableHead>
                  <TableHead>{t(language, "insights.col.stage")}</TableHead>
                  <TableHead>{t(language, "insights.col.pool")}</TableHead>
                  <TableHead aria-sort={sortBy === "runs" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("runs")}>
                      {t(language, "insights.metric.runs")} {sortBy === "runs" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead aria-sort={sortBy === "successRate" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("successRate")}>
                      {t(language, "insights.kpi.successRate")} {sortBy === "successRate" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead aria-sort={sortBy === "avgDurationMs" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("avgDurationMs")}>
                      {t(language, "insights.avgDuration")} {sortBy === "avgDurationMs" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead aria-sort={sortBy === "avgTokens" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("avgTokens")}>
                      {t(language, "insights.avgTokens")} {sortBy === "avgTokens" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead aria-sort={sortBy === "cacheHitRate" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("cacheHitRate")}>
                      {t(language, "audit.cacheHitRate")} {sortBy === "cacheHitRate" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead aria-sort={sortBy === "totalEquivalentCostUsd" ? sortAsc ? "ascending" : "descending" : "none"}>
                    <button type="button" className="table-sort-btn" onClick={() => handleSort("totalEquivalentCostUsd")}>
                      {t(language, "insights.equivalentUsd")} {sortBy === "totalEquivalentCostUsd" ? (sortAsc ? "↑" : "↓") : ""}
                    </button>
                  </TableHead>
                  <TableHead>{t(language, "insights.cooldownStatus")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedModels.map((m) => (
                  <TableRow key={`${m.harness}-${m.model}-${m.action}-${m.quotaPool}-${m.billingMode}`}>
                    <TableCell className="font-mono">
                      <strong>{m.harness}</strong> / {m.model}
                    </TableCell>
                    <TableCell>{formatAgentActionLabel(language, m.action)}</TableCell>
                    <TableCell className="text-muted-foreground">{m.quotaPool}<div>{t(language, `insights.billing.${m.billingMode}` as MessageKey)}</div></TableCell>
                    <TableCell>{m.runs}</TableCell>
                    <TableCell>{formatPercent(m.runs > 0 ? m.succeededRuns / m.runs : 0)}</TableCell>
                    <TableCell>{formatDurationHuman(m.avgDurationMs)}</TableCell>
                    <TableCell>
                      {m.coverage.usageRuns > 0 ? formatTokenCount(m.avgTokens) : unavailable}
                      <CoverageNote coverage={m.coverage} total={m.runs} metric="usage" />
                    </TableCell>
                    <TableCell>
                      {m.cacheHitRate !== null ? formatPercent(m.cacheHitRate) : unavailable}
                      <div className="insights-coverage">{t(language, "insights.coverageMetric.cache")} · {coverageLabel(language, m.coverage.cacheRuns, m.runs)}</div>
                    </TableCell>
                    <TableCell>
                      {m.coverage.costRuns > 0 ? formatUsd(m.totalEquivalentCostUsd) : unavailable}
                      <CoverageNote coverage={m.coverage} total={m.runs} metric="cost" />
                    </TableCell>
                    <TableCell>
                      {m.coolingUntil ? (
                        <AsyncButton
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onAction={async () => {
                            const ok = await runBusy(() => api.clearModelCooldown(m.harness, m.model));
                            if (ok) {
                              showToastKey("evo.clearedCooldowns");
                            }
                          }}
                        >
                          {t(language, "insights.clearCooldown")}
                        </AsyncButton>
                      ) : (
                        <Badge size="sm" variant="secondary">{t(language, "insights.healthy")}</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>

          {insights.topRequirements.length > 0 && (
            <section className="doc-section" data-testid="insights-top-reqs-card">
              <div className="doc-section-head">
                <h3>{t(language, "insights.topRequirementsTitle")}</h3>
              </div>
              <p className="insights-coverage">{t(language, "insights.requirementsNote")}</p>
              <div className="audit-section-table">
                {insights.topRequirements.map((r) => (
                  <div
                    key={`${r.projectId}-${r.requirementId}`}
                    className="audit-section-row"
                    style={{ alignItems: "center", gap: 8, flexWrap: "wrap" }}
                  >
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid={`insights-jump-req-${r.requirementId}`}
                        onClick={() => void jumpToRequirementFromInsights(r.projectId, r.requirementId)}
                      >
                        <strong className="font-mono">{r.requirementId}</strong>
                      </Button>{" "}
                      <span className="xs">{r.requirementTitle}</span>{" "}
                      <span className="muted xs">({r.projectName})</span>
                    </div>
                    <div className="muted xs tabular-nums">
                      {t(language, "insights.runCount", { count: r.runs })} · {r.coverage.usageRuns > 0 ? formatTokenCount(r.tokens) : unavailable} · {t(language, "audit.equivShort")} {r.coverage.costRuns > 0 ? formatUsd(r.equivalentCostUsd) : unavailable}
                      <CoverageNote coverage={r.coverage} total={r.runs} metric="usage" />
                      <CoverageNote coverage={r.coverage} total={r.runs} metric="cost" />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : null}
    </div>
  );
}
