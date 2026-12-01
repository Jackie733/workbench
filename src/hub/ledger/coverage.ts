import type { MetricsCoverage, RunLedgerEntry } from "./types.ts";

export function emptyCoverage(): MetricsCoverage {
  return { usageRuns: 0, estimatedUsageRuns: 0, unknownUsageSourceRuns: 0, costRuns: 0, estimatedCostRuns: 0, toolRuns: 0, cacheRuns: 0, toolErrorRuns: 0, compactionRuns: 0 };
}

export function hasKnownCost(entry: RunLedgerEntry): boolean {
  return entry.costSource === "reported" || entry.costSource === "estimated" || entry.costSource === "free";
}

export function addCoverage(coverage: MetricsCoverage, entry: RunLedgerEntry): void {
  if (entry.usage) coverage.usageRuns++;
  if (entry.usage && entry.usageSource === "estimated") coverage.estimatedUsageRuns++;
  if (entry.usage && !entry.usageSource) coverage.unknownUsageSourceRuns++;
  if (hasKnownCost(entry)) coverage.costRuns++;
  if (entry.costSource === "estimated") coverage.estimatedCostRuns++;
  if (typeof entry.toolCallsCount === "number") coverage.toolRuns++;
  if (entry.usage && entry.usageSource === "reported" && entry.usage.inputTokens > 0) coverage.cacheRuns++;
  if (typeof entry.toolErrorCount === "number") coverage.toolErrorRuns++;
  if (typeof entry.compactionCount === "number") coverage.compactionRuns++;
}
