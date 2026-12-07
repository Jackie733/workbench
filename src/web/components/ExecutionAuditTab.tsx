import { QueryClientContext } from "@tanstack/react-query";
import { Activity, ArrowRight, Check, CircleOff, Clock, Cpu, GitBranch, Layers, Loader2, Wrench, X } from "lucide-react";
import { useContext, useMemo } from "react";
import type { AgentRunRecord, RequirementDetail } from "../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t } from "../i18n.ts";
import { openHandoff, openRunConsole, useHubStateQuery, useProjectQuery, useRequirementRunsQuery } from "../queries.ts";
import { AGENT_RUN_TONE, formatDurationHuman, formatPercent, formatTokenCount, formatUsd, matchesRequirementRunScope, resolveRequirementRunScope } from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { RunInspectorSection } from "./audit/RunInspectorSection.tsx";
import { TimelineRunsTabInner } from "./audit/TimelineRuns.tsx";
import { handoffModeLabel, mapRunToneToBadge } from "./audit/presentation.ts";

export { collectAuditToolCalls } from "./audit/analytics.ts";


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
          <Button size="xs" variant="ghost" type="button" data-testid="view-handoff-btn" onClick={() => void openHandoff(d.state.id)}>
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
