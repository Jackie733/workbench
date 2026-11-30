import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { appendRunLedger, queryHubInsights, type RunLedgerEntry } from "../../src/hub/ledger.ts";
import { InsightsView } from "../../src/web/components/InsightsView.tsx";
import { t } from "../../src/web/i18n.ts";
import { queryKeys } from "../../src/web/queries.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const previousHub = process.env.WORKBENCH_HUB_DIR;
let hub: string | undefined;
afterEach(() => {
  if (previousHub === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHub;
  if (hub) fs.rmSync(hub, { recursive: true, force: true });
  hub = undefined;
});

test("cost shares stay in dollars and missing measurements remain visibly incomplete", () => {
  hub = fs.mkdtempSync(path.join(os.tmpdir(), "wb-insights-accuracy-"));
  process.env.WORKBENCH_HUB_DIR = hub;
  const now = Date.now();
  const entry = (runId: string, patch: Partial<RunLedgerEntry>): RunLedgerEntry => ({
    schemaVersion: 1, runId, projectRoot: "/project", projectId: "project", nodeId: "local",
    requirementId: "REQ-001", action: "design", harness: "codex", model: "model",
    quotaPool: "paid", billingMode: "api", status: "succeeded",
    startedAt: now - 1000, endedAt: now, durationMs: 1000,
    apiCostUsd: 2, equivalentCostUsd: 2, costSource: "reported",
    ...patch,
  });
  appendRunLedger(entry("measured", {
    usageSource: "reported",
    usage: { inputTokens: 100, uncachedInputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, totalTokens: 120 },
    toolCallsCount: 0, toolErrorCount: 0, compactionCount: 0,
  }));
  appendRunLedger(entry("unknown", {
    status: "failed", quotaPool: "unknown", apiCostUsd: 999, equivalentCostUsd: 999, costSource: "unknown",
  }));
  appendRunLedger(entry("free", {
    status: "cancelled", quotaPool: "free", billingMode: "free", apiCostUsd: 0, equivalentCostUsd: 0,
    usageSource: "estimated",
    usage: { inputTokens: 900000, uncachedInputTokens: 900000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 900000 },
  }));
  appendRunLedger(entry("fallback", {
    modelFallback: true, apiCostUsd: 0, equivalentCostUsd: 0, costSource: "unknown",
  }));
  const insights = queryHubInsights({ days: 7, now }, { projects: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.hubInsights({ days: 7 }), insights);
  try {
    const html = renderToStaticMarkup(<QueryClientProvider client={client}><InsightsView /></QueryClientProvider>);
    const language = useUiStore.getInitialState().language;
    const pools = html.split('data-testid="insights-quota-pools-card"')[1]!.split("</section>")[0]!;
    const legend = pools.split('class="donut-legend"')[1]!.split('class="audit-section-table"')[0]!;
    expect(legend).toContain("100%");
    expect(legend).not.toContain("free");
    expect(legend).not.toContain("unknown");
    expect(pools).toContain(t(language, "audit.notCollected"));
    expect(html).toContain(t(language, "insights.outcomes", { succeeded: 2, failed: 1, cancelled: 1 }));
    expect(html).toContain(t(language, "insights.coverage", { known: 2, total: 4 }));
    expect(html).toContain(t(language, "insights.estimatedRuns", { count: 1 }));
    expect(insights.kpi.successRate).toBe(0.5);
    expect(insights.kpi.cacheHitRate).toBe(0.8);
    expect(insights.kpi.equivalentCostUsd).toBe(2);
  } finally {
    client.clear();
  }
});

test("an empty selected window does not hide the independent 84-day history", () => {
  hub = fs.mkdtempSync(path.join(os.tmpdir(), "wb-insights-history-"));
  process.env.WORKBENCH_HUB_DIR = hub;
  const now = Date.now();
  appendRunLedger({
    schemaVersion: 1, runId: "older-run", projectRoot: "/project", nodeId: "local",
    requirementId: "REQ-001", action: "design", harness: "codex", model: "model",
    quotaPool: "free", billingMode: "free", status: "succeeded",
    startedAt: now - 10 * 86_400_000, endedAt: now - 10 * 86_400_000 + 1000, durationMs: 1000,
    apiCostUsd: 0, equivalentCostUsd: 0, costSource: "free",
  });
  const insights = queryHubInsights({ days: 7, now }, { projects: [] });
  const client = new QueryClient();
  client.setQueryData(queryKeys.hubInsights({ days: 7 }), insights);
  try {
    const html = renderToStaticMarkup(<QueryClientProvider client={client}><InsightsView /></QueryClientProvider>);
    const language = useUiStore.getInitialState().language;
    expect(html).toContain(t(language, "insights.empty"));
    expect(html).toContain(t(language, "insights.heatmap84d"));
    expect(html.split('class="heatmap-stats"')[1]).toContain("<strong>1</strong>");
  } finally {
    client.clear();
  }
});
