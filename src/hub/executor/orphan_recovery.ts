import * as fs from "node:fs";
import * as path from "node:path";
import { finishAgentRun, getRequirement, listRequirements } from "../../core/engine.ts";
import { canonicalRoot, isProcessAlive, readBoundedText, resolveSafePath } from "../../core/fs.ts";
import { getProjectThread, listProjectThreads, recordThreadAgentRun } from "../../core/threads.ts";
import { MAX_RUN_LOG_BYTES, WORKBENCH_DIR, type ProjectThread, type RequirementDetail } from "../../core/types.ts";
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

    let summaries: ReturnType<typeof listRequirements>;
    try {
      summaries = listRequirements(base, { scope: "active" });
    } catch {
      continue;
    }

    for (const summary of summaries) {
      let detail: RequirementDetail;
      try {
        detail = getRequirement(base, summary.id);
      } catch {
        continue;
      }
      const staleRuns = (detail.state.agentRuns ?? []).filter((run) => {
        if (run.status !== "running") return false;
        if (host.activeJobs.has(run.id) || globalActiveRunIds.has(run.id)) return false;
        if (typeof run.hubPid === "number") {
          return run.hubPid === process.pid || !isProcessAlive(run.hubPid);
        }
        return now - run.startedAt > ORPHAN_LEGACY_GRACE_MS;
      });

      for (const run of staleRuns) {
        const logFile = path.join(base, WORKBENCH_DIR, "items", summary.id, run.logPath);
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
            summary.id,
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
          recovered.push({ root: base, requirementId: summary.id, runId: run.id });
          host.emit({
            type: "agent.run.finished",
            root: base,
            requirementId: summary.id,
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
            requirementId: summary.id,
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
