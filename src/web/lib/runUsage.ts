import type { AgentRunRecord, TaskMessage } from "../../core/types.ts";

export interface LatestContextUsage {
  peakContextTokens: number;
  contextWindow: number;
  ratio: number;
  percent: number;
  level: "normal" | "warn" | "high";
}

/**
 * Resolves the latest reported context saturation for conversational runs (`turn` / `plan` / `heal`).
 * Returns `null` when no run has reported `peakContextTokens` + `contextWindow`, or when `/compact`
 * ran more recently than the last conversational run.
 */
export function computeLatestContextUsage(
  runs: readonly AgentRunRecord[],
  messages: readonly TaskMessage[] = [],
): LatestContextUsage | null {
  let latestCompactAt = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.slashCommand === "compact") {
      latestCompactAt = messages[i]!.at;
      break;
    }
  }
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (run.action !== "turn" && run.action !== "plan" && run.action !== "heal") continue;
    const runTs = run.endedAt ?? run.startedAt;
    if (latestCompactAt > 0 && runTs <= latestCompactAt) return null;
    if (
      typeof run.peakContextTokens === "number" &&
      run.peakContextTokens > 0 &&
      typeof run.contextWindow === "number" &&
      run.contextWindow > 0
    ) {
      const ratio = Math.max(0, run.peakContextTokens / run.contextWindow);
      const percent = Math.min(999, Math.round(ratio * 100));
      const level = ratio >= 0.85 ? "high" : ratio >= 0.7 ? "warn" : "normal";
      return {
        peakContextTokens: run.peakContextTokens,
        contextWindow: run.contextWindow,
        ratio,
        percent,
        level,
      };
    }
  }
  return null;
}

export interface TaskRunsUsageSummary {
  runCount: number;
  totalDurationMs: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number | null;
  totalCostUsd: number;
  hasCostData: boolean;
  hasEstimatedCost: boolean;
}

export function summarizeTaskRuns(runs: readonly AgentRunRecord[]): TaskRunsUsageSummary {
  let totalDurationMs = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let totalCostUsd = 0;
  let hasCostData = false;
  let hasEstimatedCost = false;

  for (const run of runs) {
    if (Number.isFinite(run.durationMs) && run.durationMs > 0) {
      totalDurationMs += run.durationMs;
    }
    if (run.usage) {
      totalTokens += Math.max(0, run.usage.totalTokens || 0);
      inputTokens += Math.max(0, run.usage.inputTokens || 0);
      outputTokens += Math.max(0, run.usage.outputTokens || 0);
      cacheReadTokens += Math.max(0, run.usage.cacheReadTokens || 0);
    }
    if (run.cost && run.cost.costSource !== "unknown") {
      const amount =
        run.cost.billingMode === "api" ? run.cost.apiCostUsd : run.cost.equivalentCostUsd;
      if (Number.isFinite(amount) && amount >= 0) {
        totalCostUsd += amount;
        hasCostData = true;
        if (run.cost.costSource === "estimated" || run.cost.billingMode === "subscription") {
          hasEstimatedCost = true;
        }
      }
    }
  }

  const cacheHitRate = inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null;

  return {
    runCount: runs.length,
    totalDurationMs,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheHitRate,
    totalCostUsd,
    hasCostData,
    hasEstimatedCost,
  };
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

export function formatDurationBrief(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function formatCostUsd(usd: number, approximate = false): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  const prefix = approximate ? "~$" : "$";
  if (usd < 0.01) return `${prefix}${usd.toFixed(4)}`;
  return `${prefix}${usd.toFixed(2)}`;
}
