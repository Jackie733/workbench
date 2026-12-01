import * as path from "node:path";
import type { AgentAction, RunBillingMode } from "../../core/types.ts";
import { formatQuotaPoolLabel } from "../pricing.ts";
import { readHubConfig } from "../registry.ts";
import { addCoverage, emptyCoverage, hasKnownCost } from "./coverage.ts";
import { readRunLedger, runKey, scanProjectRunLedgerEntries } from "./storage.ts";
import { localDayKey, localDayStart, percentile } from "./time.ts";
import type { InsightsDiagnostic, InsightsQueryFilter, InsightsResponse, MetricsCoverage, RunLedgerEntry } from "./types.ts";

export function queryHubInsights(
  filter: InsightsQueryFilter,
  options: {
    cooldowns?: Record<string, number>;
    projects?: Array<{ id: string; name: string; root: string; nodeId?: string }>;
  } = {},
): InsightsResponse {
  const now = filter.now ?? Date.now();
  const days = filter.days === 0 ? 0 : filter.days === 30 ? 30 : 7;
  const hubCfg = readHubConfig();
  const projectsList = options.projects ?? hubCfg.projects;
  const allEntries = readRunLedger({ now });

  const seenRunIds = new Set(allEntries.map(runKey));
  scanProjectRunLedgerEntries(projectsList.filter((project) => !project.nodeId || project.nodeId === "local"), "local", (entry) => {
    const key = runKey(entry);
    if (seenRunIds.has(key)) return;
    seenRunIds.add(key);
    allEntries.push(entry);
  });
  const projectMap = new Map<string, string>();
  const projectByRootAndNode = new Map<string, { id: string; name: string }>();
  const nodeMap = new Map<string, string>();
  const poolSet = new Set<string>();
  const harnessSet = new Set<string>();
  for (const p of projectsList) {
    projectMap.set(p.id, p.name);
    projectByRootAndNode.set(`${p.nodeId ?? "local"}::${p.root}`, { id: p.id, name: p.name });
  }
  const resolveProjectMeta = (e: RunLedgerEntry) => {
    const matched = projectByRootAndNode.get(`${e.nodeId ?? "local"}::${e.projectRoot}`);
    return {
      projectId: e.projectId ?? matched?.id,
      projectName: e.projectName ?? matched?.name ?? (e.projectId ? projectMap.get(e.projectId) : undefined),
    };
  };
  for (const e of allEntries) {
    const meta = resolveProjectMeta(e);
    if (meta.projectId) {
      projectMap.set(meta.projectId, meta.projectName ?? projectMap.get(meta.projectId) ?? path.basename(e.projectRoot));
    }
    if (e.nodeId) nodeMap.set(e.nodeId, e.nodeName ?? (e.nodeId === "local" ? "本机" : e.nodeId));
    if (e.quotaPool) poolSet.add(e.quotaPool);
    if (e.harness) harnessSet.add(e.harness);
  }

  const matchesMetadata = (e: RunLedgerEntry): boolean => {
    if (e.status === "running" || e.startedAt > now) return false;
    if (filter.projectId && resolveProjectMeta(e).projectId !== filter.projectId) return false;
    if (filter.nodeId && e.nodeId !== filter.nodeId) return false;
    if (filter.quotaPool && e.quotaPool !== filter.quotaPool) return false;
    if (filter.harness && e.harness !== filter.harness) return false;
    if (filter.action && e.action !== filter.action) return false;
    if (filter.billingMode && e.billingMode !== filter.billingMode) return false;
    if (filter.status && e.status !== filter.status) return false;
    return true;
  };
  const from = days > 0 ? localDayStart(now, days - 1) : null;
  const entries = allEntries.filter((e) => matchesMetadata(e) && (from === null || e.startedAt >= from));

  // KPI aggregation
  let succeededRuns = 0;
  let failedRuns = 0;
  let cancelledRuns = 0;
  let totalDurationMs = 0;
  const durations: number[] = [];
  let inputTokens = 0;
  const coverage = emptyCoverage();
  let cacheInputTokens = 0;
  let reportedCacheReadTokens = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let apiCostUsd = 0;
  let equivalentCostUsd = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let totalCompactions = 0;
  let rateLimitedRuns = 0;
  let timedOutRuns = 0;
  let degradedRuns = 0;
  let handoffTruncatedCount = 0;

  const actionAcc = new Map<AgentAction, { coverage: MetricsCoverage; runs: number; succeeded: number; tokens: number; apiCostUsd: number; equivalentCostUsd: number; durationMs: number }>();
  const poolAcc = new Map<string, { coverage: MetricsCoverage; quotaPool: string; billingMode: RunBillingMode; runs: number; succeeded: number; tokens: number; cacheReadTokens: number; inputTokens: number; apiCostUsd: number; equivalentCostUsd: number; durationMs: number }>();
  const harnessAcc = new Map<string, { coverage: MetricsCoverage; runs: number; succeeded: number; tokens: number; apiCostUsd: number; equivalentCostUsd: number; durationMs: number }>();
  const modelAcc = new Map<string, {
    coverage: MetricsCoverage;
    harness: string;
    model: string;
    quotaPool: string;
    billingMode: RunBillingMode;
    action: AgentAction;
    runs: number;
    succeededRuns: number;
    failedRuns: number;
    timedOutRuns: number;
    rateLimitedRuns: number;
    degradedRuns: number;
    durationMs: number;
    tokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    apiCostUsd: number;
    equivalentCostUsd: number;
  }>();
  const reqAcc = new Map<string, {
    coverage: MetricsCoverage;
    projectId: string;
    projectName: string;
    projectRoot: string;
    nodeId: string;
    requirementId: string;
    requirementTitle: string;
    runs: number;
    fixRuns: number;
    tokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
    toolCalls: number;
    lastRunAt: number;
    byAction: Record<string, number>;
  }>();

  const dailyMap = new Map<string, InsightsResponse["dailySeries"][number]>();
  const ensureDay = (date: string) => {
    let cur = dailyMap.get(date);
    if (!cur) {
      cur = {
        date,
        coverage: emptyCoverage(),
        runs: 0,
        tokens: 0,
        apiCostUsd: 0,
        equivalentCostUsd: 0,
        durationMs: 0,
        byAction: {},
        byQuotaPool: {},
      };
      dailyMap.set(date, cur);
    }
    return cur;
  };
  if (days > 0) {
    for (let d = days - 1; d >= 0; d--) {
      ensureDay(localDayKey(localDayStart(now, d)));
    }
  }

  for (const e of entries) {
    addCoverage(coverage, e);
    const apiCost = hasKnownCost(e) ? e.apiCostUsd || 0 : 0;
    const equivalentCost = hasKnownCost(e) ? e.equivalentCostUsd || 0 : 0;
    if (e.status === "succeeded") succeededRuns++;
    else if (e.status === "failed") failedRuns++;
    else if (e.status === "cancelled") cancelledRuns++;

    const dur = Math.max(0, e.durationMs || 0);
    totalDurationMs += dur;
    durations.push(dur);

    const u = e.usage;
    const tok = u?.totalTokens ?? 0;
    const inTok = u?.inputTokens ?? 0;
    const cRead = u?.cacheReadTokens ?? 0;
    const cacheIn = e.usageSource === "reported" ? inTok : 0;
    const reportedRead = e.usageSource === "reported" ? cRead : 0;
    cacheInputTokens += cacheIn;
    reportedCacheReadTokens += reportedRead;
    inputTokens += inTok;
    uncachedInputTokens += u?.uncachedInputTokens ?? 0;
    cacheReadTokens += cRead;
    cacheWriteTokens += u?.cacheWriteTokens ?? 0;
    outputTokens += u?.outputTokens ?? 0;
    reasoningTokens += u?.reasoningTokens ?? 0;
    totalTokens += tok;
    apiCostUsd += apiCost;
    equivalentCostUsd += equivalentCost;
    totalToolCalls += e.toolCallsCount || 0;
    totalToolErrors += e.toolErrorCount || 0;
    totalCompactions += e.compactionCount || 0;
    if (e.rateLimited) rateLimitedRuns++;
    if (e.timedOut) timedOutRuns++;
    if (e.modelFallback) degradedRuns++;
    if (e.handoffTruncated) handoffTruncatedCount++;

    // Daily
    const dayKey = localDayKey(e.startedAt);
    const day = ensureDay(dayKey);
    addCoverage(day.coverage, e);
    day.runs += 1;
    day.tokens += tok;
    day.apiCostUsd += apiCost;
    day.equivalentCostUsd += equivalentCost;
    day.durationMs += dur;
    day.byAction[e.action] = {
      coverage: day.byAction[e.action]?.coverage ?? emptyCoverage(),
      runs: (day.byAction[e.action]?.runs ?? 0) + 1,
      tokens: (day.byAction[e.action]?.tokens ?? 0) + tok,
      equivalentCostUsd: (day.byAction[e.action]?.equivalentCostUsd ?? 0) + equivalentCost,
    };
    addCoverage(day.byAction[e.action]!.coverage, e);
    day.byQuotaPool[e.quotaPool] = {
      coverage: day.byQuotaPool[e.quotaPool]?.coverage ?? emptyCoverage(),
      runs: (day.byQuotaPool[e.quotaPool]?.runs ?? 0) + 1,
      tokens: (day.byQuotaPool[e.quotaPool]?.tokens ?? 0) + tok,
      equivalentCostUsd: (day.byQuotaPool[e.quotaPool]?.equivalentCostUsd ?? 0) + equivalentCost,
    };
    addCoverage(day.byQuotaPool[e.quotaPool]!.coverage, e);

    // By action
    const aPrev = actionAcc.get(e.action) ?? { coverage: emptyCoverage(), runs: 0, succeeded: 0, tokens: 0, apiCostUsd: 0, equivalentCostUsd: 0, durationMs: 0 };
    addCoverage(aPrev.coverage, e);
    aPrev.runs += 1;
    if (e.status === "succeeded") aPrev.succeeded += 1;
    aPrev.tokens += tok;
    aPrev.apiCostUsd += apiCost;
    aPrev.equivalentCostUsd += equivalentCost;
    aPrev.durationMs += dur;
    actionAcc.set(e.action, aPrev);

    // By quotaPool
    const pKey = JSON.stringify([e.quotaPool, e.billingMode]);
    const pPrev = poolAcc.get(pKey) ?? {
      coverage: emptyCoverage(),
      quotaPool: e.quotaPool,
      billingMode: e.billingMode,
      runs: 0,
      succeeded: 0,
      tokens: 0,
      cacheReadTokens: 0,
      inputTokens: 0,
      apiCostUsd: 0,
      equivalentCostUsd: 0,
      durationMs: 0,
    };
    addCoverage(pPrev.coverage, e);
    pPrev.runs += 1;
    if (e.status === "succeeded") pPrev.succeeded += 1;
    pPrev.tokens += tok;
    pPrev.cacheReadTokens += reportedRead;
    pPrev.inputTokens += cacheIn;
    pPrev.apiCostUsd += apiCost;
    pPrev.equivalentCostUsd += equivalentCost;
    pPrev.durationMs += dur;
    poolAcc.set(pKey, pPrev);

    // By harness
    const hPrev = harnessAcc.get(e.harness) ?? { coverage: emptyCoverage(), runs: 0, succeeded: 0, tokens: 0, apiCostUsd: 0, equivalentCostUsd: 0, durationMs: 0 };
    addCoverage(hPrev.coverage, e);
    hPrev.runs += 1;
    if (e.status === "succeeded") hPrev.succeeded += 1;
    hPrev.tokens += tok;
    hPrev.apiCostUsd += apiCost;
    hPrev.equivalentCostUsd += equivalentCost;
    hPrev.durationMs += dur;
    harnessAcc.set(e.harness, hPrev);

    // Attribute the outcome and telemetry to the model that actually ran.
    const model = e.effectiveModel || e.model;
    const mKey = JSON.stringify([e.harness, model, e.action, e.quotaPool, e.billingMode]);
    const mPrev = modelAcc.get(mKey) ?? {
      coverage: emptyCoverage(),
      harness: e.harness,
      model,
      quotaPool: e.quotaPool,
      billingMode: e.billingMode,
      action: e.action,
      runs: 0,
      succeededRuns: 0,
      failedRuns: 0,
      timedOutRuns: 0,
      rateLimitedRuns: 0,
      degradedRuns: 0,
      durationMs: 0,
      tokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      apiCostUsd: 0,
      equivalentCostUsd: 0,
    };
    addCoverage(mPrev.coverage, e);
    mPrev.runs += 1;
    if (e.status === "succeeded") mPrev.succeededRuns += 1;
    if (e.status === "failed") mPrev.failedRuns += 1;
    if (e.timedOut) mPrev.timedOutRuns += 1;
    if (e.rateLimited) mPrev.rateLimitedRuns += 1;
    if (e.modelFallback) mPrev.degradedRuns += 1;
    mPrev.durationMs += dur;
    mPrev.tokens += tok;
    mPrev.inputTokens += cacheIn;
    mPrev.cacheReadTokens += reportedRead;
    mPrev.apiCostUsd += apiCost;
    mPrev.equivalentCostUsd += equivalentCost;
    modelAcc.set(mKey, mPrev);

    // By requirement
    if (!e.requirementId || (e.threadId && e.requirementId === e.threadId)) continue;
    const meta = resolveProjectMeta(e);
    const projId = meta.projectId ?? e.projectRoot;
    const rKey = JSON.stringify([e.nodeId, projId, e.requirementId]);
    const rPrev = reqAcc.get(rKey) ?? {
      coverage: emptyCoverage(),
      projectId: projId,
      projectName: meta.projectName ?? path.basename(e.projectRoot),
      projectRoot: e.projectRoot,
      nodeId: e.nodeId,
      requirementId: e.requirementId,
      requirementTitle: e.requirementTitle ?? e.requirementId,
      runs: 0,
      fixRuns: 0,
      tokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      apiCostUsd: 0,
      equivalentCostUsd: 0,
      durationMs: 0,
      toolCalls: 0,
      lastRunAt: 0,
      byAction: {},
    };
    addCoverage(rPrev.coverage, e);
    rPrev.runs += 1;
    if (e.action === "fix") rPrev.fixRuns += 1;
    if (e.requirementTitle) rPrev.requirementTitle = e.requirementTitle;
    rPrev.tokens += tok;
    rPrev.inputTokens += cacheIn;
    rPrev.cacheReadTokens += reportedRead;
    rPrev.apiCostUsd += apiCost;
    rPrev.equivalentCostUsd += equivalentCost;
    rPrev.durationMs += dur;
    rPrev.toolCalls += e.toolCallsCount || 0;
    rPrev.lastRunAt = Math.max(rPrev.lastRunAt, e.startedAt);
    rPrev.byAction[e.action] = (rPrev.byAction[e.action] ?? 0) + 1;
    reqAcc.set(rKey, rPrev);
  }

  durations.sort((a, b) => a - b);
  const totalRuns = entries.length;
  const cooldowns = options.cooldowns ?? {};

  // The heatmap shares all metadata filters, but uses 84 local calendar days.
  const heatFrom = localDayStart(now, 83);
  const heatEntries = allEntries.filter((e) => matchesMetadata(e) && e.startedAt >= heatFrom);
  const heatMap = new Map<string, { coverage: MetricsCoverage; runs: number; tokens: number; equivalentCostUsd: number }>();
  for (let d = 83; d >= 0; d--) {
    heatMap.set(localDayKey(localDayStart(now, d)), { coverage: emptyCoverage(), runs: 0, tokens: 0, equivalentCostUsd: 0 });
  }
  for (const e of heatEntries) {
    const k = localDayKey(e.startedAt);
    const cell = heatMap.get(k);
    if (!cell) continue;
    addCoverage(cell.coverage, e);
    cell.runs += 1;
    cell.tokens += e.usage?.totalTokens ?? 0;
    cell.equivalentCostUsd += hasKnownCost(e) ? e.equivalentCostUsd || 0 : 0;
  }
  const maxHeatRuns = Math.max(1, ...Array.from(heatMap.values()).map((c) => c.runs));
  const heatmap = Array.from(heatMap.entries()).map(([date, cell]) => {
    const ratio = cell.runs / maxHeatRuns;
    const level: 0 | 1 | 2 | 3 | 4 =
      cell.runs === 0 ? 0 : ratio >= 0.75 ? 4 : ratio >= 0.5 ? 3 : ratio >= 0.25 ? 2 : 1;
    return { date, ...cell, level };
  });

  const requirements = Array.from(reqAcc.values())
    .map((r) => ({
      coverage: r.coverage,
      projectId: r.projectId,
      projectName: r.projectName,
      projectRoot: r.projectRoot,
      nodeId: r.nodeId,
      requirementId: r.requirementId,
      requirementTitle: r.requirementTitle,
      runs: r.runs,
      fixRuns: r.fixRuns,
      tokens: r.tokens,
      cacheHitRate: r.inputTokens > 0 ? r.cacheReadTokens / r.inputTokens : null,
      apiCostUsd: r.apiCostUsd,
      equivalentCostUsd: r.equivalentCostUsd,
      durationMs: r.durationMs,
      toolCalls: r.toolCalls,
      lastRunAt: r.lastRunAt,
      byAction: r.byAction,
    }))
    .sort((a, b) => b.equivalentCostUsd - a.equivalentCostUsd || b.tokens - a.tokens || b.runs - a.runs);
  const topRequirements = requirements.slice(0, 20);

  // Rule-based diagnostic suggestions
  const diagnostics: InsightsDiagnostic[] = [];
  for (const r of requirements) {
    if (r.fixRuns >= 3) {
      diagnostics.push({
        id: `diag-fix-${r.projectId}-${r.requirementId}`,
        severity: "warning",
        kind: "fix_churn",
        titleKey: "insights.diag.fixChurnTitle",
        detailKey: "insights.diag.fixChurnDetail",
        params: { id: r.requirementId, project: r.projectName, count: r.fixRuns },
        projectId: r.projectId,
        requirementId: r.requirementId,
      });
    }
  }
  const cacheHitRate = cacheInputTokens > 0 ? reportedCacheReadTokens / cacheInputTokens : null;
  if (coverage.cacheRuns >= 4 && cacheInputTokens > 20_000 && cacheHitRate !== null && cacheHitRate < 0.25) {
    diagnostics.push({
      id: "diag-low-cache",
      severity: "info",
      kind: "low_cache",
      titleKey: "insights.diag.lowCacheTitle",
      detailKey: "insights.diag.lowCacheDetail",
      params: { rate: Math.round(cacheHitRate * 100), runs: coverage.cacheRuns },
    });
  }
  if (totalRuns >= 3 && handoffTruncatedCount / totalRuns >= 0.25) {
    diagnostics.push({
      id: "diag-handoff-trunc",
      severity: "warning",
      kind: "handoff_truncated",
      titleKey: "insights.diag.handoffTruncTitle",
      detailKey: "insights.diag.handoffTruncDetail",
      params: { count: handoffTruncatedCount, total: totalRuns },
    });
  }
  for (const m of modelAcc.values()) {
    if (m.rateLimitedRuns >= 2) {
      diagnostics.push({
        id: `diag-rl-${JSON.stringify([m.harness, m.model, m.action, m.quotaPool, m.billingMode])}`,
        severity: "danger",
        kind: "rate_limited",
        titleKey: "insights.diag.rateLimitedTitle",
        detailKey: "insights.diag.rateLimitedDetail",
        params: { harness: m.harness, model: m.model, count: m.rateLimitedRuns },
        harness: m.harness,
        model: m.model,
      });
    }
  }

  return {
    generatedAt: now,
    period: { from, to: now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    filter: {
      days,
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
      ...(filter.nodeId ? { nodeId: filter.nodeId } : {}),
      ...(filter.quotaPool ? { quotaPool: filter.quotaPool } : {}),
      ...(filter.harness ? { harness: filter.harness } : {}),
      ...(filter.action ? { action: filter.action } : {}),
      ...(filter.billingMode ? { billingMode: filter.billingMode } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    },
    kpi: {
      coverage,
      totalRuns,
      succeededRuns,
      failedRuns,
      cancelledRuns,
      successRate: totalRuns > 0 ? succeededRuns / totalRuns : 0,
      totalDurationMs,
      avgDurationMs: totalRuns > 0 ? Math.round(totalDurationMs / totalRuns) : 0,
      p50DurationMs: percentile(durations, 0.5),
      p95DurationMs: percentile(durations, 0.95),
      totalTokens,
      inputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      cacheHitRate,
      apiCostUsd,
      equivalentCostUsd,
      totalToolCalls,
      totalToolErrors,
      totalCompactions,
      rateLimitedRuns,
      timedOutRuns,
      degradedRuns,
    },
    dailySeries: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    heatmap,
    byAction: Array.from(actionAcc.entries()).map(([action, v]) => ({ action, ...v })),
    byQuotaPool: Array.from(poolAcc.values())
      .map((p) => ({
        quotaPool: p.quotaPool,
        coverage: p.coverage,
        label: formatQuotaPoolLabel(p.quotaPool),
        billingMode: p.billingMode,
        runs: p.runs,
        succeeded: p.succeeded,
        tokens: p.tokens,
        cacheReadTokens: p.cacheReadTokens,
        cacheHitRate: p.inputTokens > 0 ? p.cacheReadTokens / p.inputTokens : null,
        apiCostUsd: p.apiCostUsd,
        equivalentCostUsd: p.equivalentCostUsd,
        durationMs: p.durationMs,
      }))
      .sort((a, b) => b.equivalentCostUsd - a.equivalentCostUsd || b.tokens - a.tokens || b.runs - a.runs),
    byHarness: Array.from(harnessAcc.entries())
      .map(([harness, v]) => ({ harness, ...v }))
      .sort((a, b) => b.runs - a.runs),
    byModel: Array.from(modelAcc.values())
      .map((m) => {
        const until = cooldowns[`${m.harness}::${m.model}`];
        return {
          harness: m.harness,
          coverage: m.coverage,
          model: m.model,
          quotaPool: m.quotaPool,
          billingMode: m.billingMode,
          action: m.action,
          runs: m.runs,
          succeededRuns: m.succeededRuns,
          failedRuns: m.failedRuns,
          timedOutRuns: m.timedOutRuns,
          rateLimitedRuns: m.rateLimitedRuns,
          degradedRuns: m.degradedRuns,
          avgDurationMs: m.runs > 0 ? Math.round(m.durationMs / m.runs) : 0,
          avgTokens: m.coverage.usageRuns > 0 ? Math.round(m.tokens / m.coverage.usageRuns) : 0,
          cacheHitRate: m.inputTokens > 0 ? m.cacheReadTokens / m.inputTokens : null,
          avgEquivalentCostUsd: m.coverage.costRuns > 0 ? m.equivalentCostUsd / m.coverage.costRuns : 0,
          totalEquivalentCostUsd: m.equivalentCostUsd,
          totalApiCostUsd: m.apiCostUsd,
          coolingUntil: typeof until === "number" && until > now ? until : null,
        };
      })
      .sort((a, b) => b.runs - a.runs || b.totalEquivalentCostUsd - a.totalEquivalentCostUsd),
    topRequirements,
    diagnostics: diagnostics.slice(0, 8),
    facets: {
      projects: Array.from(projectMap.entries()).map(([id, name]) => ({ id, name })),
      nodes: Array.from(nodeMap.entries()).map(([id, name]) => ({ id, name })),
      quotaPools: Array.from(poolSet.values())
        .sort()
        .map((id) => ({ id, label: formatQuotaPoolLabel(id) })),
      harnesses: Array.from(harnessSet.values()).sort(),
    },
  };
}
