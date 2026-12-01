import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentRunRecord, RequirementDetail, RunContextSnapshot, RunTraceEvent, TimelineEvent } from "../../src/core/types.ts";
import { collectAuditToolCalls, ExecutionAuditTab, TimelineRunsTab } from "../../src/web/components/ExecutionAuditTab.tsx";
import { t } from "../../src/web/i18n.ts";
import { queryKeys } from "../../src/web/queries.ts";
import { formatBytes } from "../../src/web/state.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const initialUi = useUiStore.getState();
const initialStream = useStreamStore.getState();
const originalUseSyncExternalStore = React.useSyncExternalStore;
beforeEach(() => {
  // Server rendering normally reads Zustand's boot snapshot; these tests seed the
  // current stores, so render the snapshot a browser would observe.
  React.useSyncExternalStore = ((subscribe, getSnapshot) =>
    originalUseSyncExternalStore(subscribe, getSnapshot, getSnapshot)) as typeof React.useSyncExternalStore;
});
afterEach(() => {
  React.useSyncExternalStore = originalUseSyncExternalStore;
  useUiStore.setState(initialUi, true);
  useStreamStore.setState(initialStream, true);
});

function run(id: string, extra: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return { id, action: "implement", harness: "omp", model: "model", status: "succeeded", startedAt: 1, endedAt: 2, exitCode: 0, durationMs: 1, logPath: "", ...extra };
}
function detail(runs: AgentRunRecord[], timeline: TimelineEvent[] = []): RequirementDetail {
  return { state: { id: "REQ-001", agentRuns: runs, timeline }, specMarkdown: "CURRENT SPEC", designMarkdown: "CURRENT DESIGN", handoffMarkdown: "CURRENT HANDOFF" } as RequirementDetail;
}
function renderAudit(d: RequirementDetail, snapshot: RunContextSnapshot | null = null): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  useUiStore.setState({ activeProjectId: "project-a", inspectedRunId: null, language: "en" });
  client.setQueryData(queryKeys.hubState, { hubMode: true, activeProjectId: "project-a", projects: [{ id: "project-a", root: "/a" }, { id: "project-b", root: "/b" }], nodes: [] });
  client.setQueryData(queryKeys.project("project-a"), { root: "/a", initialized: true });
  client.setQueryData(queryKeys.requirementRuns("project-a", d.state.id), d.state.agentRuns ?? []);
  for (const r of d.state.agentRuns ?? []) {
    client.setQueryData(queryKeys.runContext("project-a", d.state.id, r.id), { runId: r.id, hasContext: snapshot !== null, context: snapshot });
  }
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><ExecutionAuditTab d={d} /></QueryClientProvider>);
  client.clear();
  return html;
}
function start(callId: string, extra: Partial<Extract<RunTraceEvent, { type: "tool.start" }>> = {}): Extract<RunTraceEvent, { type: "tool.start" }> {
  return { type: "tool.start", seq: 1, ts: 1, turnIndex: 1, callId, toolName: "Read", category: "read", summary: "src/a.ts", filesTouched: ["src/a.ts"], ...extra };
}
function end(callId: string, extra: Partial<Extract<RunTraceEvent, { type: "tool.end" }>> = {}): Extract<RunTraceEvent, { type: "tool.end" }> {
  return { type: "tool.end", seq: 2, ts: 2, turnIndex: 1, callId, toolName: "Read", category: "read", summary: "src/a.ts", filesTouched: ["src/a.ts"], output: "file contents", ...extra };
}
const usage = { inputTokens: 100, uncachedInputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 105 };
const cost = { apiCostUsd: 0, equivalentCostUsd: 0, billingMode: "subscription" as const, costSource: "reported" as const, quotaPool: "pool", currency: "USD" as const };

function summary(html: string): string {
  return html.split('data-testid="req-audit-summary"')[1]!.split('<section class="doc-section">')[0]!;
}
function category(html: string, key: string): string {
  return html.split(`data-testid="context-cat-${key}"`)[1]!.split('class="audit-cat-bar"')[0]!;
}

describe("execution audit evidence and coverage", () => {
  test("counts unique lifecycle calls and paths, including end-only and pending calls", () => {
    const calls = collectAuditToolCalls([start("paired"), end("paired"), end("paired"), end("end-only"), start("pending")]);
    expect(calls.map((call) => call.callId)).toEqual(["paired", "end-only", "pending"]);
    expect(calls.map((call) => [...call.files])).toEqual([[["src/a.ts", "read"]], [["src/a.ts", "read"]], [["src/a.ts", "read"]]]);
  });

  test("deduplicates shell-inferred paths against both lifecycle file lists", () => {
    const calls = collectAuditToolCalls([
      start("shell", { toolName: "bash", category: "bash", summary: "rg token ./src/a.ts src/a.ts tests/b.ts", filesTouched: ["src/a.ts"] }),
      end("shell", { toolName: "bash", category: "bash", summary: "", filesTouched: ["./src/a.ts", "tests/b.ts"] }),
    ]);
    expect([...calls[0]!.files]).toEqual([["src/a.ts", "search"], ["tests/b.ts", "search"]]);
  });

  test("isolates live runs by the existing project-scope predicate", () => {
    useStreamStore.setState({ activeRuns: {
      local: { ...run("local"), status: "running", requirementId: "REQ-001", projectId: "project-a" },
      foreign: { ...run("foreign"), status: "running", requirementId: "REQ-001", projectId: "project-b" },
      root: { ...run("root-owned"), status: "running", requirementId: "REQ-001", root: "/a" },
      unknown: { ...run("unscoped"), status: "running", requirementId: "REQ-001" },
      other: { ...run("other-requirement"), status: "running", requirementId: "REQ-002", projectId: "project-a" },
    } });
    const html = renderAudit(detail([run("saved")]));
    expect(html).toContain('data-testid="audit-run-row-local"');
    expect(html).toContain('data-testid="audit-run-row-root-owned"');
    for (const id of ["foreign", "unscoped", "other-requirement"]) expect(html).not.toContain(`data-testid="audit-run-row-${id}"`);
  });

  test("keeps live metrics separate and appends sequential trace events without rescans", () => {
    useStreamStore.setState({
      activeRuns: { "RUN-1": { ...run("RUN-1"), status: "running", requirementId: "REQ-001", durationMs: 0 } },
      liveRunMetrics: {},
      runTraces: {},
    });
    useStreamStore.getState().updateLiveMetrics("RUN-1", { durationMs: 900 });
    expect(useStreamStore.getState().liveRunMetrics["RUN-1"]?.durationMs).toBe(900);
    expect(useStreamStore.getState().activeRuns["RUN-1"]?.durationMs).toBe(0);

    const first = { ...start("call-1"), seq: 1, ts: 1 };
    const second = { ...start("call-2"), seq: 2, ts: 2 };
    const third = { ...start("call-3"), seq: 3, ts: 3 };
    for (const event of [first, second, third]) useStreamStore.getState().pushTraceEvent("RUN-1", event);
    expect(useStreamStore.getState().runTraces["RUN-1"]?.events.map((event) => event.seq)).toEqual([1, 2, 3]);

    useStreamStore.getState().pushTraceEvent("RUN-1", second);
    expect(useStreamStore.getState().runTraces["RUN-1"]?.events.map((event) => event.seq)).toEqual([1, 2, 3]);

    useStreamStore.getState().pushTraceEvent("RUN-1", { ...start("call-0"), seq: 0, ts: 0 });
    expect(useStreamStore.getState().runTraces["RUN-1"]?.events.map((event) => event.seq)).toEqual([0, 1, 2, 3]);
  });

  test("uses final persisted metrics after a background run finishes", () => {
    const stream = useStreamStore.getState();
    stream.updateLiveMetrics("completed", {
      usage: { ...usage, totalTokens: 999 },
      cost: { ...cost, equivalentCostUsd: 999 },
      toolCallsCount: 999,
    });
    stream.markRunFinished("completed");
    // A delayed metrics frame must not reinstate an overlay over the final record.
    stream.updateLiveMetrics("completed", { toolCallsCount: 999 });
    const html = renderAudit(detail([run("completed", {
      usage,
      cost: { ...cost, equivalentCostUsd: 12.34 },
      toolCallsCount: 8,
    })]));
    expect(html).toContain("$12.34");
    expect(html).not.toContain("$999");
    expect(useStreamStore.getState().liveRunMetrics.completed).toBeUndefined();
  });

  test("keeps missing usage, cost and tool totals distinct from reported zero", () => {
    const missing = summary(renderAudit(detail([run("missing")])));
    expect(missing).toContain(t("en", "audit.notCollected"));
    expect(missing).toContain(t("en", "audit.usageCoverage", { reported: 0, estimated: 0, unknown: 0, total: 1 }));
    expect(missing).toContain(t("en", "audit.toolCoverage", { known: 0, total: 1 }));
    const known = summary(renderAudit(detail([run("known-zero", { usage: { ...usage, totalTokens: 0, inputTokens: 0 }, usageSource: "reported", cost, toolCallsCount: 0, compactionCount: 0 })])));
    expect(known).not.toContain("Not collected");
    expect(known).toContain(t("en", "audit.usageCoverage", { reported: 1, estimated: 0, unknown: 0, total: 1 }));
  });

  test("reports run-level mixed coverage and excludes estimated usage from cache hit rate", () => {
    const html = renderAudit(detail([
      run("reported", { usage, usageSource: "reported", cost: { ...cost, costSource: "estimated" }, toolCallsCount: 0 }),
      run("estimated", { usage: { ...usage, cacheReadTokens: 100 }, usageSource: "estimated", cost, tracePath: "real-trace" }),
      run("missing"),
    ]));
    const totals = summary(html);
    expect(totals).toContain(t("en", "audit.usageCoverage", { reported: 1, estimated: 1, unknown: 0, total: 3 }));
    expect(totals).toContain(t("en", "audit.costCoverage", { reported: 1, estimated: 1, total: 3 }));
    expect(totals).toContain(t("en", "audit.toolCoverage", { known: 1, total: 3 }));
    expect(totals).toContain("20%");
    expect(totals).toContain(t("en", "audit.cumulativeDuration"));
    expect(html).toContain(t("en", "audit.estimatedUsageTag"));
    expect(html).toContain(t("en", "audit.estimatedCostTag"));
  });

  test("unknown cost does not become a reported payment in totals or inspector", () => {
    const html = renderAudit(detail([run("unpriced", { cost: { ...cost, costSource: "unknown", apiCostUsd: 999, equivalentCostUsd: 999 } })]));
    expect(html).not.toContain("$999");
    expect(summary(html)).toContain(t("en", "audit.costCoverage", { reported: 0, estimated: 0, total: 1 }));
    expect(html).not.toContain(t("en", "audit.reportedCostTag"));
  });

  test("never uses present-day requirement documents as captured historical context", () => {
    const d = detail([run("historical")]);
    const first = renderAudit(d);
    const second = renderAudit({ ...d, specMarkdown: "CHANGED".repeat(1000), designMarkdown: "NEW DESIGN".repeat(1000), handoffMarkdown: "NEW HANDOFF".repeat(1000) });
    expect(category(first, "handoff")).toContain("Not collected");
    expect(category(first, "handoff")).toBe(category(second, "handoff"));
    expect(first).not.toContain("CURRENT HANDOFF");
    expect(first).not.toContain("200k");
  });

  test("uses immutable snapshot bytes rather than current documents", () => {
    const d = detail([run("snapshotted")]);
    const snapshot: RunContextSnapshot = {
      schemaVersion: 1, runId: "snapshotted", requirementId: "REQ-001", action: "implement", capturedAt: 1,
      handoffMode: "first_run", dispatchReason: "user", selectedTarget: { harness: "omp", model: "model" }, routeCandidates: [],
      specHashBefore: "historical", codeSnapshotHashBefore: null, handoffTotalBytes: 17, handoffBudgetBytes: 1000,
      handoffEstTokens: 5, promptBytes: 17, promptEstTokens: 5, sections: [], truncatedSections: [],
      handoffMarkdown: "IMMUTABLE HANDOFF", promptText: "IMMUTABLE PROMPT",
    };
    const first = renderAudit(d, snapshot);
    const second = renderAudit({ ...d, handoffMarkdown: "NEW".repeat(10_000) }, snapshot);
    expect(category(first, "handoff")).toContain(formatBytes(17));
    expect(category(first, "handoff")).toBe(category(second, "handoff"));
  });

  test("accepts captured handoff metrics from trace when the snapshot file is missing", () => {
    const snapshotEvent: RunTraceEvent = {
      type: "handoff.snapshot", seq: 1, ts: 1, handoffMode: "first_run", contextPath: "missing.json",
      handoffTotalBytes: 23, handoffBudgetBytes: 1000, handoffEstTokens: 6, promptBytes: 23, promptEstTokens: 6, sections: [], truncatedSections: [],
    };
    useStreamStore.setState({ runTraces: { trace: { events: [snapshotEvent], lastSeq: 1, hydrated: true, hasTrace: true } } });
    expect(category(renderAudit(detail([run("trace")])), "handoff")).toContain(formatBytes(23));
  });

  test("counts end-only trace payload without inventing usage or cost", () => {
    useStreamStore.setState({ runTraces: { trace: { events: [end("orphan")], lastSeq: 2, hydrated: true, hasTrace: true } } });
    const html = renderAudit(detail([run("trace")]));
    expect(category(html, "files")).toContain(formatBytes("file contents".length));
    expect(summary(html)).toContain("Not collected");
  });

  test("does not infer usage precision from reported cost or a trace path", () => {
    const html = renderAudit(detail([run("estimated", { usage, usageSource: "estimated", cost, tracePath: "trace" })]));
    expect(html).toContain(t("en", "audit.estimatedUsageSplit"));
    expect(html).not.toContain(t("en", "audit.source.apiExact"));
    const legacy = renderAudit(detail([run("legacy", { usage, cost: { ...cost, costSource: "estimated" } })]));
    expect(legacy).toContain(t("en", "audit.usageSourceUnknown"));
    expect(summary(legacy)).toContain(t("en", "audit.usageCoverage", { reported: 0, estimated: 0, unknown: 1, total: 1 }));
    expect(summary(legacy)).not.toContain("20%");
    expect(legacy).not.toContain(t("en", "audit.estimatedUsageTag"));
  });

  test("shows unknown capacity and preserves over-limit context pressure", () => {
    const unknown = renderAudit(detail([run("unknown", { peakContextTokens: 250_000 })]));
    expect(unknown).toContain(t("en", "audit.windowUnknown"));
    expect(unknown).not.toContain("200k");
    const over = renderAudit(detail([run("over", { peakContextTokens: 250_000, contextWindow: 200_000 })]));
    expect(over).toContain("125%");
  });

  test("classifies verification and design review events before actor-based fallback", () => {
    useUiStore.setState({ language: "en" });
    const timeline = [
      { at: 1, kind: "verified", actor: "agent", summary: "Verified result" },
      { at: 2, kind: "manual_checked", actor: "user", summary: "Manual result" },
      { at: 3, kind: "design_review_submitted", actor: "agent", summary: "Design review result" },
    ] as TimelineEvent[];
    const html = renderToStaticMarkup(<TimelineRunsTab d={detail([], timeline)} />);
    expect((html.match(/timeline-rail-dot tone-verify/g) ?? []).length).toBe(2);
    expect((html.match(/timeline-rail-dot tone-review/g) ?? []).length).toBe(1);
    expect(html).not.toContain("timeline-rail-dot tone-agent");
  });
});
