import type {
  AgentAction, AgentRunRecord, RunBillingMode, RunCostSource,
  RunDispatchReason, RunHandoffMode, RunTokenUsage,
} from "../../core/types.ts";

export interface MetricsCoverage {
  usageRuns: number;
  estimatedUsageRuns: number;
  unknownUsageSourceRuns: number;
  costRuns: number;
  estimatedCostRuns: number;
  toolRuns: number;
  cacheRuns: number;
  toolErrorRuns: number;
  compactionRuns: number;
}

export interface RunLedgerEntry {
  schemaVersion: 1;
  runId: string;
  projectId?: string;
  projectName?: string;
  projectRoot: string;
  nodeId: string;
  nodeName?: string;
  requirementId: string;
  threadId?: string;
  requirementTitle?: string;
  action: AgentAction;
  harness: string;
  model: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  reasoningEffort?: string;
  quotaPool: string;
  billingMode: RunBillingMode;
  status: AgentRunRecord["status"];
  dispatchReason?: RunDispatchReason;
  handoffMode?: RunHandoffMode;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  llmDurationMs?: number;
  toolDurationMs?: number;
  ttftMs?: number;
  usage?: RunTokenUsage;
  usageSource?: AgentRunRecord["usageSource"];
  apiCostUsd: number;
  equivalentCostUsd: number;
  costSource: RunCostSource;
  turnsCount?: number;
  toolCallsCount?: number;
  toolErrorCount?: number;
  compactionCount?: number;
  peakContextTokens?: number;
  contextWindow?: number;
  handoffTruncated?: boolean;
  rateLimited?: boolean;
  timedOut?: boolean;
  specChanged?: boolean;
  codeChanged?: boolean;
}

export interface InsightsQueryFilter {
  days?: number; // 7, 30, or 0 (all)
  projectId?: string;
  nodeId?: string;
  quotaPool?: string;
  harness?: string;
  action?: AgentAction;
  billingMode?: RunBillingMode;
  status?: AgentRunRecord["status"];
  now?: number;
}

export interface InsightsDiagnostic {
  id: string;
  severity: "info" | "warning" | "danger";
  kind: "fix_churn" | "low_cache" | "handoff_truncated" | "rate_limited";
  titleKey: string;
  detailKey: string;
  params: Record<string, string | number>;
  projectId?: string;
  requirementId?: string;
  harness?: string;
  model?: string;
}

export interface InsightsResponse {
  generatedAt: number;
  period: { from: number | null; to: number; timeZone: string };
  filter: {
    days: number;
    projectId?: string;
    nodeId?: string;
    quotaPool?: string;
    harness?: string;
    action?: AgentAction;
    billingMode?: RunBillingMode;
    status?: AgentRunRecord["status"];
  };
  kpi: {
    coverage: MetricsCoverage;
    totalRuns: number;
    succeededRuns: number;
    failedRuns: number;
    cancelledRuns: number;
    successRate: number;
    totalDurationMs: number;
    avgDurationMs: number;
    p50DurationMs: number;
    p95DurationMs: number;
    totalTokens: number;
    inputTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheHitRate: number | null;
    apiCostUsd: number;
    equivalentCostUsd: number;
    totalToolCalls: number;
    totalToolErrors: number;
    totalCompactions: number;
    rateLimitedRuns: number;
    timedOutRuns: number;
    degradedRuns: number;
  };
  dailySeries: Array<{
    date: string;
    coverage: MetricsCoverage;
    runs: number;
    tokens: number;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
    byAction: Record<string, { coverage: MetricsCoverage; runs: number; tokens: number; equivalentCostUsd: number }>;
    byQuotaPool: Record<string, { coverage: MetricsCoverage; runs: number; tokens: number; equivalentCostUsd: number }>;
  }>;
  heatmap: Array<{
    date: string;
    coverage: MetricsCoverage;
    runs: number;
    tokens: number;
    equivalentCostUsd: number;
    level: 0 | 1 | 2 | 3 | 4;
  }>;
  byAction: Array<{
    action: AgentAction;
    coverage: MetricsCoverage;
    runs: number;
    succeeded: number;
    tokens: number;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
  }>;
  byQuotaPool: Array<{
    quotaPool: string;
    coverage: MetricsCoverage;
    label: string;
    billingMode: RunBillingMode;
    runs: number;
    succeeded: number;
    tokens: number;
    cacheReadTokens: number;
    cacheHitRate: number | null;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
  }>;
  byHarness: Array<{
    harness: string;
    coverage: MetricsCoverage;
    runs: number;
    succeeded: number;
    tokens: number;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
  }>;
  byModel: Array<{
    harness: string;
    coverage: MetricsCoverage;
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
    avgDurationMs: number;
    avgTokens: number;
    cacheHitRate: number | null;
    avgEquivalentCostUsd: number;
    totalEquivalentCostUsd: number;
    totalApiCostUsd: number;
    coolingUntil: number | null;
  }>;
  topRequirements: Array<{
    projectId: string;
    coverage: MetricsCoverage;
    projectName: string;
    projectRoot: string;
    nodeId: string;
    requirementId: string;
    requirementTitle: string;
    runs: number;
    fixRuns: number;
    tokens: number;
    cacheHitRate: number | null;
    apiCostUsd: number;
    equivalentCostUsd: number;
    durationMs: number;
    toolCalls: number;
    lastRunAt: number;
    byAction: Record<string, number>;
  }>;
  diagnostics: InsightsDiagnostic[];
  facets: {
    projects: Array<{ id: string; name: string }>;
    nodes: Array<{ id: string; name: string }>;
    quotaPools: Array<{ id: string; label: string }>;
    harnesses: string[];
  };
}
