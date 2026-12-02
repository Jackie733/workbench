import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cancelRequirement, createRequirement, finishAgentRun, initProject, listRequirements, startAgentRun } from "../../src/core/engine.ts";
import { mutateRequirement } from "../../src/core/store.ts";
import { appendThreadMessage, createProjectThread, recordThreadAgentRun, updateProjectThread } from "../../src/core/threads.ts";
import { WORKBENCH_DIR, type AgentRunRecord, type RunTokenUsage } from "../../src/core/types.ts";
import { validateAgentRunRecord } from "../../src/core/validate.ts";
import { appendRunLedger, queryHubInsights, readRunLedger, runLedgerFilePath, scanProjectRunLedgerEntries, type RunLedgerEntry } from "../../src/hub/ledger.ts";
import { computeRunCost, enrichAgentRunRecord, resolveModelSpec } from "../../src/hub/pricing.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";

const dirs: string[] = [];
const originalHub = process.env.WORKBENCH_HUB_DIR;
const originalTz = process.env.TZ;
const now = new Date("2026-11-20T12:00:00Z").getTime();

function tempHub(inWorktree = false): string {
  const dir = fs.mkdtempSync(path.join(inWorktree ? process.cwd() : os.tmpdir(), ".wb-ledger-regression-"));
  dirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

function entry(id: string, patch: Partial<RunLedgerEntry> = {}): RunLedgerEntry {
  return {
    schemaVersion: 1, runId: id, projectRoot: "/tmp/real-project", requirementId: "REQ-001",
    action: "implement", harness: "codex", model: "gpt-5.4", quotaPool: "openai-codex", billingMode: "subscription",
    status: "succeeded", startedAt: now - 1000, endedAt: now, durationMs: 1000,
    apiCostUsd: 0, equivalentCostUsd: 0, costSource: "unknown", ...patch,
  };
}

function usage(totalTokens = 100): RunTokenUsage {
  return { inputTokens: totalTokens * 0.8, uncachedInputTokens: totalTokens * 0.4, cacheReadTokens: totalTokens * 0.4, cacheWriteTokens: 0, outputTokens: totalTokens * 0.2, reasoningTokens: 0, totalTokens };
}

function record(id: string, patch: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return { id, action: "ask", harness: "codex", model: "gpt-5.4", status: "succeeded", startedAt: now - 1000, endedAt: now, exitCode: 0, durationMs: 1000, logPath: `runs/run-${id}.log`, ...patch };
}

afterEach(() => {
  if (originalHub === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = originalHub;
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("insights ledger correctness", () => {
  test("keeps legitimate temporary-root projects and never rewrites a ledger on read", () => {
    tempHub(true);
    appendRunLedger(entry("RUN-TEMP"));
    const before = fs.readFileSync(runLedgerFilePath());
    expect(readRunLedger({ now })).toHaveLength(1);
    expect(queryHubInsights({ days: 0, now }, { projects: [] }).kpi.totalRuns).toBe(1);
    expect(fs.readFileSync(runLedgerFilePath()).equals(before)).toBe(true);
  });

  test("durably deduplicates local runs, retains historical node-scoped IDs, and propagates append failures", () => {
    tempHub();
    appendRunLedger(entry("RUN-DUP"));
    const originalSize = fs.statSync(runLedgerFilePath()).size;
    appendRunLedger(entry("RUN-DUP"));
    expect(fs.statSync(runLedgerFilePath()).size).toBe(originalSize);
    appendRunLedger(entry("RUN-DUP", { equivalentCostUsd: 123 }));
    appendRunLedger(entry("RUN-DUP", { nodeId: "node-b" }));
    expect(readRunLedger({ now })).toHaveLength(2);
    const lines = fs.readFileSync(runLedgerFilePath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(readRunLedger({ now }).find((run) => run.nodeId === undefined)?.equivalentCostUsd).toBe(123);
    fs.rmSync(runLedgerFilePath());
    fs.mkdirSync(runLedgerFilePath());
    expect(() => appendRunLedger(entry("RUN-FAIL"))).toThrow();
  });

  test("does not discard older runs when a ledger exceeds 16 MiB and 20,000 entries", () => {
    tempHub();
    const file = runLedgerFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = Array.from({ length: 20_001 }, (_, i) => JSON.stringify(entry(`RUN-HISTORY-${i}`, { projectName: "p".repeat(80), requirementTitle: "x".repeat(200), usage: usage(), usageSource: "reported" })));
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    expect(fs.statSync(file).size).toBeGreaterThan(16 * 1024 * 1024);
    appendRunLedger(entry("RUN-NEW"));
    const history = readRunLedger({ now });
    expect(history).toHaveLength(20_002);
    expect(history.some((run) => run.runId === "RUN-HISTORY-0")).toBe(true);
  });

  test("shares resolved project and status filters between KPI and heatmap", () => {
    tempHub();
    appendRunLedger(entry("RUN-LEGACY-PROJECT", { projectId: undefined }));
    appendRunLedger(entry("RUN-OTHER-STATUS", { status: "failed" }));
    appendRunLedger(entry("RUN-OTHER-PROJECT", { projectRoot: "/tmp/another-project" }));
    const result = queryHubInsights({ days: 7, now, projectId: "project-a", status: "succeeded" }, { projects: [{ id: "project-a", name: "Real project", root: "/tmp/real-project" }] });
    expect(result.kpi.totalRuns).toBe(1);
    expect(result.heatmap.reduce((sum, cell) => sum + cell.runs, 0)).toBe(1);
    expect(result.heatmap.find((cell) => cell.runs === 1)?.coverage).toEqual(result.kpi.coverage);
  });

  test("reads historical node metadata and deduplicates old JSONL without exposing node filters", () => {
    tempHub();
    const historical = entry("RUN-LEGACY", { nodeId: "local", nodeName: "Old local label", equivalentCostUsd: 1, costSource: "reported" });
    const remoteHistory = entry("RUN-LEGACY", { nodeId: "old-machine", nodeName: "Old machine", equivalentCostUsd: 2, costSource: "reported" });
    const file = runLedgerFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      JSON.stringify(historical), "{malformed historical row",
      JSON.stringify(remoteHistory), JSON.stringify({ ...historical, equivalentCostUsd: 3 }),
    ].join("\n") + "\n");
    const before = fs.readFileSync(file);
    const history = readRunLedger({ now });
    expect(history).toHaveLength(2);
    expect(history.find((run) => run.nodeId === "local")).toMatchObject({ nodeName: "Old local label", equivalentCostUsd: 3 });
    expect(history.find((run) => run.nodeId === "old-machine")).toMatchObject({ nodeName: "Old machine", equivalentCostUsd: 2 });
    const selected = queryHubInsights({ days: 7, now, projectId: "registered-project" }, {
      projects: [{ id: "registered-project", name: "Registered local", root: "/tmp/real-project" }],
    });
    expect(selected.kpi.totalRuns).toBe(1);
    expect(selected.kpi.equivalentCostUsd).toBe(3);
    expect(selected.heatmap.reduce((sum, cell) => sum + cell.runs, 0)).toBe(1);
    expect(selected.topRequirements).toHaveLength(1);
    expect(selected.topRequirements[0]).toMatchObject({ projectId: "registered-project", projectName: "Registered local", runs: 1 });
    expect(selected.topRequirements[0]).not.toHaveProperty("nodeId");
    expect(selected.filter).not.toHaveProperty("nodeId");
    expect(selected.facets).not.toHaveProperty("nodes");
    expect(fs.readFileSync(file)).toEqual(before);
    appendRunLedger(entry("RUN-LEGACY", { equivalentCostUsd: 4, costSource: "reported" }));
    expect(readRunLedger({ now })).toHaveLength(2);
    expect(queryHubInsights({ days: 7, now }, { projects: [] }).kpi.equivalentCostUsd).toBe(6);
  });

  test("resolves same-root history only for local entries and excludes remote history from every project-filtered rollup", () => {
    tempHub();
    appendRunLedger(entry("RUN-LOCAL", { usage: usage(100), usageSource: "reported" }));
    appendRunLedger(entry("RUN-OLD-LOCAL", { nodeId: "local", usage: usage(200), usageSource: "reported" }));
    appendRunLedger(entry("RUN-REMOTE", {
      nodeId: "old-machine", usage: usage(900), usageSource: "reported",
      equivalentCostUsd: 9, costSource: "reported",
    }));
    const projects = [{ id: "registered-project", name: "Registered local", root: "/tmp/real-project" }];
    const all = queryHubInsights({ days: 7, now }, { projects });
    expect(all.kpi.totalRuns).toBe(3);
    expect(all.topRequirements).toHaveLength(2);
    expect(all.topRequirements.find((r) => r.projectId === "registered-project")).toMatchObject({
      projectName: "Registered local", runs: 2, tokens: 300,
    });
    expect(all.topRequirements.find((r) => r.projectId !== "registered-project")).toMatchObject({
      projectName: "real-project", projectRoot: "/tmp/real-project", runs: 1, tokens: 900,
    });
    expect(all.facets.projects).toEqual([{ id: "registered-project", name: "Registered local" }]);

    const selected = queryHubInsights({ days: 7, now, projectId: "registered-project" }, { projects });
    expect(selected.kpi).toMatchObject({ totalRuns: 2, totalTokens: 300, equivalentCostUsd: 0 });
    expect(selected.topRequirements).toHaveLength(1);
    expect(selected.topRequirements[0]).toMatchObject({ projectId: "registered-project", runs: 2, tokens: 300 });
    expect(selected.dailySeries.reduce((sum, day) => sum + day.runs, 0)).toBe(2);
    expect(selected.heatmap.reduce((sum, day) => sum + day.runs, 0)).toBe(2);
    expect(selected.byAction).toMatchObject([{ action: "implement", runs: 2, tokens: 300 }]);
    expect(selected.byQuotaPool).toMatchObject([{ runs: 2, tokens: 300 }]);
    expect(selected.byHarness).toMatchObject([{ runs: 2, tokens: 300 }]);
    expect(selected.byModel).toMatchObject([{ runs: 2, avgTokens: 150 }]);
  });

  test("keeps unresolved local and remote requirement rankings and churn diagnostics separate by historical machine", () => {
    tempHub();
    const names = ["Local history", "Remote A", "Remote B"];
    for (const [index, nodeId] of [undefined, "old-a", "old-b"].entries()) {
      for (let i = 0; i < 2; i++) {
        appendRunLedger(entry(`RUN-SHARED-${i}`, {
          nodeId: index === 0 && i === 1 ? "local" : nodeId,
          projectName: names[index], action: "fix",
          usage: usage((index + 1) * 100), usageSource: "reported",
          equivalentCostUsd: index + 1, costSource: "reported",
        }));
      }
    }
    const result = queryHubInsights({ days: 7, now }, { projects: [] });
    expect(readRunLedger({ now })).toHaveLength(6);
    expect(result.kpi).toMatchObject({ totalRuns: 6, totalTokens: 1200, equivalentCostUsd: 12 });
    expect(result.topRequirements).toHaveLength(3);
    expect(result.topRequirements.map((r) => ({
      projectName: r.projectName, requirementId: r.requirementId, runs: r.runs,
      tokens: r.tokens, equivalentCostUsd: r.equivalentCostUsd,
    }))).toEqual([
      { projectName: "Remote B", requirementId: "REQ-001", runs: 2, tokens: 600, equivalentCostUsd: 6 },
      { projectName: "Remote A", requirementId: "REQ-001", runs: 2, tokens: 400, equivalentCostUsd: 4 },
      { projectName: "Local history", requirementId: "REQ-001", runs: 2, tokens: 200, equivalentCostUsd: 2 },
    ]);
    expect(new Set(result.topRequirements.map((r) => r.projectId)).size).toBe(3);
    expect(result.topRequirements.every((r) => r.projectRoot === "/tmp/real-project")).toBe(true);
    expect(result.diagnostics.filter((d) => d.kind === "fix_churn")).toEqual([]);
    expect(result.facets.projects).toEqual([]);
  });

  test("retains explicit historical remote project IDs as selectable identities without borrowing same-root local names", () => {
    tempHub();
    const remoteProjectId = "old-machine:/tmp/real-project";
    appendRunLedger(entry("RUN-OLD-REMOTE", {
      nodeId: "old-machine", projectId: remoteProjectId, projectName: "Historical remote",
      equivalentCostUsd: 2, costSource: "reported",
    }));
    appendRunLedger(entry("RUN-OLD-REMOTE-2", {
      nodeId: "old-machine", projectId: remoteProjectId, equivalentCostUsd: 3, costSource: "reported",
    }));
    appendRunLedger(entry("RUN-LOCAL"));
    const projects = [{ id: "registered-project", name: "Registered local", root: "/tmp/real-project" }];
    const selected = queryHubInsights({ days: 7, now, projectId: remoteProjectId }, { projects });
    expect(selected.kpi).toMatchObject({ totalRuns: 2, equivalentCostUsd: 5 });
    expect(selected.topRequirements).toHaveLength(1);
    expect(selected.topRequirements[0]).toMatchObject({
      projectId: remoteProjectId, projectName: "Historical remote", runs: 2, equivalentCostUsd: 5,
    });
    expect(selected.heatmap.reduce((sum, day) => sum + day.runs, 0)).toBe(2);
    expect(selected.facets.projects).toEqual([
      { id: "registered-project", name: "Registered local" },
      { id: remoteProjectId, name: "Historical remote" },
    ]);
    const local = queryHubInsights({ days: 7, now, projectId: "registered-project" }, { projects });
    expect(local.kpi.totalRuns).toBe(1);
    expect(local.topRequirements).toMatchObject([{ projectId: "registered-project", runs: 1 }]);
  });

  for (const localNow of ["2026-03-10T00:30:00", "2026-11-03T00:30:00"]) {
    test(`uses inclusive natural days across DST at ${localNow}, excluding future and running records`, () => {
      tempHub();
      process.env.TZ = "America/New_York";
      const instant = new Date(localNow).getTime();
      const first = new Date(instant);
      first.setHours(0, 0, 0, 0);
      first.setDate(first.getDate() - 6);
      appendRunLedger(entry("RUN-BOUNDARY", { startedAt: first.getTime() }));
      appendRunLedger(entry("RUN-BEFORE", { startedAt: first.getTime() - 1 }));
      appendRunLedger(entry("RUN-TODAY", { startedAt: instant }));
      appendRunLedger(entry("RUN-FUTURE", { startedAt: instant + 1 }));
      appendRunLedger(entry("RUN-ACTIVE", { startedAt: instant - 1, status: "running" }));
      const result = queryHubInsights({ days: 7, now: instant }, { projects: [] });
      expect(result.kpi.totalRuns).toBe(2);
      expect(readRunLedger({ days: 7, now: instant })).toHaveLength(2);
      expect(result.dailySeries).toHaveLength(7);
      expect(new Set(result.dailySeries.map((day) => day.date)).size).toBe(7);
      expect(new Set(result.heatmap.map((day) => day.date)).size).toBe(84);
      expect(result.period).toEqual({ from: first.getTime(), to: instant, timeZone: "America/New_York" });
      const month = new Date(instant);
      month.setHours(0, 0, 0, 0);
      month.setDate(month.getDate() - 29);
      appendRunLedger(entry("RUN-MONTH-BOUNDARY", { startedAt: month.getTime() }));
      appendRunLedger(entry("RUN-BEFORE-MONTH", { startedAt: month.getTime() - 1 }));
      const result30 = queryHubInsights({ days: 30, now: instant }, { projects: [] });
      expect(result30.dailySeries).toHaveLength(30);
      expect(result30.period.from).toBe(month.getTime());
      expect(result30.kpi.totalRuns).toBe(4);
      expect(queryHubInsights({ days: 0, now: instant }, { projects: [] }).period.from).toBeNull();
    });
  }

  test("uses nearest-rank percentiles for one, two and four runs", () => {
    tempHub();
    appendRunLedger(entry("RUN-D1", { durationMs: 10 }));
    expect(queryHubInsights({ days: 0, now }, { projects: [] }).kpi).toMatchObject({ p50DurationMs: 10, p95DurationMs: 10 });
    appendRunLedger(entry("RUN-D2", { durationMs: 100 }));
    expect(queryHubInsights({ days: 0, now }, { projects: [] }).kpi).toMatchObject({ p50DurationMs: 10, p95DurationMs: 100 });
    appendRunLedger(entry("RUN-D3", { durationMs: 20 }));
    appendRunLedger(entry("RUN-D4", { durationMs: 30 }));
    expect(queryHubInsights({ days: 0, now }, { projects: [] }).kpi).toMatchObject({ p50DurationMs: 20, p95DurationMs: 100 });
  });

  test("counts fallback successes consistently and keeps model/action/pool/billing attribution distinct", () => {
    tempHub();
    appendRunLedger(entry("RUN-FALLBACK", { model: "requested", effectiveModel: "actual", modelFallback: true }));
    appendRunLedger(entry("RUN-NATIVE", { model: "actual" }));
    appendRunLedger(entry("RUN-API", { model: "actual", billingMode: "api" }));
    appendRunLedger(entry("RUN-POOL", { model: "actual", quotaPool: "other" }));
    appendRunLedger(entry("RUN-ACTION", { model: "actual", action: "review", status: "failed" }));
    const result = queryHubInsights({ days: 0, now }, { projects: [] });
    expect(result.byModel).toHaveLength(4);
    expect(result.byModel.every((row) => row.model === "actual")).toBe(true);
    expect(result.byModel.reduce((sum, row) => sum + row.succeededRuns, 0)).toBe(result.kpi.succeededRuns);
    expect(result.kpi.successRate).toBe(4 / 5);
    expect(result.kpi.degradedRuns).toBe(1);
    expect(result.byModel.find((row) => row.runs === 2)).toMatchObject({ succeededRuns: 2, degradedRuns: 1 });
    expect(result.byQuotaPool).toHaveLength(3);
  });

  test("retains missing metrics and provenance, uses only known denominators, and excludes estimates from cache accuracy", () => {
    tempHub();
    appendRunLedger(entry("RUN-REPORTED", { usage: usage(), usageSource: "reported", equivalentCostUsd: 10, costSource: "estimated", toolCallsCount: 0, toolErrorCount: 0 }));
    appendRunLedger(entry("RUN-ESTIMATED", { status: "failed", usage: usage(900), usageSource: "estimated", equivalentCostUsd: 999, costSource: "unknown" }));
    appendRunLedger(entry("RUN-OLD-SOURCE", { usage: usage(), costSource: "reported", compactionCount: 0 }));
    appendRunLedger(entry("RUN-MISSING"));
    const result = queryHubInsights({ days: 7, now }, { projects: [] });
    const expected = { usageRuns: 3, estimatedUsageRuns: 1, unknownUsageSourceRuns: 1, costRuns: 2, estimatedCostRuns: 1, toolRuns: 1, cacheRuns: 1, toolErrorRuns: 1, compactionRuns: 1 };
    expect(result.kpi.coverage).toEqual(expected);
    for (const aggregate of [result.byModel[0], result.byQuotaPool[0], result.topRequirements[0], result.byAction[0], result.byHarness[0], result.dailySeries.find((day) => day.runs > 0)]) expect(aggregate?.coverage).toEqual(expected);
    expect(result.dailySeries.find((day) => day.runs > 0)?.byAction.implement?.coverage).toEqual(expected);
    expect(result.byModel[0]).toMatchObject({ avgTokens: 367, avgEquivalentCostUsd: 5, totalEquivalentCostUsd: 10, cacheHitRate: 0.5 });
    expect(result.kpi).toMatchObject({ totalTokens: 1100, equivalentCostUsd: 10, cacheHitRate: 0.5, totalToolCalls: 0 });
    expect(readRunLedger({ now }).find((run) => run.runId === "RUN-MISSING")?.toolCallsCount).toBeUndefined();
    const onlyEstimated = queryHubInsights({ days: 0, now, status: "failed" }, { projects: [] });
    expect(onlyEstimated.kpi.cacheHitRate).toBeNull();
  });

  test("never diagnoses estimated cache rates or overlapping tool-time percentages; diagnoses churn outside the top twenty", () => {
    tempHub();
    for (let i = 0; i < 20; i++) appendRunLedger(entry(`RUN-EXPENSIVE-${i}`, { requirementId: `REQ-${i + 2}`, equivalentCostUsd: 100, costSource: "reported" }));
    for (let i = 0; i < 4; i++) appendRunLedger(entry(`RUN-CHEAP-${i}`, { requirementId: "REQ-CHEAP", action: "fix", usage: usage(30_000), usageSource: "estimated", durationMs: 100_000, toolDurationMs: 250_000 }));
    const result = queryHubInsights({ days: 0, now }, { projects: [] });
    expect(result.topRequirements.some((row) => row.requirementId === "REQ-CHEAP")).toBe(false);
    expect(result.diagnostics.some((diagnostic) => diagnostic.kind === "fix_churn" && diagnostic.requirementId === "REQ-CHEAP")).toBe(true);
    expect(result.diagnostics.some((diagnostic) => diagnostic.kind === "low_cache")).toBe(false);
    expect(result.kpi.cacheHitRate).toBeNull();
    expect(result.diagnostics.every((diagnostic) => !("pct" in diagnostic.params))).toBe(true);
  });

  test("does not rank unassociated conversations but includes requirement-linked thread runs", () => {
    tempHub();
    appendRunLedger(entry("RUN-CHAT", { threadId: "THR-chat", requirementId: "" }));
    appendRunLedger(entry("RUN-OLD-CHAT", { threadId: "THR-old", requirementId: "THR-old" }));
    appendRunLedger(entry("RUN-LINKED-CHAT", { threadId: "THR-linked", requirementId: "REQ-001" }));
    const result = queryHubInsights({ days: 0, now }, { projects: [] });
    expect(result.kpi.totalRuns).toBe(3);
    expect(result.topRequirements).toHaveLength(1);
    expect(result.topRequirements[0]).toMatchObject({ requirementId: "REQ-001", runs: 1 });
  });

  test("recovers completed/cancelled requirements, archived threads and telemetry-free runs without read-time persistence", async () => {
    const hub = tempHub();
    const root = path.join(hub, "project");
    fs.mkdirSync(root);
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    await initProject(root, { name: "Historical", privacyMode: "local" });
    const done = await createRequirement(root, { goal: "Completed history" });
    const cancelled = await createRequirement(root, { goal: "Cancelled history" });
    await startAgentRun(root, done.state.id, record("RUN-DONE", { durationMs: 0 }));
    await startAgentRun(root, cancelled.state.id, record("RUN-CANCELLED", { durationMs: 0 }));
    await cancelRequirement(root, cancelled.state.id, { reason: "Not needed" });
    await mutateRequirement(root, done.state.id, undefined, (bundle) => ({ state: {
      ...bundle.state, stage: "done", acceptance: { acceptedAt: now, specHash: bundle.state.specHash, codeSnapshotHash: "a".repeat(64), verificationIds: [] },
      deliverySettlement: { acceptedAt: now, mode: "local", targetBranch: "main", landedCommit: "a".repeat(40), landedAt: now, mainSync: "complete", sandboxCleanup: "complete", reason: null },
    } }));
    expect(listRequirements(root)).toHaveLength(0);
    const thread = await createProjectThread(root, { title: "Archived discussion" });
    await recordThreadAgentRun(root, thread.id, record("RUN-THREAD"));
    await recordThreadAgentRun(root, thread.id, record("RUN-THREAD-LINKED"));
    await appendThreadMessage(root, thread.id, { actor: "agent", message: "Linked response", runId: "RUN-THREAD-LINKED", focusedReqId: done.state.id });
    await updateProjectThread(root, thread.id, { archived: true });
    const scanned: RunLedgerEntry[] = [];
    scanProjectRunLedgerEntries([{ root }], (run) => scanned.push(run));
    expect(scanned).toHaveLength(4);
    expect(scanned.every((run) => run.nodeId === undefined && run.nodeName === undefined)).toBe(true);
    expect(scanned.find((run) => run.runId === "RUN-DONE")).toMatchObject({ durationMs: 0, costSource: "unknown" });
    expect(scanned.find((run) => run.runId === "RUN-DONE")?.toolCallsCount).toBeUndefined();
    expect(scanned.find((run) => run.runId === "RUN-THREAD")?.requirementId).toBe("");
    expect(scanned.find((run) => run.runId === "RUN-THREAD-LINKED")?.requirementId).toBe(done.state.id);
    expect(() => scanProjectRunLedgerEntries([{ root }], () => { throw new Error("durability failed"); })).toThrow("durability failed");
    const result = queryHubInsights({ days: 0, now }, { projects: [{ id: "historical", name: "Historical", root }] });
    expect(result.kpi.totalRuns).toBe(4);
    expect(result.kpi.coverage.usageRuns).toBe(0);
    expect(result.topRequirements).toHaveLength(2);
    expect(fs.existsSync(runLedgerFilePath())).toBe(false);
    appendRunLedger({ ...scanned.find((run) => run.runId === "RUN-DONE")!, nodeId: "local", nodeName: "Historical local" });
    const historicalBytes = fs.readFileSync(runLedgerFilePath());
    const recovered = queryHubInsights({ days: 0, now }, { projects: [{ id: "historical", name: "Historical", root }] });
    expect(recovered.kpi.totalRuns).toBe(4);
    expect(recovered.topRequirements).toHaveLength(2);
    expect(fs.readFileSync(runLedgerFilePath())).toEqual(historicalBytes);
  });

  test("validates and persists usage provenance through state and run JSON, without inventing provenance for old usage", async () => {
    const hub = tempHub();
    const root = path.join(hub, "project");
    fs.mkdirSync(root);
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    await initProject(root, { name: "Provenance", privacyMode: "local" });
    const requirement = await createRequirement(root, { goal: "Persist usage provenance" });
    await startAgentRun(root, requirement.state.id, record("RUN-SOURCE", { status: "running", endedAt: null }));
    const detail = await finishAgentRun(root, requirement.state.id, "RUN-SOURCE", { status: "succeeded", endedAt: now, exitCode: 0, durationMs: 1000, usage: usage(), usageSource: "estimated" }, "");
    expect(detail.state.agentRuns?.[0]?.usageSource).toBe("estimated");
    const stored = JSON.parse(fs.readFileSync(path.join(root, WORKBENCH_DIR, "items", requirement.state.id, "runs", "run-RUN-SOURCE.json"), "utf8"));
    expect(stored.usageSource).toBe("estimated");
    expect(() => validateAgentRunRecord({ ...record("RUN-BAD"), usageSource: "unknown" })).toThrow();
    expect(enrichAgentRunRecord(record("RUN-LEGACY", { usage: usage() })).usageSource).toBeUndefined();
    expect(computeRunCost(usage(), resolveModelSpec("codex", "gpt-5.4"), "api", "openai", 0)).toMatchObject({ costSource: "reported", apiCostUsd: 0, equivalentCostUsd: 0 });
  });

  test("distinguishes explicit zero usage from missing usage when estimating known prices", () => {
    const hub = tempHub();
    const spec = resolveModelSpec("codex", "gpt-6.1-sol");
    const zeroUsage = usage(0);
    expect(computeRunCost(zeroUsage, spec, "api", "openai")).toMatchObject({ costSource: "estimated", apiCostUsd: 0, equivalentCostUsd: 0 });
    expect(computeRunCost(undefined, spec, "api", "openai").costSource).toBe("unknown");
    expect(enrichAgentRunRecord(record("RUN-ZERO", { model: "gpt-6.1-sol", usage: zeroUsage, usageSource: "reported" })).cost?.costSource).toBe("estimated");
    const collector = new RunTraceCollector({ runId: "RUN-ZERO", traceFilePath: path.join(hub, "zero.events.jsonl"), startedAt: now, modelSpec: spec, billingMode: "api", quotaPool: "openai" });
    expect(collector.snapshotMetrics().usage).toBeUndefined();
    expect(collector.snapshotMetrics().cost?.costSource).toBe("unknown");
    collector.append({ type: "turn.end", turnIndex: 1, usage: zeroUsage });
    expect(collector.snapshotMetrics()).toMatchObject({ usage: zeroUsage, usageSource: "reported", cost: { costSource: "estimated", equivalentCostUsd: 0 } });
    expect(collector.finalizeRun({ status: "succeeded", exitCode: 0, durationMs: 0 })).toMatchObject({ usage: zeroUsage, cost: { costSource: "estimated", equivalentCostUsd: 0 } });
  });

  test("does not invent unknown model prices or capacity, including price overrides without capacity", () => {
    const unknown = resolveModelSpec("codex", "unrecognized-model");
    expect(unknown.contextWindow).toBeUndefined();
    expect(computeRunCost(usage(), unknown, "api", "openai")).toMatchObject({ costSource: "unknown", apiCostUsd: 0, equivalentCostUsd: 0 });
    expect(computeRunCost(usage(), unknown, "api", "openai", 3.25)).toMatchObject({ costSource: "reported", apiCostUsd: 3.25, equivalentCostUsd: 3.25 });
    const unknownRun = enrichAgentRunRecord(record("RUN-UNKNOWN-MODEL", { model: "unrecognized-model", usage: usage() }));
    expect(unknownRun.contextWindow).toBeUndefined();
    expect(unknownRun.cost?.costSource).toBe("unknown");
    const override = resolveModelSpec("codex", "unrecognized-model", [], { pricingOverrides: { "unrecognized-model": { input: 1, output: 2 } } });
    expect(override.contextWindow).toBeUndefined();
    expect(computeRunCost(usage(), override, "api", "openai").costSource).toBe("estimated");
    const knownCapacity = resolveModelSpec("codex", "gpt-6.1-sol", [], { pricingOverrides: { "gpt-6.1-sol": { input: 1, output: 2 } } });
    expect(knownCapacity.contextWindow).toBe(400_000);
    const catalog = [{ id: "codex" as const, label: "Codex", subscription: "API", installed: true, executable: "codex", defaultModel: "catalog-model", detectedAt: now, models: [{ id: "catalog-model", tier: "balanced" as const, source: "detected" as const, cost: { input: 1, output: 2 } }] }];
    expect(resolveModelSpec("codex", "catalog-model", catalog).contextWindow).toBeUndefined();
    expect(resolveModelSpec("codex", "catalog-model", [{ ...catalog[0]!, models: [{ ...catalog[0]!.models[0]!, contextWindow: 8192 }] }]).contextWindow).toBe(8192);
  });

  test("keeps raw-only collector counters unknown, recognizes structured zero tools, and counts end-only tools", () => {
    const hub = tempHub();
    const makeCollector = (id: string) => new RunTraceCollector({ runId: id, traceFilePath: path.join(hub, `${id}.events.jsonl`), startedAt: now - 1000, billingMode: "subscription", quotaPool: "openai-codex", modelSpec: resolveModelSpec("codex", "gpt-5.4") });
    const raw = makeCollector("RUN-RAW");
    raw.append({ type: "raw.line", stream: "stdout", text: "plain output" });
    const unknown = raw.finalizeRun({ status: "succeeded", exitCode: 0, durationMs: 1000 });
    expect(unknown.toolCallsCount).toBeUndefined();
    expect(unknown.toolErrorCount).toBeUndefined();
    expect(unknown.compactionCount).toBeUndefined();
    expect(unknown.turnsCount).toBeUndefined();
    const structured = makeCollector("RUN-STRUCTURED");
    structured.append({ type: "turn.end", turnIndex: 1 });
    expect(structured.finalizeRun({ status: "succeeded", exitCode: 0, durationMs: 1000 })).toMatchObject({ toolCallsCount: 0, toolErrorCount: 0, turnsCount: 1 });
    expect(structured.snapshotMetrics().compactionCount).toBeUndefined();
    const endOnly = makeCollector("RUN-END-ONLY");
    for (const callId of ["one", "two"]) endOnly.append({ type: "tool.end", callId, turnIndex: 1, toolName: "read", category: "read", summary: "ok" });
    expect(endOnly.finalizeRun({ status: "succeeded", exitCode: 0, durationMs: 1000 })).toMatchObject({ toolCallsCount: 2, toolErrorCount: 0 });
  });
});
