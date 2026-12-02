import * as fs from "node:fs";
import * as path from "node:path";
import { getRequirement, listRequirements } from "../../core/engine.ts";
import { getProjectThread, getThreadRunDetail, listProjectThreads } from "../../core/threads.ts";
import { resolveSafePath, withFileLockSync } from "../../core/fs.ts";
import { WORKBENCH_DIR, type AgentRunRecord, type ProjectThread, type RequirementSummary, type ThreadSummary } from "../../core/types.ts";
import { enrichAgentRunRecord } from "../pricing.ts";
import { readHubConfig, resolveHubDir } from "../registry.ts";
import { localDayStart } from "./time.ts";
import type { InsightsQueryFilter, RunLedgerEntry } from "./types.ts";

export function runKey(entry: Pick<RunLedgerEntry, "nodeId" | "runId">): string {
  return JSON.stringify([entry.nodeId ?? "local", entry.runId]);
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
      requirements = listRequirements(project.root, { scope: "all", includeArchived: true });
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
