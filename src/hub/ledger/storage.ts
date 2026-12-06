import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectThread, getThreadRunDetail, listProjectThreads } from "../../core/threads.ts";
import { canonicalRoot, resolveSafePath, resolveSafeSubpath, withFileLockSync } from "../../core/fs.ts";
import { listRequirementIds, readRequirementStateOnly } from "../../core/store.ts";
import { WORKBENCH_DIR, type AgentRunRecord, type ProjectThread, type ThreadSummary } from "../../core/types.ts";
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

// Incremental read cache for runs-ledger.jsonl so repeated Insights queries skip full 16+ MiB re-reads.
interface LedgerReadCache {
  filePath: string;
  dev: number;
  ino: number;
  parsedBytes: number;
  byRunId: Map<string, RunLedgerEntry>;
}

let ledgerReadCache: LedgerReadCache | undefined;

function ledgerSignature(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function ingestLedgerLines(text: string, byRunId: Map<string, RunLedgerEntry>): void {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as RunLedgerEntry;
      if (!obj || typeof obj !== "object" || typeof obj.runId !== "string" || typeof obj.startedAt !== "number") {
        continue;
      }
      byRunId.set(runKey(obj), obj);
    } catch {
      // Skip malformed line safely.
    }
  }
}

function readRunLedgerMap(filePath: string): Map<string, RunLedgerEntry> {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    ledgerReadCache = undefined;
    return new Map();
  }
  if (!st.isFile()) {
    ledgerReadCache = undefined;
    return new Map();
  }
  if (
    !ledgerReadCache ||
    ledgerReadCache.filePath !== filePath ||
    ledgerReadCache.dev !== st.dev ||
    ledgerReadCache.ino !== st.ino ||
    st.size < ledgerReadCache.parsedBytes
  ) {
    ledgerReadCache = {
      filePath,
      dev: st.dev,
      ino: st.ino,
      parsedBytes: 0,
      byRunId: new Map(),
    };
  }
  if (st.size > ledgerReadCache.parsedBytes) {
    try {
      const fd = fs.openSync(filePath, "r");
      try {
        const fstat = fs.fstatSync(fd);
        if (fstat.size < ledgerReadCache.parsedBytes) {
          ledgerReadCache.parsedBytes = 0;
          ledgerReadCache.byRunId.clear();
        }
        const delta = fstat.size - ledgerReadCache.parsedBytes;
        if (delta > 0) {
          const buf = Buffer.alloc(delta);
          let offset = 0;
          while (offset < delta) {
            const n = fs.readSync(fd, buf, offset, delta - offset, ledgerReadCache.parsedBytes + offset);
            if (n === 0) break;
            offset += n;
          }
          const slice = buf.subarray(0, offset);
          const lastNl = slice.lastIndexOf(0x0a);
          const completeLen = lastNl >= 0 ? lastNl + 1 : 0;
          if (completeLen > 0) {
            ingestLedgerLines(slice.subarray(0, completeLen).toString("utf8"), ledgerReadCache.byRunId);
            ledgerReadCache.parsedBytes += completeLen;
          }
          if (completeLen < offset) {
            const tail = slice.subarray(completeLen).toString("utf8").trim();
            if (tail) {
              try {
                const obj = JSON.parse(tail) as RunLedgerEntry;
                if (obj && typeof obj === "object" && typeof obj.runId === "string" && typeof obj.startedAt === "number") {
                  ledgerReadCache.byRunId.set(runKey(obj), obj);
                  ledgerReadCache.parsedBytes += offset - completeLen;
                }
              } catch {
                // Leave parsedBytes before incomplete trailing line.
              }
            }
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      ledgerReadCache = undefined;
      return new Map();
    }
  }
  return ledgerReadCache.byRunId;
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
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const stored = JSON.parse(trimmed) as RunLedgerEntry;
            if (stored && typeof stored.runId === "string") payloads.set(runKey(stored), trimmed);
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
      const finalStat = fs.fstatSync(fd);
      appendIndex.payloads.set(key, payload);
      appendIndex.signature = ledgerSignature(finalStat);
      if (
        ledgerReadCache &&
        ledgerReadCache.filePath === filePath &&
        ledgerReadCache.dev === finalStat.dev &&
        ledgerReadCache.ino === finalStat.ino
      ) {
        ledgerReadCache.byRunId.set(key, entry);
        ledgerReadCache.parsedBytes = finalStat.size;
      }
    } finally {
      fs.closeSync(fd);
    }
  });
}

export function readRunLedger(filter: InsightsQueryFilter = {}): RunLedgerEntry[] {
  const filePath = runLedgerFilePath();
  const byRunId = readRunLedgerMap(filePath);
  if (byRunId.size === 0) return [];
  const now = filter.now ?? Date.now();
  const days = typeof filter.days === "number" && Number.isFinite(filter.days) && filter.days > 0 ? Math.floor(filter.days) : 0;
  const minTs = days > 0 ? localDayStart(now, days - 1) : null;

  const out: RunLedgerEntry[] = [];
  for (const e of byRunId.values()) {
    if (e.status === "running" || e.startedAt > now || (minTs !== null && e.startedAt < minTs)) continue;
    if (filter.projectId && e.projectId !== filter.projectId) continue;
    if (filter.quotaPool && e.quotaPool !== filter.quotaPool) continue;
    if (filter.harness && e.harness !== filter.harness) continue;
    if (filter.action && e.action !== filter.action) continue;
    if (filter.billingMode && e.billingMode !== filter.billingMode) continue;
    if (filter.status && e.status !== filter.status) continue;
    out.push(e);
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

interface CachedBackfillRecord {
  sig: string;
  entries: RunLedgerEntry[];
}

const BACKFILL_FILE_CACHE_MAX = 2000;
const backfillReqCache = new Map<string, CachedBackfillRecord>();
const backfillThreadCache = new Map<string, CachedBackfillRecord>();

function touchBackfillCache(map: Map<string, CachedBackfillRecord>, key: string, val: CachedBackfillRecord): void {
  map.delete(key);
  map.set(key, val);
  if (map.size > BACKFILL_FILE_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function safeFileSig(filePath: string): string {
  try {
    const st = fs.lstatSync(filePath);
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/** Recover ended runs from authoritative project state without mutating it. Callback failures propagate. */
export function scanProjectRunLedgerEntries(
  projects: Array<{ id?: string; name?: string; root: string }>,
  onEntry: (entry: RunLedgerEntry) => void,
  options: { skipRunKeys?: ReadonlySet<string> } = {},
): void {
  const observability = readHubConfig().observability;
  const obsSig = observability ? JSON.stringify(observability) : "";
  const skipRunKeys = options.skipRunKeys;

  const buildEntry = (
    project: { id?: string; name?: string; root: string },
    run: AgentRunRecord,
    requirementId: string,
    requirementTitle: string,
    rawLog?: string,
    threadId?: string,
  ): RunLedgerEntry => {
    const enriched = enrichAgentRunRecord(run, rawLog, { observability });
    return {
      schemaVersion: 1,
      runId: enriched.id,
      ...(project.id ? { projectId: project.id } : {}),
      ...(project.name ? { projectName: project.name } : {}),
      projectRoot: project.root,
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
    };
  };

  for (const project of projects) {
    let base: string;
    try {
      base = canonicalRoot(project.root);
    } catch {
      continue;
    }
    let reqIds: string[] = [];
    let itemsDir: string | null = null;
    try {
      reqIds = listRequirementIds(base);
      itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
    } catch {
      // A missing or uninitialized project does not prevent recovery from the others.
    }
    const requirementTitles = new Map<string, string>();
    const projectMetaSig = `${project.id ?? ""}\0${project.name ?? ""}\0${project.root}\0${obsSig}`;

    for (const reqId of reqIds) {
      if (!itemsDir) break;
      let state;
      let statePath: string;
      try {
        statePath = resolveSafeSubpath(itemsDir, base, reqId, "state.json");
        state = readRequirementStateOnly(base, reqId, {
          verifiedBase: base,
          verifiedItemsDir: itemsDir,
          skipProjectCheck: true,
        });
      } catch {
        continue;
      }
      requirementTitles.set(reqId, state.title);
      const runs = state.agentRuns ?? [];
      if (runs.length === 0) continue;

      // Fast path: if every non-running run is already present in runs-ledger.jsonl, skip all log & cache work.
      if (skipRunKeys) {
        let anyMissing = false;
        for (const run of runs) {
          if (run.status === "running") continue;
          if (!skipRunKeys.has(runKey({ runId: run.id }))) {
            anyMissing = true;
            break;
          }
        }
        if (!anyMissing) continue;
      }

      const fileSig = `${safeFileSig(statePath)}|${projectMetaSig}`;
      const cached = backfillReqCache.get(statePath);
      if (cached && cached.sig === fileSig) {
        for (const entry of cached.entries) {
          if (!skipRunKeys || !skipRunKeys.has(runKey(entry))) {
            onEntry(entry);
          }
        }
        continue;
      }

      const entriesForReq: RunLedgerEntry[] = [];
      let allLogsMissingOrComplete = true;
      for (const run of runs) {
        if (run.status === "running") continue;
        if (skipRunKeys?.has(runKey({ runId: run.id }))) {
          allLogsMissingOrComplete = false;
          continue;
        }
        let rawLog: string | undefined;
        if (!run.usage) {
          try {
            const logPath = resolveSafeSubpath(itemsDir, base, reqId, `runs/run-${path.basename(run.id)}.log`);
            if (fs.existsSync(logPath)) rawLog = fs.readFileSync(logPath, "utf8");
          } catch {
            // Keep the run even when its telemetry has been pruned.
          }
        }
        const entry = buildEntry(project, run, reqId, state.title, rawLog);
        entriesForReq.push(entry);
        onEntry(entry);
      }
      if (allLogsMissingOrComplete) {
        touchBackfillCache(backfillReqCache, statePath, { sig: fileSig, entries: entriesForReq });
      }
    }

    let threads: ThreadSummary[] = [];
    try {
      threads = listProjectThreads(base, { includeArchived: true });
    } catch {
      // Legacy projects may not have thread storage.
    }
    for (const summary of threads) {
      let threadPath: string;
      try {
        threadPath = resolveSafePath(base, `${WORKBENCH_DIR}/threads/${summary.id}/thread.json`);
      } catch {
        continue;
      }
      const fileSig = `${safeFileSig(threadPath)}|${projectMetaSig}`;
      const cached = backfillThreadCache.get(threadPath);
      if (cached && cached.sig === fileSig) {
        for (const entry of cached.entries) {
          if (!skipRunKeys || !skipRunKeys.has(runKey(entry))) {
            onEntry(entry);
          }
        }
        continue;
      }

      let thread: ProjectThread;
      try {
        thread = getProjectThread(base, summary.id);
      } catch {
        continue;
      }
      if (thread.agentRuns.length === 0) {
        touchBackfillCache(backfillThreadCache, threadPath, { sig: fileSig, entries: [] });
        continue;
      }

      const focusedByRunId = new Map<string, string>();
      for (const message of thread.messages) {
        if (message.runId && message.focusedReqId && !focusedByRunId.has(message.runId)) {
          focusedByRunId.set(message.runId, message.focusedReqId);
        }
      }

      const entriesForThread: RunLedgerEntry[] = [];
      let canCache = true;
      for (const run of thread.agentRuns) {
        if (run.status === "running") continue;
        if (skipRunKeys?.has(runKey({ runId: run.id }))) {
          canCache = false;
          continue;
        }
        const requirementId = focusedByRunId.get(run.id) ?? "";
        let rawLog: string | undefined;
        if (!run.usage) {
          try {
            rawLog = getThreadRunDetail(base, thread.id, run.id).log;
          } catch {
            // Keep metadata-only thread runs as well.
          }
        }
        const entry = buildEntry(
          project,
          run,
          requirementId,
          requirementTitles.get(requirementId) ?? requirementId,
          rawLog,
          thread.id,
        );
        entriesForThread.push(entry);
        onEntry(entry);
      }
      if (canCache) {
        touchBackfillCache(backfillThreadCache, threadPath, { sig: fileSig, entries: entriesForThread });
      }
    }
  }
}
