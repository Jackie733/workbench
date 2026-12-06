import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { extractMergeConflictContext } from "../../core/git.ts";
import { isHeavyVerificationCommand } from "../../core/runner.ts";
import { type AgentAction, type AgentRunRecord, type RequirementDetail } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { inspectSandboxDrift } from "../../core/worktree.ts";
import { type ConflictHandoffContext } from "../handoff.ts";
import { resolveModelSpec, resolveQuotaPool } from "../pricing.ts";
import type { HarnessInfo, HubObservabilityConfig, ModelTarget } from "../types.ts";
import { MAX_RESUME_CONTEXT_TOKENS, MAX_RESUME_CONTEXT_TOKENS_BY_ACTION } from "./types.ts";

export function checkAutoLoopBudget(
  detail: RequirementDetail,
  now = Date.now(),
): { exceeded: boolean; reason?: string } {
  const defaultBudgetMs = detail.state.tier === "sota" ? 45 * 60_000 : 30 * 60_000;
  const rawBudget = Number(process.env.WORKBENCH_AUTO_LOOP_BUDGET_MS ?? "");
  const budgetMs = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : defaultBudgetMs;

  const rawMaxHeavy = Number(process.env.WORKBENCH_AUTO_LOOP_MAX_HEAVY_VERIFIES ?? "");
  const maxHeavyVerifies = Number.isFinite(rawMaxHeavy) && rawMaxHeavy > 0 ? Math.floor(rawMaxHeavy) : 3;

  const runs = detail.state.agentRuns ?? [];
  let anchorAt = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if (
      (r.action === "implement" || r.action === "fix") &&
      (!r.dispatchReason ||
        r.dispatchReason === "user" ||
        r.dispatchReason === "sota_escalate" ||
        r.dispatchReason === "manual_fallback" ||
        r.dispatchReason === "route_primary")
    ) {
      anchorAt = r.startedAt;
      break;
    }
  }
  if (!anchorAt) {
    anchorAt = detail.state.approval?.approvedAt ?? 0;
  }
  if (!anchorAt) return { exceeded: false };

  const elapsedMs = now - anchorAt;
  if (elapsedMs > budgetMs) {
    const elapsedMin = Math.max(1, Math.round(elapsedMs / 60_000));
    const budgetMin = Math.max(1, Math.round(budgetMs / 60_000));
    return {
      exceeded: true,
      reason: `自动闭环已持续 ${elapsedMin} 分钟（超过上限 ${budgetMin} 分钟），已自动熔断等待人工确认`,
    };
  }

  const heavyCount = detail.state.verifications.filter(
    (v) => v.startedAt >= anchorAt && isHeavyVerificationCommand(v.command),
  ).length;
  if (heavyCount >= maxHeavyVerifies) {
    return {
      exceeded: true,
      reason: `本轮自动闭环全量验证次数已达上限（${heavyCount}/${maxHeavyVerifies} 次），已自动熔断等待人工确认`,
    };
  }
  return { exceeded: false };
}

const INVALID_SESSION_TOKENS = new Set([
  "string",
  "number",
  "boolean",
  "undefined",
  "null",
  "object",
  "unknown",
  "default",
  "canresumesameharness",
]);

export function extractNativeSessionIdFromLog(rawLog: string): string | undefined {
  const sessMatches = Array.from(
    rawLog.matchAll(
      /^(?:session id|session_id)\s*:\s*["']?([0-9a-f]{8}-[0-9a-f-]{27}|[A-Za-z0-9][A-Za-z0-9._-]{7,63})["']?\s*$/gim,
    ),
  );
  for (let i = sessMatches.length - 1; i >= 0; i--) {
    const cand = sessMatches[i]![1]!;
    if (!INVALID_SESSION_TOKENS.has(cand.toLowerCase())) {
      return cand;
    }
  }
  return undefined;
}

export function isHealthyForNativeResume(
  candidate: AgentRunRecord | null | undefined,
  options?: { nextAction?: AgentAction; turbo?: boolean },
): boolean {
  if (!candidate || !candidate.nativeSessionId) return false;
  if (candidate.status === "cancelled" || candidate.rateLimited) return false;
  if (candidate.errorSummary?.includes("模型不可用")) return false;
  const maxTokens =
    options?.turbo && options.nextAction
      ? (MAX_RESUME_CONTEXT_TOKENS_BY_ACTION[options.nextAction] ?? MAX_RESUME_CONTEXT_TOKENS)
      : MAX_RESUME_CONTEXT_TOKENS;
  if (typeof candidate.peakContextTokens === "number" && candidate.peakContextTokens >= maxTokens) {
    return false;
  }
  return true;
}


export function detectBugPauseMarker(text: string): string | null {
  const pauseMatch = /```workbench-pause\s*\n([\s\S]*?)\n```/i.exec(text);
  if (!pauseMatch) return null;
  const blockBody = pauseMatch[1]!.trim();
  try {
    const parsedPause = JSON.parse(blockBody) as { reason?: unknown };
    if (typeof parsedPause.reason === "string" && parsedPause.reason.trim()) {
      return sanitizeOutput(parsedPause.reason.trim(), 1000).text.trim();
    }
  } catch {
    if (blockBody) return sanitizeOutput(blockBody, 1000).text.trim();
  }
  return null;
}

export function resolveTargetModelMetadata(
  harnesses: HarnessInfo[],
  target: ModelTarget,
  observability: HubObservabilityConfig | undefined,
) {
  const targetHarnessInfo = harnesses.find((h) => h.id === target.harness);
  const targetModelInfo =
    targetHarnessInfo?.models.find((m) => m.id === target.model) ??
    targetHarnessInfo?.models.find((m) => m.effortVariants && Object.values(m.effortVariants).includes(target.model));
  const poolInfo = resolveQuotaPool(target.harness, target.model, {
    billingOverrides: observability?.billingOverrides,
    isFreeHint: targetModelInfo?.isFree,
  });
  const modelSpec = resolveModelSpec(target.harness, target.model, harnesses, observability);
  return { targetHarnessInfo, targetModelInfo, poolInfo, modelSpec };
}

export async function buildConflictHandoffContext(
  base: string,
  id: string,
  codeRoot: string,
): Promise<ConflictHandoffContext | undefined> {
  const driftInfo = await inspectSandboxDrift(base, id, { includeSiblings: false, fetchRemote: false }).catch(() => null);
  if (!driftInfo) return undefined;
  let mainCommitsSummary = "";
  try {
    mainCommitsSummary = execFileSync(
      "git",
      ["-C", base, "log", "--oneline", "-n", "15", `${driftInfo.baseHead}..${driftInfo.mainHead}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    mainCommitsSummary = "";
  }
  let conflictExcerpt = await extractMergeConflictContext(codeRoot, 2600);
  if (!conflictExcerpt && driftInfo.conflictFiles.length > 0) {
    try {
      conflictExcerpt = execFileSync(
        "git",
        [
          "-C",
          base,
          "diff",
          driftInfo.baseHead,
          driftInfo.mainHead,
          "--",
          ...driftInfo.conflictFiles.slice(0, 6),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      )
        .trim()
        .slice(0, 2600);
    } catch {
      conflictExcerpt = "";
    }
  }
  return {
    branch: driftInfo.branch,
    baseHead: driftInfo.baseHead,
    mainHead: driftInfo.mainHead,
    targetRef: driftInfo.targetRef,
    behindCount: driftInfo.behindCount,
    conflictFiles: driftInfo.conflictFiles,
    ...(mainCommitsSummary ? { mainCommitsSummary } : {}),
    ...(conflictExcerpt ? { conflictExcerpt } : {}),
  };
}

const MAX_RETAINED_FINISHED_RUN_LOGS = 16;

/**
 * Evicts finished run logs beyond a small LRU cap so long-running Hub daemons
 * never leak hundreds of megabytes of historical logs while keeping recent handoff tails intact.
 */
export function pruneFinishedRunLogs(
  runLogs: Map<string, string>,
  activeJobs: ReadonlyMap<string, unknown>,
): void {
  let finishedCount = 0;
  for (const runId of runLogs.keys()) {
    if (!activeJobs.has(runId)) finishedCount += 1;
  }
  if (finishedCount <= MAX_RETAINED_FINISHED_RUN_LOGS) return;
  let toDrop = finishedCount - MAX_RETAINED_FINISHED_RUN_LOGS;
  for (const runId of runLogs.keys()) {
    if (toDrop <= 0) break;
    if (activeJobs.has(runId)) continue;
    runLogs.delete(runId);
    toDrop -= 1;
  }
}

export interface BufferedDiskAppender {
  append(text: string): void;
  flushSync(): void;
}

/**
 * Batches live `.log` appends (flushing every 40ms or 16 KB) instead of doing
 * blocking `existsSync` + `appendFileSync` on every stdout chunk.
 */
export function createBufferedDiskAppender(filePath: string, flushIntervalMs = 40, flushBytes = 16 * 1024): BufferedDiskAppender {
  const dir = path.dirname(filePath);
  const dirExists = fs.existsSync(dir);
  let chunks: string[] = [];
  let pendingBytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing = false;
  let closed = false;

  const drainAsync = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (writing || chunks.length === 0 || !dirExists) return;
    const payload = chunks.join("");
    chunks = [];
    pendingBytes = 0;
    writing = true;
    fs.appendFile(filePath, payload, "utf8", () => {
      writing = false;
      if (!closed && chunks.length > 0) {
        drainAsync();
      }
    });
  };

  return {
    append(text: string) {
      if (!text || !dirExists) return;
      chunks.push(text);
      pendingBytes += text.length;
      if (pendingBytes >= flushBytes) {
        drainAsync();
      } else if (!timer) {
        timer = setTimeout(drainAsync, flushIntervalMs);
        timer.unref?.();
      }
    },
    flushSync() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!dirExists || chunks.length === 0) return;
      const payload = chunks.join("");
      chunks = [];
      pendingBytes = 0;
      try {
        if (fs.existsSync(dir)) {
          fs.appendFileSync(filePath, payload, "utf8");
        }
      } catch {
        // Real-time disk flush is best-effort.
      }
    },
  };
}

