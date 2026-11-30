import * as fs from "node:fs";
import * as path from "node:path";
import { getRequirement, listRequirements } from "../core/engine.ts";
import { getProjectThread, getThreadRunDetail, listProjectThreads } from "../core/threads.ts";
import { canonicalRoot, resolveSafePath, withFileLockSync } from "../core/fs.ts";
import {
  WORKBENCH_DIR,
  type AgentAction,
  type AgentRunRecord,
  type RunBillingMode,
  type ProjectThread,
  type RequirementSummary,
  type ThreadSummary,
  type RunCostSource,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTokenUsage,
} from "../core/types.ts";
import { enrichAgentRunRecord, formatQuotaPoolLabel } from "./pricing.ts";
import { readHubConfig, resolveHubDir } from "./registry.ts";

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

function emptyCoverage(): MetricsCoverage {
  return { usageRuns: 0, estimatedUsageRuns: 0, unknownUsageSourceRuns: 0, costRuns: 0, estimatedCostRuns: 0, toolRuns: 0, cacheRuns: 0, toolErrorRuns: 0, compactionRuns: 0 };
}

function hasKnownCost(entry: RunLedgerEntry): boolean {
  return entry.costSource === "reported" || entry.costSource === "estimated" || entry.costSource === "free";
}

function addCoverage(coverage: MetricsCoverage, entry: RunLedgerEntry): void {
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

function runKey(entry: Pick<RunLedgerEntry, "nodeId" | "runId">): string {
  return JSON.stringify([entry.nodeId ?? "local", entry.runId]);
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

export function runLedgerFilePath(): string {
  return path.join(resolveHubDir(), "telemetry", "runs-ledger.jsonl");
}

function runLedgerLockPath(): string {
  return path.join(path.dirname(runLedgerFilePath()), ".ledger.lock");
}

// Keep an index only while the file identity is unchanged, including writes by other processes.
let appendIndex: { filePath: string; signature: string; payloads: Map<string, string> } | undefined;

function ledgerSignature(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function appendRunLedger(entry: RunLedgerEntry): void {
  const filePath = runLedgerFilePath();
  const payload = JSON.stringify(entry);
  withFileLockSync(runLedgerLockPath(), () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(filePath, "a+", 0o600);
    try {
      const signature = ledgerSignature(fs.fstatSync(fd));
      if (!appendIndex || appendIndex.filePath !== filePath || appendIndex.signature !== signature) {
        const payloads = new Map<string, string>();
        for (const line of fs.readFileSync(fd, "utf8").split(/\r?\n/)) {
          try {
            const stored = JSON.parse(line) as RunLedgerEntry;
            if (stored && typeof stored.runId === "string") payloads.set(runKey(stored), JSON.stringify(stored));
          } catch {
            // A malformed historical line must not discard the remaining history.
          }
        }
        appendIndex = { filePath, signature, payloads };
      }
      const key = runKey(entry);
      if (appendIndex.payloads.get(key) !== payload) {
        const size = fs.fstatSync(fd).size;
        const lastByte = Buffer.allocUnsafe(1);
        const needsNewline = size > 0 && fs.readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 10;
        fs.writeFileSync(fd, `${needsNewline ? "\n" : ""}${payload}\n`, "utf8");
      }
      fs.fsyncSync(fd);
      const directoryFd = fs.openSync(path.dirname(filePath), "r");
      try {
        fs.fsyncSync(directoryFd);
      } finally {
        fs.closeSync(directoryFd);
      }
      appendIndex.payloads.set(key, payload);
      appendIndex.signature = ledgerSignature(fs.fstatSync(fd));
    } finally {
      fs.closeSync(fd);
    }
  });
}

export function readRunLedger(filter: InsightsQueryFilter = {}): RunLedgerEntry[] {
  const filePath = runLedgerFilePath();
  if (!fs.existsSync(filePath)) return [];
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const now = filter.now ?? Date.now();
  const days = typeof filter.days === "number" && Number.isFinite(filter.days) && filter.days > 0 ? Math.floor(filter.days) : 0;
  const minTs = days > 0 ? localDayStart(now, days - 1) : null;

  const byRunId = new Map<string, RunLedgerEntry>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as RunLedgerEntry;
      if (!obj || typeof obj !== "object" || typeof obj.runId !== "string" || typeof obj.startedAt !== "number") {
        continue;
      }
      const key = runKey(obj);
      byRunId.set(key, obj);
    } catch {
      // Skip malformed line safely.
    }
  }

  return Array.from(byRunId.values())
    .filter((e) => {
      if (e.status === "running" || e.startedAt > now || (minTs !== null && e.startedAt < minTs)) return false;
      if (filter.projectId && e.projectId !== filter.projectId) return false;
      if (filter.nodeId && e.nodeId !== filter.nodeId) return false;
      if (filter.quotaPool && e.quotaPool !== filter.quotaPool) return false;
      if (filter.harness && e.harness !== filter.harness) return false;
      if (filter.action && e.action !== filter.action) return false;
      if (filter.billingMode && e.billingMode !== filter.billingMode) return false;
      if (filter.status && e.status !== filter.status) return false;
      return true;
    })
    .sort((a, b) => a.startedAt - b.startedAt);
}

function localDayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localDayStart(now: number, daysAgo = 0): number {
  const day = new Date(now);
  day.setDate(day.getDate() - daysAgo);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(sortedAsc.length * p) - 1));
  return sortedAsc[idx]!;
}

/** Recover ended runs from authoritative project state without mutating it. Callback failures propagate. */
export function scanProjectRunLedgerEntries(
  projects: Array<{ id?: string; name?: string; root: string }>,
  nodeId: string,
  onEntry: (entry: RunLedgerEntry) => void,
): void {
  const observability = readHubConfig().observability;
  for (const project of projects) {
    const emitRun = (run: AgentRunRecord, requirementId: string, requirementTitle: string, rawLog?: string, threadId?: string) => {
      if (run.status === "running") return;
      const enriched = enrichAgentRunRecord(run, rawLog, { observability });
      onEntry({
        schemaVersion: 1,
        runId: enriched.id,
        ...(project.id ? { projectId: project.id } : {}),
        ...(project.name ? { projectName: project.name } : {}),
        projectRoot: project.root,
        nodeId,
        requirementId,
        requirementTitle,
        ...(threadId || enriched.threadId ? { threadId: threadId || enriched.threadId } : {}),
        action: enriched.action,
        harness: enriched.harness,
        model: enriched.model,
        ...(enriched.effectiveModel ? { effectiveModel: enriched.effectiveModel } : {}),
        ...(enriched.modelFallback ? { modelFallback: true } : {}),
        ...(enriched.reasoningEffort ? { reasoningEffort: enriched.reasoningEffort } : {}),
        quotaPool: enriched.quotaPool ?? enriched.harness,
        billingMode: enriched.billingMode ?? "subscription",
        status: enriched.status,
        ...(enriched.dispatchReason ? { dispatchReason: enriched.dispatchReason } : {}),
        ...(enriched.handoffMode ? { handoffMode: enriched.handoffMode } : {}),
        startedAt: enriched.startedAt,
        endedAt: enriched.endedAt ?? enriched.startedAt + enriched.durationMs,
        durationMs: enriched.durationMs,
        ...(typeof enriched.llmDurationMs === "number" ? { llmDurationMs: enriched.llmDurationMs } : {}),
        ...(typeof enriched.toolDurationMs === "number" ? { toolDurationMs: enriched.toolDurationMs } : {}),
        ...(typeof enriched.ttftMs === "number" ? { ttftMs: enriched.ttftMs } : {}),
        ...(enriched.usage ? { usage: enriched.usage } : {}),
        ...(enriched.usageSource ? { usageSource: enriched.usageSource } : {}),
        apiCostUsd: enriched.cost?.apiCostUsd ?? 0,
        equivalentCostUsd: enriched.cost?.equivalentCostUsd ?? 0,
        costSource: enriched.cost?.costSource ?? "unknown",
        ...(typeof enriched.turnsCount === "number" ? { turnsCount: enriched.turnsCount } : {}),
        ...(typeof enriched.toolCallsCount === "number" ? { toolCallsCount: enriched.toolCallsCount } : {}),
        ...(typeof enriched.toolErrorCount === "number" ? { toolErrorCount: enriched.toolErrorCount } : {}),
        ...(typeof enriched.compactionCount === "number" ? { compactionCount: enriched.compactionCount } : {}),
        ...(typeof enriched.peakContextTokens === "number" ? { peakContextTokens: enriched.peakContextTokens } : {}),
        ...(typeof enriched.contextWindow === "number" ? { contextWindow: enriched.contextWindow } : {}),
        ...(enriched.rateLimited ? { rateLimited: true } : {}),
        ...(typeof enriched.specChanged === "boolean" ? { specChanged: enriched.specChanged } : {}),
        ...(typeof enriched.codeChanged === "boolean" ? { codeChanged: enriched.codeChanged } : {}),
      });
    };
    let requirements: RequirementSummary[] = [];
    try {
      requirements = listRequirements(project.root, { scope: "all" });
    } catch {
      // A missing project does not prevent recovery from the others.
    }
    const requirementTitles = new Map(requirements.map((summary) => [summary.id, summary.title]));
    for (const summary of requirements) {
      let runs: AgentRunRecord[];
      try {
        runs = getRequirement(project.root, summary.id).state.agentRuns ?? [];
      } catch {
        continue;
      }
      for (const run of runs) {
        if (run.status === "running") continue;
        let rawLog: string | undefined;
        if (!run.usage) {
          try {
            const logPath = resolveSafePath(project.root, `${WORKBENCH_DIR}/items/${summary.id}/runs/run-${path.basename(run.id)}.log`);
            if (fs.existsSync(logPath)) rawLog = fs.readFileSync(logPath, "utf8");
          } catch {
            // Keep the run even when its telemetry has been pruned.
          }
        }
        emitRun(run, summary.id, summary.title, rawLog);
      }
    }
    let threads: ThreadSummary[] = [];
    try {
      threads = listProjectThreads(project.root, { includeArchived: true });
    } catch {
      // Legacy projects may not have thread storage.
    }
    for (const summary of threads) {
      let thread: ProjectThread;
      try {
        thread = getProjectThread(project.root, summary.id);
      } catch {
        continue;
      }
      for (const run of thread.agentRuns) {
        if (run.status === "running") continue;
        const requirementId = thread.messages.find((message) => message.runId === run.id && message.focusedReqId)?.focusedReqId ?? "";
        let rawLog: string | undefined;
        if (!run.usage) {
          try {
            rawLog = getThreadRunDetail(project.root, thread.id, run.id).log;
          } catch {
            // Keep metadata-only thread runs as well.
          }
        }
        emitRun(run, requirementId, requirementTitles.get(requirementId) ?? requirementId, rawLog, thread.id);
      }
    }
  }
}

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

export type TuningTrackBucket = "plan_first" | "fast_track" | "bug";

export interface TuningGroupStats {
  key: string;
  acceptedCount: number;
  cancelledCount: number;
  inProgressCount: number;
  totalRunsOnAccepted: number;
  avgModelCallsPerAccepted: number | null;
  /** Sum of observable totalTokens across runs with telemetry; null when no runs reported token usage. */
  observableTokensTotal: number | null;
  /** Average observable tokens per accepted requirement that had full telemetry; null when unknown. */
  avgObservableTokensPerAccepted: number | null;
  knownTokenRuns: number;
  unknownTokenRuns: number;
  /** Average elapsed ms from requirement creation to acceptance; null when no accepted items. */
  avgTimeToAcceptMs: number | null;
  /** Share of ever-accepted requirements that were later reopened; null when no ever-accepted items. */
  reopenRateAfterAccept: number | null;
  everAcceptedCount: number;
  reopenedAfterAcceptCount: number;
}

export interface TuningReport {
  generatedAt: number;
  scannedProjects: string[];
  totals: {
    requirements: number;
    accepted: number;
    cancelled: number;
    inProgress: number;
    knownTokenRuns: number;
    unknownTokenRuns: number;
  };
  byTrack: TuningGroupStats[];
  byHarness: TuningGroupStats[];
}

interface ReqTuningMeta {
  projectRoot: string;
  id: string;
  bucket: TuningTrackBucket;
  stage: "planning" | "coding" | "done" | "cancelled";
  createdAt: number;
  acceptedAt: number | null;
  everAccepted: boolean;
  reopenedAfterAccept: boolean;
  runs: Array<{ harness: string; totalTokens: number | null }>;
}

function summarizeTuningGroup(key: string, items: ReqTuningMeta[], harnessFilter?: string): TuningGroupStats {
  let acceptedCount = 0;
  let cancelledCount = 0;
  let inProgressCount = 0;
  let totalRunsOnAccepted = 0;
  let knownTokenRuns = 0;
  let unknownTokenRuns = 0;
  let observableTokensSum = 0;
  let acceptedWithAllKnownTokens = 0;
  let acceptedKnownTokensSum = 0;
  let timeToAcceptSum = 0;
  let timeToAcceptCount = 0;
  let everAcceptedCount = 0;
  let reopenedAfterAcceptCount = 0;

  for (const item of items) {
    const runs = harnessFilter ? item.runs.filter((r) => r.harness === harnessFilter) : item.runs;
    if (harnessFilter && runs.length === 0) continue;

    if (item.stage === "done" && item.acceptedAt !== null) {
      acceptedCount += 1;
      totalRunsOnAccepted += runs.length;
      if (item.acceptedAt >= item.createdAt) {
        timeToAcceptSum += item.acceptedAt - item.createdAt;
        timeToAcceptCount += 1;
      }
      let allKnown = runs.length > 0;
      let reqTokens = 0;
      for (const r of runs) {
        if (r.totalTokens !== null) {
          reqTokens += r.totalTokens;
        } else {
          allKnown = false;
        }
      }
      if (allKnown) {
        acceptedWithAllKnownTokens += 1;
        acceptedKnownTokensSum += reqTokens;
      }
    } else if (item.stage === "cancelled") {
      cancelledCount += 1;
    } else {
      inProgressCount += 1;
    }

    if (item.everAccepted) {
      everAcceptedCount += 1;
      if (item.reopenedAfterAccept) reopenedAfterAcceptCount += 1;
    }

    for (const r of runs) {
      if (r.totalTokens !== null) {
        knownTokenRuns += 1;
        observableTokensSum += r.totalTokens;
      } else {
        unknownTokenRuns += 1;
      }
    }
  }

  return {
    key,
    acceptedCount,
    cancelledCount,
    inProgressCount,
    totalRunsOnAccepted,
    avgModelCallsPerAccepted: acceptedCount > 0 ? Number((totalRunsOnAccepted / acceptedCount).toFixed(2)) : null,
    observableTokensTotal: knownTokenRuns > 0 ? observableTokensSum : null,
    avgObservableTokensPerAccepted:
      acceptedWithAllKnownTokens > 0 ? Math.round(acceptedKnownTokensSum / acceptedWithAllKnownTokens) : null,
    knownTokenRuns,
    unknownTokenRuns,
    avgTimeToAcceptMs: timeToAcceptCount > 0 ? Math.round(timeToAcceptSum / timeToAcceptCount) : null,
    reopenRateAfterAccept:
      everAcceptedCount > 0 ? Number((reopenedAfterAcceptCount / everAcceptedCount).toFixed(4)) : null,
    everAcceptedCount,
    reopenedAfterAcceptCount,
  };
}

/**
 * WB-24 / FLOW §5 Tuning Verification:
 * Joins `runs-ledger.jsonl` with per-project requirement states to compare accepted requirements by track
 * (`plan_first` / `fast_track` / `bug`) and by harness, reporting missing token telemetry explicitly as unknown (`null`).
 */
export function computeTuningReport(options: { roots?: string[]; hubDir?: string } = {}): TuningReport {
  const prevHubEnv = process.env.WORKBENCH_HUB_DIR;
  if (options.hubDir) {
    process.env.WORKBENCH_HUB_DIR = options.hubDir;
  }
  let ledgerEntries: RunLedgerEntry[] = [];
  let hubCfgProjects: Array<{ root?: string }> = [];
  try {
    ledgerEntries = readRunLedger({});
    try {
      hubCfgProjects = readHubConfig().projects ?? [];
    } catch {
      hubCfgProjects = [];
    }
  } finally {
    if (options.hubDir) {
      if (prevHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
      else process.env.WORKBENCH_HUB_DIR = prevHubEnv;
    }
  }
  const ledgerByReqKey = new Map<string, Map<string, { harness: string; totalTokens: number | null }>>();
  for (const entry of ledgerEntries) {
    if (entry.status === "running") continue;
    const normRoot =
      entry.projectRoot && fs.existsSync(entry.projectRoot)
        ? canonicalRoot(entry.projectRoot)
        : path.resolve(entry.projectRoot);
    const reqKey = `${normRoot}::${entry.requirementId}`;
    let runMap = ledgerByReqKey.get(reqKey);
    if (!runMap) {
      runMap = new Map();
      ledgerByReqKey.set(reqKey, runMap);
    }
    const tokens =
      entry.usage && typeof entry.usage.totalTokens === "number" && Number.isFinite(entry.usage.totalTokens) && entry.usage.totalTokens > 0
        ? entry.usage.totalTokens
        : null;
    runMap.set(entry.runId, { harness: entry.harness, totalTokens: tokens });
  }

  const candidateRoots = new Set<string>();
  if (options.roots && options.roots.length > 0) {
    for (const r of options.roots) candidateRoots.add(canonicalRoot(r));
  } else {
    for (const proj of hubCfgProjects) {
      if (proj.root && fs.existsSync(path.join(proj.root, WORKBENCH_DIR))) {
        candidateRoots.add(canonicalRoot(proj.root));
      }
    }
    for (const entry of ledgerEntries) {
      if (entry.projectRoot && fs.existsSync(path.join(entry.projectRoot, WORKBENCH_DIR))) {
        candidateRoots.add(canonicalRoot(entry.projectRoot));
      }
    }
  }

  const items: ReqTuningMeta[] = [];
  const harnessSet = new Set<string>();
  const scannedProjects = Array.from(candidateRoots).sort();

  for (const root of scannedProjects) {
    let summaries: ReturnType<typeof listRequirements> = [];
    try {
      summaries = listRequirements(root, { scope: "all" });
    } catch {
      continue;
    }
    for (const sum of summaries) {
      try {
        const detail = getRequirement(root, sum.id);
        const { state } = detail;
        const bucket: TuningTrackBucket =
          state.kind === "bug" ? "bug" : state.track === "fast_track" ? "fast_track" : "plan_first";

        const reqKey = `${root}::${state.id}`;
        const runMap = new Map<string, { harness: string; totalTokens: number | null }>(
          ledgerByReqKey.get(reqKey) ?? [],
        );
        for (const r of state.agentRuns ?? []) {
          if (r.status === "running") continue;
          if (!runMap.has(r.id)) {
            const tokens =
              r.usage && typeof r.usage.totalTokens === "number" && Number.isFinite(r.usage.totalTokens) && r.usage.totalTokens > 0
                ? r.usage.totalTokens
                : null;
            runMap.set(r.id, { harness: r.harness, totalTokens: tokens });
          }
        }
        const runs = Array.from(runMap.values());
        for (const r of runs) harnessSet.add(r.harness);

        let sawAccepted = Boolean(state.acceptance);
        let reopenedAfterAccept = false;
        let seenAcceptInTimeline = false;
        for (const ev of state.timeline) {
          if (ev.kind === "accepted") {
            sawAccepted = true;
            seenAcceptInTimeline = true;
          } else if (ev.kind === "reopened" && seenAcceptInTimeline) {
            reopenedAfterAccept = true;
          }
        }

        items.push({
          projectRoot: root,
          id: state.id,
          bucket,
          stage: state.stage,
          createdAt: state.createdAt,
          acceptedAt: state.acceptance?.acceptedAt ?? null,
          everAccepted: sawAccepted,
          reopenedAfterAccept,
          runs,
        });
      } catch {
        // Skip corrupt items cleanly.
      }
    }
  }

  const tracks: TuningTrackBucket[] = ["plan_first", "fast_track", "bug"];
  const byTrack = tracks.map((track) =>
    summarizeTuningGroup(
      track,
      items.filter((i) => i.bucket === track),
    ),
  );
  const byHarness = Array.from(harnessSet)
    .sort()
    .map((h) => summarizeTuningGroup(h, items, h));

  let knownTokenRuns = 0;
  let unknownTokenRuns = 0;
  for (const item of items) {
    for (const r of item.runs) {
      if (r.totalTokens !== null) knownTokenRuns += 1;
      else unknownTokenRuns += 1;
    }
  }

  return {
    generatedAt: Date.now(),
    scannedProjects,
    totals: {
      requirements: items.length,
      accepted: items.filter((i) => i.stage === "done" && i.acceptedAt !== null).length,
      cancelled: items.filter((i) => i.stage === "cancelled").length,
      inProgress: items.filter((i) => i.stage !== "cancelled" && !(i.stage === "done" && i.acceptedAt !== null)).length,
      knownTokenRuns,
      unknownTokenRuns,
    },
    byTrack,
    byHarness,
  };
}
