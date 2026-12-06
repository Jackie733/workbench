import * as fs from "node:fs";
import * as path from "node:path";
import { finishAgentRun } from "../../core/engine.ts";
import { deriveRequirementCompletion, matchesRequirementScope } from "../../core/completion.ts";
import { canonicalRoot, isProcessAlive, listDirSafe, readBoundedText, resolveSafePath } from "../../core/fs.ts";
import { listRequirementIds, readRequirementStateOnly } from "../../core/store.ts";
import { getProjectThread, listProjectThreads, recordThreadAgentRun } from "../../core/threads.ts";
import { MAX_RUN_LOG_BYTES, WORKBENCH_DIR, type ProjectThread, type RequirementState } from "../../core/types.ts";
import { globalActiveRunIds, ORPHAN_LEGACY_GRACE_MS, type ExecutorHost } from "./types.ts";

export async function recoverOrphanedRunsInRoots(
  host: ExecutorHost,
  roots: string[],
): Promise<Array<{ root: string; requirementId: string; runId: string }>> {
  const recovered: Array<{ root: string; requirementId: string; runId: string }> = [];
  const seenRoots = new Set<string>();
  const now = Date.now();

  for (const rawRoot of roots) {
    let base: string;
    try {
      base = canonicalRoot(rawRoot);
    } catch {
      continue;
    }
    if (seenRoots.has(base)) continue;
    seenRoots.add(base);

    let reqIds: string[];
    let itemsDir: string;
    try {
      reqIds = listRequirementIds(base);
      itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
    } catch {
      continue;
    }

    for (const reqId of reqIds) {
      let state: RequirementState;
      try {
        state = readRequirementStateOnly(base, reqId, {
          verifiedBase: base,
          verifiedItemsDir: itemsDir,
          skipProjectCheck: true,
        });
      } catch {
        continue;
      }
      const completion = deriveRequirementCompletion(state);
      if (!matchesRequirementScope({ stage: state.stage, completion, archivedAt: state.archivedAt }, "active")) {
        continue;
      }
      const staleRuns = (state.agentRuns ?? []).filter((run) => {
        if (run.status !== "running") return false;
        if (host.activeJobs.has(run.id) || globalActiveRunIds.has(run.id)) return false;
        if (typeof run.hubPid === "number") {
          return run.hubPid === process.pid || !isProcessAlive(run.hubPid);
        }
        return now - run.startedAt > ORPHAN_LEGACY_GRACE_MS;
      });

      for (const run of staleRuns) {
        const logFile = path.join(base, WORKBENCH_DIR, "items", reqId, run.logPath);
        let existingLog = "";
        try {
          if (fs.existsSync(logFile)) {
            existingLog = readBoundedText(logFile, MAX_RUN_LOG_BYTES);
          }
        } catch {
          existingLog = "";
        }
        const note = "[workbench] 宿主进程已重启或异常退出，孤儿运行已自动回收。\n";
        const rawLog = existingLog.includes(note.trim()) ? existingLog : `${existingLog}${existingLog.endsWith("\n") || !existingLog ? "" : "\n"}${note}`;
        const endedAt = Date.now();
        const errorSummary = "运行宿主已重启或异常退出（孤儿运行已自动回收）";
        try {
          await finishAgentRun(
            base,
            reqId,
            run.id,
            {
              status: "failed",
              endedAt,
              exitCode: null,
              durationMs: Math.max(0, endedAt - run.startedAt),
              errorSummary,
            },
            rawLog,
          );
          recovered.push({ root: base, requirementId: reqId, runId: run.id });
          host.emit({
            type: "agent.run.finished",
            root: base,
            requirementId: reqId,
            runId: run.id,
            action: run.action,
            harness: run.harness,
            model: run.model,
            status: "failed",
            errorSummary,
            exitCode: null,
            durationMs: Math.max(0, endedAt - run.startedAt),
            at: endedAt,
          });
          host.emit({
            type: "workbench.updated",
            root: base,
            requirementId: reqId,
            runId: run.id,
            at: endedAt,
          });
        } catch {
          // Best-effort recovery.
        }
      }
    }

    // Recover orphaned running runs in project threads as well.
    let threadSummaries: ReturnType<typeof listProjectThreads> = [];
    try {
      threadSummaries = listProjectThreads(base, { includeArchived: true });
    } catch {
      threadSummaries = [];
    }
    for (const ts of threadSummaries) {
      // Skip parsing full thread.json when its runs/ directory has no run records.
      try {
        const runsDir = resolveSafePath(base, `${WORKBENCH_DIR}/threads/${ts.id}/runs`);
        const runEntries = listDirSafe(runsDir);
        if (!runEntries.some((e) => e.isFile() && e.name.startsWith("run-") && e.name.endsWith(".json"))) {
          continue;
        }
      } catch {
        continue;
      }
      let thr: ProjectThread;
      try {
        thr = getProjectThread(base, ts.id);
      } catch {
        continue;
      }
      const staleThreadRuns = thr.agentRuns.filter((run) => {
        if (run.status !== "running") return false;
        if (host.activeJobs.has(run.id) || globalActiveRunIds.has(run.id)) return false;
        if (typeof run.hubPid === "number") {
          return run.hubPid === process.pid || !isProcessAlive(run.hubPid);
        }
        return now - run.startedAt > ORPHAN_LEGACY_GRACE_MS;
      });
      for (const run of staleThreadRuns) {
        let existingLog = "";
        try {
          const logFile = resolveSafePath(base, `${WORKBENCH_DIR}/${run.logPath}`);
          if (fs.existsSync(logFile)) {
            existingLog = readBoundedText(logFile, MAX_RUN_LOG_BYTES);
          }
        } catch {
          existingLog = "";
        }
        const note = "[workbench] 宿主进程已重启或异常退出，孤儿运行已自动回收。\n";
        const rawLog = existingLog.includes(note.trim()) ? existingLog : `${existingLog}${existingLog.endsWith("\n") || !existingLog ? "" : "\n"}${note}`;
        const endedAt = Date.now();
        const errorSummary = "运行宿主已重启或异常退出（孤儿运行已自动回收）";
        try {
          await recordThreadAgentRun(
            base,
            ts.id,
            {
              ...run,
              status: "failed",
              endedAt,
              exitCode: null,
              durationMs: Math.max(0, endedAt - run.startedAt),
              errorSummary,
            },
            rawLog,
          );
          recovered.push({ root: base, requirementId: "", runId: run.id });
          host.emit({
            type: "agent.run.finished",
            root: base,
            requirementId: "",
            threadId: ts.id,
            runId: run.id,
            action: run.action,
            harness: run.harness,
            model: run.model,
            status: "failed",
            errorSummary,
            exitCode: null,
            durationMs: Math.max(0, endedAt - run.startedAt),
            at: endedAt,
          });
          host.emit({
            type: "workbench.updated",
            reason: "thread.updated",
            root: base,
            requirementId: "",
            threadId: ts.id,
            runId: run.id,
            at: endedAt,
          });
        } catch {
          // Best-effort recovery.
        }
      }
    }
  }

  return recovered;
}
