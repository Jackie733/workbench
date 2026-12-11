import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock, type CodeRootLockLease } from "../core/code_lock.ts";
import {
  appendTaskMessage,
  buildFallbackDeliveryText,
  clearTaskProviderSessions,
  commitTaskWipCheckpoint,
  composePrBody,
  dequeueTurn,
  enqueueTurn,
  ensureTaskWorktreeMounted,
  getTaskDiff,
  inspectTaskWorktree,
  listRecentCommitSubjects,
  makeRunId,
  markTaskProviderSessionUnhealthy,
  readProjectMeta,
  readTaskPlanMarkdown,
  readTaskState,
  recordTaskReview,
  recycleIdleCleanWorktrees,
  runTaskChecks,
  taskDir,
  taskHandoffPath,
  taskRunsDir,
  updateTaskMeta,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import {
  atomicWriteFile,
  atomicWriteJson,
  canonicalRoot,
  isProcessAlive,
  readBoundedText,
  readJsonlTraceIncremental,
} from "../core/fs.ts";
import { resolveEffectiveOutputLanguage } from "../core/language.ts";
import {
  DEFAULT_PROJECT_AUTOMATION,
  MAX_RUN_LOG_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type AttachmentMeta,
  type DeliverySuggestResponse,
  type DriverCapabilities,
  type ElicitationResponsePayload,
  type HarnessId,
  type ModelTarget,
  type OutputLanguage,
  type PendingElicitationItem,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTokenUsage,
  type RunTraceEvent,
  type SlashCommandKind,
  type SteerMode,
  type TaskFileMention,
  type TaskInteractionMode,
  type TaskPasteBlock,
  type TaskPasteBlockHint,
  type TaskState,
} from "../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../core/validate.ts";
import { createRunApprovalPolicy } from "./approval_policy.ts";
import { buildAgentGitGuardEnv, wrapSpawnWithOsSandbox } from "./sandbox_guard.ts";
import { HarnessCatalog } from "./harness_catalog.ts";
import { shouldFallbackToHeadless } from "./drivers/headless_driver.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "./drivers/registry.ts";
import type { RunDriverSession, RunPermissionPolicy } from "./drivers/types.ts";
import { ElicitationBroker } from "./elicitation_broker.ts";
import {
  buildDeterministicCompaction,
  buildLivingHandoffMarkdown,
  computePlanHash,
  detectExternalCodeChanges,
  type WorkspaceSignalSummary,
} from "./context_brief.ts";
import { buildHarnessCommand, isSessionExpiredError } from "./harness_cmd.ts";
import { computeRunCost, resolveModelSpec, resolveQuotaPool } from "./pricing.ts";
import {
  buildDeliverySummaryPrompt,
  buildHealPrompt,
  buildReviewPrompt,
  buildTurnPrompt,
  parseDeliverySuggestionFromReply,
  parseReviewReportFromReply,
  summarizeTraceSteps,
} from "./prompt.ts";
import { isHarnessDisabled } from "./model_visibility.ts";
import { readHubConfig } from "./registry.ts";
import {
  detectRateLimitOrQuotaError,
  providerSessionBucketKeys,
  resolveConversationTarget,
  resolveTargetVariant,
} from "./routing.ts";
import { recordModelRunOutcome } from "./telemetry.ts";
import { RunTraceCollector } from "./trace_collector.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "./types.ts";

export interface LiveRunHandle {
  runId: string;
  taskId: string;
  root: string;
  codeRoot: string;
  action: AgentAction;
  harness: HarnessId;
  model: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  reasoningEffort?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  durationMs: number;
  capabilities?: DriverCapabilities;
  child?: ChildProcess;
  session?: RunDriverSession;
  lockLease?: CodeRootLockLease;
  rawLog: string;
  traceEvents: RunTraceEvent[];
  cancelled: boolean;
  waitingElicitationCount: number;
}

export type PipelinePhaseName = "wip" | "checks" | "heal_prepare";

export interface PipelinePhaseState {
  sourceRunId: string;
  phase: PipelinePhaseName;
  startedAt: number;
  checkName?: string;
}

export interface DispatchTurnInput {
  text: string;
  mode?: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  pasteBlocks?: TaskPasteBlock[];
  pasteBlockHints?: TaskPasteBlockHint[];
  runnerOverride?: ModelTarget;
  skillName?: string;
  dispatch?: "send" | "steer" | "queue";
}

export interface DispatchTurnResult {
  kind: "dispatched" | "steered" | "queued" | "checks" | "compacted";
  runId?: string;
  queuedId?: string;
  steerMode?: SteerMode;
  checksAllPassed?: boolean;
}

export interface HubExecutorOptions {
  getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    modelVisibility?: HubModelVisibilityConfig;
    observability?: unknown;
  };
  initialHarnesses?: HarnessInfo[];
  /** Injectable CLI probe; defaults to the real discovery scan (used by tests and forced refreshes). */
  harnessProbe?: () => Promise<HarnessInfo[]>;
  driverRegistry?: RunDriverRegistry;
  onBroadcast?: (event: Record<string, unknown>) => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const IDLE_WORKTREE_SWEEP_MS = 15 * 60_000;
const DELIVERY_SUMMARY_TIMEOUT_MS = 60_000;
const DELIVERY_SUMMARY_CACHE_MAX = 64;

interface SummaryCompletion {
  succeeded: boolean;
  replyText: string;
  timedOut?: boolean;
  reason?: string;
}

interface DeliverySuggestionCacheEntry {
  fingerprint: string;
  targetKey: string;
  // Only the model-generated subject/body are cached. The PR body is always
  // recomposed from the current verification signal so a cache hit can never
  // return stale check/review conclusions for the same code fingerprint.
  subject: string;
  body: string;
  source: DeliverySuggestResponse["source"];
  model?: string;
  resolvedTarget?: ModelTarget;
  createdAt: number;
}

function parseSlashCommand(rawText: string): {
  command: SlashCommandKind | null;
  rest: string;
} {
  const trimmed = rawText.trim();
  const m = /^\/(plan|review|check|compact)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!m) return { command: null, rest: trimmed };
  return {
    command: m[1]!.toLowerCase() as SlashCommandKind,
    rest: (m[2] ?? "").trim(),
  };
}

/** Protect shared and per-worktree Git metadata. Hub owns checkpoint commits. */
function resolveGitCommonDirs(codeRoot: string): string[] {
  try {
    const out = execFileSync("git", ["-C", codeRoot, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8");
    return Array.from(new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  } catch {
    return [];
  }
}

function killProcessGroup(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  const pid = child.pid;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }, 1500).unref();
}

export class HubExecutor {
  private readonly runs = new Map<string, LiveRunHandle>();
  private readonly activeRunByTask = new Map<string, string>();
  // External run requests reserve the task through async startup until the
  // registered active run (or its completion pipeline) owns the busy state.
  private readonly pendingRunStarts = new Set<string>();
  private readonly pipelineBusyTasks = new Map<string, Set<string>>();

  private addPipelineBusy(taskKey: string, runId: string): void {
    let set = this.pipelineBusyTasks.get(taskKey);
    if (!set) {
      set = new Set<string>();
      this.pipelineBusyTasks.set(taskKey, set);
    }
    set.add(runId);
  }

  private removePipelineBusy(taskKey: string, runId: string): void {
    const set = this.pipelineBusyTasks.get(taskKey);
    if (!set) return;
    set.delete(runId);
    if (set.size === 0) {
      this.pipelineBusyTasks.delete(taskKey);
    }
  }
  private readonly pipelinePhases = new Map<string, PipelinePhaseState>();
  private readonly listeners = new Set<(event: Record<string, unknown>) => void>();
  private readonly driverRegistry: RunDriverRegistry;
  private readonly getHubPreferences: NonNullable<HubExecutorOptions["getHubPreferences"]>;
  private readonly harnessCatalog: HarnessCatalog;
  private readonly elicitationBroker: ElicitationBroker;
  private dispatchSeqCounter = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly summaryWaiters = new Map<string, (completion: SummaryCompletion) => void>();
  private readonly summaryRunIds = new Map<string, string>();
  private readonly deliverySuggestionCache = new Map<string, DeliverySuggestionCacheEntry>();

  constructor(options: HubExecutorOptions = {}) {
    this.driverRegistry = options.driverRegistry ?? new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
    this.getHubPreferences =
      options.getHubPreferences ??
      (() => {
        const cfg = readHubConfig();
        return {
          outputLanguage: cfg.outputLanguage,
          modelVisibility: cfg.modelVisibility,
          observability: cfg.observability,
        };
      });
    this.harnessCatalog = new HarnessCatalog({
      initialHarnesses: options.initialHarnesses,
      harnessProbe: options.harnessProbe,
      isHarnessDisabled: (id) => isHarnessDisabled(this.getHubPreferences().modelVisibility, id),
      onChange: () => this.emit({ type: "hub.updated", reason: "harnesses" }),
    });
    if (options.onBroadcast) {
      this.listeners.add(options.onBroadcast);
    }

    this.elicitationBroker = new ElicitationBroker({
      onPendingCountChanged: (runId, nextCount) => {
        const handle = this.runs.get(runId);
        if (handle) handle.waitingElicitationCount = nextCount;
      },
      onRequested: (item, waitingCount) => {
        this.emit({ type: "elicitation.pending", item, waitingElicitationCount: waitingCount });
        let taskTitle = item.taskId;
        try {
          taskTitle = readTaskState(item.root, item.taskId).title || item.taskId;
        } catch {
          // Best-effort title lookup.
        }
        this.emit({
          type: "task.attention",
          kind: "elicitation",
          root: item.root,
          taskId: item.taskId,
          taskTitle,
          title: "Workbench · 需要你确认信息",
          body: item.message,
          at: Date.now(),
        });
      },
      onResolved: (payload) => {
        this.emit({ type: "elicitation.resolved", ...payload });
      },
    });
  }

  subscribe(listener: (event: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Keep other listeners healthy.
      }
    }
  }

  private taskKey(root: string, taskId: string): string {
    return `${this.canonicalOrSelf(root)}::${taskId}`;
  }

  private canonicalOrSelf(root: string): string {
    try {
      return canonicalRoot(root);
    } catch {
      return root;
    }
  }

  private setPipelinePhase(
    root: string,
    taskId: string,
    sourceRunId: string,
    phase: PipelinePhaseName,
    checkName?: string,
  ): void {
    const base = this.canonicalOrSelf(root);
    const key = this.taskKey(base, taskId);
    const prev = this.pipelinePhases.get(key);
    const startedAt =
      prev && prev.sourceRunId === sourceRunId && prev.phase === phase ? prev.startedAt : Date.now();
    const state: PipelinePhaseState = {
      sourceRunId,
      phase,
      startedAt,
      ...(checkName ? { checkName } : {}),
    };
    this.pipelinePhases.set(key, state);
    this.emit({
      type: "pipeline.phase",
      root: base,
      taskId,
      sourceRunId,
      phase,
      startedAt,
      ...(checkName ? { checkName } : {}),
    });
  }

  private clearPipelinePhase(root: string, taskId: string, sourceRunId: string): void {
    const base = this.canonicalOrSelf(root);
    const key = this.taskKey(base, taskId);
    const prev = this.pipelinePhases.get(key);
    if (!prev || prev.sourceRunId !== sourceRunId) return;
    this.pipelinePhases.delete(key);
    this.emit({ type: "pipeline.phase", root: base, taskId, sourceRunId, phase: null });
  }

  getPipelinePhase(root: string, taskId: string): PipelinePhaseState | null {
    return this.pipelinePhases.get(this.taskKey(root, taskId)) ?? null;
  }

  startHarnessDiscovery(): void {
    this.harnessCatalog.start();
  }

  getHarnessesSnapshot(): HarnessInfo[] {
    return this.harnessCatalog.snapshot();
  }

  refreshHarnesses(): Promise<HarnessInfo[]> {
    return this.harnessCatalog.refresh();
  }

  triggerHarnessesCheck(): void {
    this.harnessCatalog.checkNow();
  }

  getInstalledHarnessIds(): Promise<Set<HarnessId>> {
    return this.harnessCatalog.installedIds();
  }

  startBackgroundSweep(getRoots: () => string[]): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const roots = getRoots();
      for (const root of roots) {
        const activeIds = this.getActiveTaskIdsForRoot(root);
        void recycleIdleCleanWorktrees(root, { activeTaskIds: activeIds }).catch(() => {});
      }
    }, IDLE_WORKTREE_SWEEP_MS);
    this.sweepTimer.unref();
  }

  private resolveSummaryWaiter(token: string | undefined, completion: SummaryCompletion): void {
    if (!token) return;
    const resolve = this.summaryWaiters.get(token);
    if (!resolve) return;
    this.summaryWaiters.delete(token);
    resolve(completion);
  }

  isTaskBusy(root: string, taskId: string): boolean {
    const key = this.taskKey(root, taskId);
    const activeId = this.activeRunByTask.get(key);
    const active = activeId ? this.runs.get(activeId) : undefined;
    return Boolean(
      (active && active.status === "running") ||
        this.pipelineBusyTasks.has(key) ||
        this.pendingRunStarts.has(key),
    );
  }

  getActiveTaskIdsForRoot(root: string): Set<string> {
    const base = canonicalRoot(root);
    const ids = new Set<string>();
    for (const handle of this.runs.values()) {
      if (handle.status === "running" && handle.root === base) {
        ids.add(handle.taskId);
      }
    }
    const prefix = `${base}::`;
    for (const key of this.pipelineBusyTasks.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const key of this.pendingRunStarts) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }

  getRuntimeSignalsForRoot(root: string): Map<
    string,
    { isRunning: boolean; waitingElicitationCount: number }
  > {
    const base = canonicalRoot(root);
    const map = new Map<string, { isRunning: boolean; waitingElicitationCount: number }>();
    for (const handle of this.runs.values()) {
      if (handle.root !== base || handle.status !== "running") continue;
      map.set(handle.taskId, {
        isRunning: true,
        waitingElicitationCount: handle.waitingElicitationCount,
      });
    }
    const prefix = `${base}::`;
    for (const key of this.pipelineBusyTasks.keys()) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (!map.has(tid)) {
        map.set(tid, { isRunning: true, waitingElicitationCount: 0 });
      }
    }
    for (const key of this.pendingRunStarts) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (!map.has(tid)) {
        map.set(tid, { isRunning: true, waitingElicitationCount: 0 });
      }
    }
    return map;
  }

  listActiveRuns(root?: string): Array<{
    id: string;
    taskId: string;
    root: string;
    action: AgentAction;
    harness: string;
    model: string;
    effectiveModel?: string;
    modelFallback?: boolean;
    reasoningEffort?: string;
    status: "running" | "succeeded" | "failed" | "cancelled";
    startedAt: number;
    endedAt: number | null;
    exitCode: number | null;
    durationMs: number;
    capabilities?: DriverCapabilities;
    waitingElicitationCount: number;
  }> {
    const base = root ? canonicalRoot(root) : null;
    const out = [];
    for (const h of this.runs.values()) {
      if (base && h.root !== base) continue;
      if (h.status !== "running") continue;
      out.push({
        id: h.runId,
        taskId: h.taskId,
        root: h.root,
        action: h.action,
        harness: h.harness,
        model: h.model,
        ...(h.effectiveModel ? { effectiveModel: h.effectiveModel } : {}),
        ...(h.modelFallback ? { modelFallback: h.modelFallback } : {}),
        ...(h.reasoningEffort ? { reasoningEffort: h.reasoningEffort } : {}),
        status: h.status,
        startedAt: h.startedAt,
        endedAt: h.endedAt,
        exitCode: h.exitCode,
        durationMs: Date.now() - h.startedAt,
        ...(h.capabilities ? { capabilities: h.capabilities } : {}),
        waitingElicitationCount: h.waitingElicitationCount,
      });
    }
    return out;
  }

  listPendingElicitations(root?: string): PendingElicitationItem[] {
    return this.elicitationBroker.listPending(root ? { root: canonicalRoot(root) } : undefined);
  }

  resolveElicitation(runId: string, elicitationId: string, payload: ElicitationResponsePayload) {
    return this.elicitationBroker.resolve({ runId, elicitationId, response: payload });
  }

  readRunLog(root: string, taskId: string, runId: string): string {
    const live = this.runs.get(runId);
    if (live && live.root === canonicalRoot(root) && live.taskId === taskId) {
      return live.rawLog;
    }
    const logPath = path.join(taskRunsDir(root, taskId), `${runId}.log`);
    if (!fs.existsSync(logPath)) return "";
    return readBoundedText(logPath, MAX_RUN_LOG_BYTES);
  }

  readRunTrace(root: string, taskId: string, runId: string): { events: RunTraceEvent[]; hasTrace: boolean } {
    const live = this.runs.get(runId);
    if (live && live.root === canonicalRoot(root) && live.taskId === taskId) {
      return { events: [...live.traceEvents], hasTrace: live.traceEvents.length > 0 };
    }
    const tracePath = path.join(taskRunsDir(root, taskId), `${runId}.events.jsonl`);
    if (!fs.existsSync(tracePath)) return { events: [], hasTrace: false };
    const parsed = readJsonlTraceIncremental<RunTraceEvent>(tracePath, 0, 8 * 1024 * 1024, 2000);
    return { events: parsed.events, hasTrace: parsed.events.length > 0 };
  }

  async recoverOrphanedRuns(roots: string[]): Promise<void> {
    for (const root of roots) {
      const base = canonicalRoot(root);
      let index;
      try {
        index = readTaskState; // ensure module loaded
        const tasksDir = path.join(base, ".workbench", "tasks");
        if (!fs.existsSync(tasksDir)) continue;
        for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith("task-")) continue;
          try {
            const state = readTaskState(base, entry.name);
            for (const run of state.runs) {
              if (run.status === "running" && (!run.hubPid || !isProcessAlive(run.hubPid))) {
                await upsertTaskRun(base, state.id, {
                  ...run,
                  status: "failed",
                  endedAt: Date.now(),
                  errorSummary: "Hub 重启后检测到中断的孤儿运行",
                });
              }
            }
          } catch {
            // Skip unreadable tasks.
          }
        }
      } catch {
        // Ignore project recovery errors.
      }
      void index;
    }
  }

  async cancelTaskRun(root: string, taskId: string, runId?: string): Promise<boolean> {
    const base = canonicalRoot(root);
    const activeId = runId ?? this.activeRunByTask.get(this.taskKey(base, taskId));
    if (!activeId) return false;
    const handle = this.runs.get(activeId);
    if (!handle || handle.status !== "running") return false;
    handle.cancelled = true;
    this.elicitationBroker.clearRun(activeId);
    try {
      handle.session?.cancel();
    } catch {
      // Ignore driver cancel error.
    }
    killProcessGroup(handle.child);
    return true;
  }

  async shutdownAll(): Promise<void> {
    this.harnessCatalog.stop();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const handle of this.runs.values()) {
      if (handle.status === "running") {
        handle.cancelled = true;
        this.elicitationBroker.clearRun(handle.runId);
        killProcessGroup(handle.child);
      }
    }
    for (const [key, phase] of Array.from(this.pipelinePhases.entries())) {
      const separator = key.lastIndexOf("::");
      if (separator > 0) {
        this.clearPipelinePhase(key.slice(0, separator), key.slice(separator + 2), phase.sourceRunId);
      }
    }
  }

  /**
   * Single unified turn dispatch entry point for the v7 Composer:
   * handles /check, /compact, /review, /plan, Steer, Queue, and normal conversational execution.
   */
  async dispatchTaskTurn(root: string, taskId: string, input: DispatchTurnInput): Promise<DispatchTurnResult> {
    const base = canonicalRoot(root);
    const state = readTaskState(base, taskId);
    if (state.status === "closed") {
      throw new WorkbenchError("invalid_transition", "任务已关闭，请先重新打开后再继续对话");
    }

    const { command, rest } = parseSlashCommand(input.text);
    const effectiveMode: TaskInteractionMode = command === "plan" ? "plan" : input.mode ?? state.mode;
    const key = this.taskKey(base, taskId);
    const activeRunId = this.activeRunByTask.get(key);
    const activeHandle = activeRunId ? this.runs.get(activeRunId) : undefined;
    const isTaskRunning = this.isTaskBusy(base, taskId);

    // 1. Handle running task: Steer vs Queue.
    if (isTaskRunning) {
      const wantsSteer = input.dispatch === "steer" && !command;
      // Only conversational runs (turn/plan) can accept a steer. One-shot or
      // non-conversational runs (summarize/review/heal) must never receive one:
      // their replies are not persisted as task messages, so a steered request
      // would be silently lost instead of executing after the run settles.
      const steerableAction =
        activeHandle &&
        (activeHandle.action === "turn" || activeHandle.action === "plan") &&
        (activeHandle.action === "plan") === (effectiveMode === "plan");
      if (wantsSteer && steerableAction && activeHandle?.session?.steer && activeHandle.capabilities?.steerMode !== "none") {
        const steerRes = await activeHandle.session.steer({
          text: input.text.trim(),
          steerId: `steer-${Date.now().toString(36)}`,
        });
        if (steerRes.accepted) {
          await appendTaskMessage(base, taskId, {
            role: "user",
            text: input.text.trim(),
            mode: effectiveMode,
            attachments: input.attachments,
            mentions: input.mentions,
            pasteBlocks: input.pasteBlocks,
            pasteBlockHints: input.pasteBlockHints,
          });
          this.emit({ type: "task.updated", root: base, taskId });
          return { kind: "steered", runId: activeHandle.runId, steerMode: steerRes.mode };
        }
      }
      // Queue for automatic execution once current run settles.
      const { queued } = await enqueueTurn(base, taskId, {
        text: input.text.trim(),
        mode: effectiveMode,
        attachments: input.attachments,
        mentions: input.mentions,
        pasteBlocks: input.pasteBlocks,
        pasteBlockHints: input.pasteBlockHints,
        runnerOverride: input.runnerOverride,
        slashCommand: command ?? undefined,
        skillName: input.skillName,
      });
      this.emit({ type: "task.updated", root: base, taskId });
      return { kind: "queued", queuedId: queued.id };
    }

    // 2. Immediate non-LLM slash command: /check
    if (command === "check") {
      await appendTaskMessage(base, taskId, {
        role: "user",
        text: input.text.trim(),
        slashCommand: "check",
      });
      const snapshot = await runTaskChecks(base, taskId, { postSystemMessage: true });
      this.emit({ type: "task.updated", root: base, taskId });
      return { kind: "checks", checksAllPassed: snapshot.allPassed };
    }

    // 3. Immediate deterministic context compaction: /compact [focus]
    if (command === "compact") {
      await appendTaskMessage(base, taskId, {
        role: "user",
        text: input.text.trim(),
        slashCommand: "compact",
      });
      const latestState = readTaskState(base, taskId);
      const insp = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
      const compacted = buildDeterministicCompaction({
        projectRoot: base,
        task: latestState,
        focus: rest || undefined,
        changedFiles: insp?.changedFiles,
      });
      const updatedTask = await clearTaskProviderSessions(base, taskId, compacted.summary, {
        compactedUpToMessageId: compacted.compactedUpToMessageId,
        compactedFiles: compacted.compactedFiles,
      });
      const modCount = compacted.compactedFiles.modified.length;
      const sysNote =
        modCount > 0
          ? `上下文已收敛压缩（保留 ${modCount} 个已改文件与关键决策），下一轮将在干净会话中继续。`
          : "上下文已收敛压缩，下一轮将在干净会话中基于紧凑摘要继续。";
      const { state: postCompactState } = await appendTaskMessage(base, taskId, {
        role: "system",
        text: sysNote,
      });
      atomicWriteFile(
        taskHandoffPath(base, taskId),
        buildLivingHandoffMarkdown({
          projectRoot: base,
          task: postCompactState ?? updatedTask,
          workspace: insp
            ? {
                branch: insp.branch,
                baseBranch: postCompactState.worktree.baseBranch,
                diffStats: insp.diffStats,
                changedFiles: insp.changedFiles,
                codeTreeHash: insp.codeTreeHash,
              }
            : undefined,
        }),
      );
      this.emit({ type: "task.updated", root: base, taskId });
      return { kind: "compacted" };
    }

    // Claim the same slot as summarizeDelivery before persisting the message.
    this.pendingRunStarts.add(key);
    let runId: string | undefined;
    try {
      // 4. Explicit /review slash command (uses the caller's selected model when provided)
      if (command === "review") {
        await appendTaskMessage(base, taskId, {
          role: "user",
          text: input.text.trim(),
          slashCommand: "review",
        });
        runId = await this.startRunInternal({
          root: base,
          taskId,
          action: "review",
          dispatchReason: "slash_review",
          userText: rest,
          runnerOverride: input.runnerOverride,
        });
      } else {
        // 5. Normal conversational turn or /plan turn.
        const { message: userMsg } = await appendTaskMessage(base, taskId, {
          role: "user",
          text: input.text.trim(),
          mode: effectiveMode,
          attachments: input.attachments,
          mentions: input.mentions,
          pasteBlocks: input.pasteBlocks,
          pasteBlockHints: input.pasteBlockHints,
          slashCommand: command ?? undefined,
          skillName: input.skillName,
        });
        this.emit({ type: "task.updated", root: base, taskId });

        runId = await this.startRunInternal({
          root: base,
          taskId,
          action: effectiveMode === "plan" ? "plan" : "turn",
          dispatchReason: command === "plan" ? "slash_plan" : "user",
          userText: command === "plan" ? rest || "请分析当前需求并撰写或更新技术方案（plan.md）。" : input.text.trim(),
          mode: effectiveMode,
          attachments: input.attachments,
          mentions: input.mentions,
          skillName: input.skillName,
          runnerOverride: input.runnerOverride,
          userMessageId: userMsg.id,
          healAttempt: 0,
        });
      }
      return { kind: "dispatched", runId };
    } finally {
      this.pendingRunStarts.delete(key);
      if (!runId) {
        await this.drainNextQueuedTurn(base, taskId).catch(() => {});
      }
    }
  }

  async summarizeDelivery(
    root: string,
    taskId: string,
    opts: { target?: ModelTarget; force?: boolean; timeoutMs?: number } = {},
  ): Promise<DeliverySuggestResponse> {
    const base = canonicalRoot(root);
    const diffRes = await getTaskDiff(base, taskId);
    const fingerprint = diffRes.observation.fingerprint;
    const state = readTaskState(base, taskId);
    const verification = {
      ...(fingerprint && state.latestChecks?.codeTreeHash === fingerprint
        ? { checks: state.latestChecks.results.map((r) => ({ name: r.name, passed: r.passed })) }
        : {}),
      ...(fingerprint && state.latestReview?.reviewedCodeTreeHash === fingerprint
        ? {
            review: {
              verdict: state.latestReview.verdict,
              ...(state.latestReview.summary ? { summary: state.latestReview.summary } : {}),
            },
          }
        : {}),
    };
    const fallback = buildFallbackDeliveryText({
      subject: diffRes.suggestedCommitMessage,
      files: diffRes.observation.files,
      diffStats: diffRes.diffStats,
      verification,
    });
    const fallbackResponse = (resolvedTarget?: ModelTarget, reason?: string): DeliverySuggestResponse => ({
      subject: fallback.subject,
      body: fallback.body,
      prBody: fallback.prBody,
      source: "fallback",
      fingerprint,
      ...(resolvedTarget ? { resolvedTarget } : {}),
      ...(reason ? { reason } : {}),
    });

    // Model resolution chain: explicit target -> recent conversation model.
    const harnesses = this.getHarnessesSnapshot();
    const requestedTarget =
      opts.target ?? resolveConversationTarget(harnesses, state.runs, this.getHubPreferences().modelVisibility);
    const resolvedTarget = resolveTargetVariant(requestedTarget, harnesses);
    const targetKey = `${resolvedTarget.harness}::${resolvedTarget.model}::${resolvedTarget.reasoningEffort ?? ""}`;
    const cacheKey = `${base}::${taskId}`;

    if (!opts.force && fingerprint) {
      const cached = this.deliverySuggestionCache.get(cacheKey);
      if (cached && cached.fingerprint === fingerprint && cached.targetKey === targetKey) {
        return {
          subject: cached.subject,
          body: cached.body,
          // Rebuild prBody from this request's fresh verification signal.
          prBody: composePrBody({ body: cached.body, verification }),
          source: cached.source,
          fingerprint,
          ...(cached.model ? { model: cached.model } : {}),
          ...(cached.resolvedTarget ?? resolvedTarget ? { resolvedTarget: cached.resolvedTarget ?? resolvedTarget } : {}),
        };
      }
    }

    // Share the startup slot with conversation runs before any startup awaits.
    const taskKey = this.taskKey(base, taskId);
    if (this.isTaskBusy(base, taskId)) {
      return fallbackResponse(resolvedTarget, "task_busy");
    }
    this.pendingRunStarts.add(taskKey);

    const token = makeRunId();
    let resolveWaiter!: (completion: SummaryCompletion) => void;
    const completionPromise = new Promise<SummaryCompletion>((resolve) => {
      resolveWaiter = resolve;
    });
    this.summaryWaiters.set(token, resolveWaiter);
    const summaryTimeout = new AbortController();

    let runId: string;
    let summarizeStarted = false;
    try {
      const hasUsableHarness = harnesses.some((h) => h.installed && (h.defaultModel || h.models.length > 0));
      const harnessUsable = harnesses.some(
        (h) => h.id === resolvedTarget.harness && h.installed && (h.defaultModel || h.models.length > 0),
      );
      if (!hasUsableHarness || !harnessUsable) {
        return fallbackResponse(resolvedTarget, "no_usable_harness");
      }

      try {
        runId = await this.startRunInternal({
          root: base,
          taskId,
          action: "summarize",
          dispatchReason: "delivery_suggest",
          userText: "",
          runnerOverride: resolvedTarget,
          summarizeToken: token,
          summarySignal: summaryTimeout.signal,
        });
      } catch {
        // Startup failed: drop any partially registered handle so it cannot
        // linger as a stale active run, then fall back.
        const failedRunId = this.summaryRunIds.get(token);
        this.summaryWaiters.delete(token);
        this.summaryRunIds.delete(token);
        if (failedRunId) {
          const failedHandle = this.runs.get(failedRunId);
          if (failedHandle) {
            killProcessGroup(failedHandle.child);
            failedHandle.lockLease?.release();
            this.runs.delete(failedRunId);
          }
          if (this.activeRunByTask.get(taskKey) === failedRunId) {
            this.activeRunByTask.delete(taskKey);
          }
        }
        return fallbackResponse(resolvedTarget, "run_start_failed");
      }
      summarizeStarted = true;
      this.summaryRunIds.set(token, runId);
    } finally {
      this.pendingRunStarts.delete(taskKey);
      if (!summarizeStarted) {
        // No run ever started, so no completion callback will drain the
        // queue. Turns queued while the reservation was held (e.g. a
        // modification request dispatched during the async startup) would
        // otherwise sit idle forever once the task recovers — resume queue
        // consumption now that the reservation is released. The drain is
        // best-effort: its own busy guard re-queues instead of racing a
        // newer run, and a failed drain must not mask the fallback result.
        await this.drainNextQueuedTurn(base, taskId).catch(() => {});
      }
    }

    const timeoutMs = opts.timeoutMs ?? DELIVERY_SUMMARY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      summaryTimeout.abort();
      const currentRunId = this.summaryRunIds.get(token) ?? runId;
      const handle = this.runs.get(currentRunId);
      if (handle?.status === "running") killProcessGroup(handle.child);
      this.resolveSummaryWaiter(token, { succeeded: false, replyText: "", timedOut: true, reason: "timeout" });
    }, timeoutMs);
    timer.unref?.();

    let completion: SummaryCompletion;
    try {
      completion = await completionPromise;
    } finally {
      clearTimeout(timer);
      this.summaryWaiters.delete(token);
      this.summaryRunIds.delete(token);
    }

    if (!completion.succeeded) {
      return fallbackResponse(resolvedTarget, completion.reason ?? "run_failed");
    }

    const parsed = parseDeliverySuggestionFromReply({
      replyText: completion.replyText,
      fallbackSubject: fallback.subject,
    });
    if (!parsed || !parsed.subject) {
      return fallbackResponse(resolvedTarget, "unparseable_reply");
    }

    const suggestion: DeliverySuggestResponse = {
      subject: parsed.subject,
      body: parsed.body,
      prBody: composePrBody({ body: parsed.body, verification }),
      source: "model",
      model: resolvedTarget.model,
      resolvedTarget,
      fingerprint,
    };

    if (fingerprint) {
      this.deliverySuggestionCache.delete(cacheKey);
      this.deliverySuggestionCache.set(cacheKey, {
        fingerprint,
        targetKey,
        subject: suggestion.subject,
        body: suggestion.body,
        source: suggestion.source,
        model: suggestion.model,
        resolvedTarget: suggestion.resolvedTarget,
        createdAt: Date.now(),
      });
      while (this.deliverySuggestionCache.size > DELIVERY_SUMMARY_CACHE_MAX) {
        const oldest = this.deliverySuggestionCache.keys().next().value as string | undefined;
        if (!oldest) break;
        this.deliverySuggestionCache.delete(oldest);
      }
    }

    return suggestion;
  }

  private async startRunInternal(opts: {
    root: string;
    taskId: string;
    action: AgentAction;
    dispatchReason: RunDispatchReason;
    userText: string;
    mode?: TaskInteractionMode;
    attachments?: AttachmentMeta[];
    mentions?: TaskFileMention[];
    skillName?: string;
    runnerOverride?: ModelTarget;
    userMessageId?: string;
    healAttempt?: number;
    disableRpcStdio?: boolean;
    forceFreshHandoff?: boolean;
    retriedExpiredSession?: boolean;
    parentRunId?: string;
    summarizeToken?: string;
    summarySignal?: AbortSignal;
  }): Promise<string> {
    const base = canonicalRoot(opts.root);
    const harnesses = this.getHarnessesSnapshot();
    const projectMeta = readProjectMeta(base);
    const { codeRoot } = await ensureTaskWorktreeMounted(base, opts.taskId);
    opts.summarySignal?.throwIfAborted();
    const task = readTaskState(base, opts.taskId);

    const requestedTarget =
      opts.runnerOverride ?? resolveConversationTarget(harnesses, task.runs, this.getHubPreferences().modelVisibility);
    // Normalize AGY effort-variant ids and clamp unsupported depths for every route (reviewer,
    // resumed conversation, or explicit override) so the recorded target matches the launched one.
    const target = resolveTargetVariant(requestedTarget, harnesses);

    const targetHarnessInfo = harnesses.find((h) => h.id === target.harness);
    const runId = makeRunId();
    if (opts.summarizeToken) this.summaryRunIds.set(opts.summarizeToken, runId);
    const dispatchSeq = ++this.dispatchSeqCounter;
    const runsDir = taskRunsDir(base, opts.taskId);
    fs.mkdirSync(runsDir, { recursive: true });
    const logPath = path.join(runsDir, `${runId}.log`);
    const tracePath = path.join(runsDir, `${runId}.events.jsonl`);
    const contextPath = path.join(runsDir, `${runId}.context.json`);

    // WB-26 dual-layer session lookup (separate review sessions from lead sessions).
    const sessionScope = opts.action === "review" ? "review" : "lead";
    const bucketKey = `${sessionScope}::${target.harness}::${target.model}`;
    const existingCursor = opts.forceFreshHandoff
      ? undefined
      : providerSessionBucketKeys(sessionScope, target, harnesses)
          .map((key) => task.providerSessions[key])
          .find((cursor) => Boolean(cursor));
    const canResume = Boolean(
      existingCursor?.healthy && existingCursor.sessionId && opts.action !== "review" && opts.action !== "summarize",
    );
    const handoffMode: RunHandoffMode = canResume
      ? "native_resume"
      : task.runs.length === 0
        ? "first_run"
        : "fresh_handoff";

    const hubPrefs = this.getHubPreferences();
    const outputLanguage = resolveEffectiveOutputLanguage({
      projectLanguage: projectMeta.outputLanguage,
      hubLanguage: hubPrefs.outputLanguage,
    });

    // Build focused v7 prompt (+ prebuilt fallbackFreshPrompt for transparent resume->new recovery).
    let prompt = "";
    let fallbackFreshPrompt: string | undefined;
    let codeTreeBefore: string | null = null;
    let headBefore: string | null = null;
    let workspaceBefore: WorkspaceSignalSummary | undefined;
    if (opts.action === "summarize") {
      const diffRes = await getTaskDiff(base, opts.taskId);
      codeTreeBefore = diffRes.observation.fingerprint;
      const recentCommitSubjects = await listRecentCommitSubjects(
        codeRoot,
        diffRes.baseBranch ?? "HEAD",
        20,
      ).catch(() => []);
      prompt = buildDeliverySummaryPrompt({
        projectRoot: base,
        codeRoot,
        task,
        diffText: diffRes.observation.diff,
        changedFiles: diffRes.observation.files.map((f) => f.path),
        diffStats: diffRes.diffStats,
        baselineHead: diffRes.observation.baselineHead,
        codeTreeHash: codeTreeBefore,
        recentCommitSubjects,
        outputLanguage,
      });
    } else if (opts.action === "review") {
      const diffRes = await getTaskDiff(base, opts.taskId);
      codeTreeBefore = diffRes.observation.fingerprint;
      prompt = buildReviewPrompt({
        projectRoot: base,
        codeRoot,
        task,
        diffText: diffRes.observation.diff,
        changedFiles: diffRes.observation.files.map((f) => f.path),
        baselineHead: diffRes.observation.baselineHead,
        codeTreeHash: codeTreeBefore,
        userFocus: opts.userText,
        outputLanguage,
      });
    } else if (opts.action === "heal" && task.latestChecks) {
      const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: false });
      codeTreeBefore = insp.codeTreeHash;
      headBefore = insp.head;
      workspaceBefore = {
        branch: insp.branch,
        baseBranch: task.worktree.baseBranch,
        diffStats: insp.diffStats,
        changedFiles: insp.changedFiles,
        codeTreeHash: insp.codeTreeHash,
      };
      prompt = buildHealPrompt({
        projectRoot: base,
        codeRoot,
        task,
        checks: task.latestChecks,
        attempt: opts.healAttempt ?? 1,
        handoffMode,
        workspace: workspaceBefore,
        outputLanguage,
      });
      if (canResume) {
        fallbackFreshPrompt = buildHealPrompt({
          projectRoot: base,
          codeRoot,
          task,
          checks: task.latestChecks,
          attempt: opts.healAttempt ?? 1,
          handoffMode: "fresh_handoff",
          workspace: workspaceBefore,
          outputLanguage,
        });
      }
    } else {
      const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: false });
      codeTreeBefore = insp.codeTreeHash;
      headBefore = insp.head;
      workspaceBefore = {
        branch: insp.branch,
        baseBranch: task.worktree.baseBranch,
        diffStats: insp.diffStats,
        changedFiles: insp.changedFiles,
        codeTreeHash: insp.codeTreeHash,
      };
      const externalCodeChanges = canResume
        ? await detectExternalCodeChanges(codeRoot, existingCursor, insp)
        : undefined;
      const effectiveMode = opts.action === "plan" ? "plan" : "auto";
      prompt = buildTurnPrompt({
        projectRoot: base,
        codeRoot,
        task,
        userText: opts.userText,
        mode: effectiveMode,
        handoffMode,
        lastSyncedMessageId: canResume ? existingCursor?.lastSyncedMessageId : undefined,
        cursor: canResume ? existingCursor : undefined,
        workspace: workspaceBefore,
        externalCodeChanges,
        mentions: opts.mentions,
        attachments: opts.attachments,
        skillName: opts.skillName,
        outputLanguage,
        excludeMessageId: opts.userMessageId,
      });
      if (canResume) {
        fallbackFreshPrompt = buildTurnPrompt({
          projectRoot: base,
          codeRoot,
          task,
          userText: opts.userText,
          mode: effectiveMode,
          handoffMode: "fresh_handoff",
          workspace: workspaceBefore,
          mentions: opts.mentions,
          attachments: opts.attachments,
          skillName: opts.skillName,
          outputLanguage,
          excludeMessageId: opts.userMessageId,
        });
      }
    }

    opts.summarySignal?.throwIfAborted();

    atomicWriteJson(contextPath, {
      schemaVersion: 1,
      runId,
      taskId: opts.taskId,
      action: opts.action,
      capturedAt: Date.now(),
      handoffMode,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(canResume && existingCursor?.sessionId ? { resumedSessionId: existingCursor.sessionId } : {}),
      dispatchReason: opts.dispatchReason,
      selectedTarget: target,
      routeCandidates: [target],
      codeTreeHashBefore: codeTreeBefore,
      handoffTotalBytes: Buffer.byteLength(prompt, "utf8"),
      handoffBudgetBytes: 64 * 1024,
      handoffEstTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4),
      promptBytes: Buffer.byteLength(prompt, "utf8"),
      promptEstTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4),
      sections: [],
      truncatedSections: [],
      handoffMarkdown: "",
      promptText: prompt,
    });

    const isReview = opts.action === "review";
    const isSummarize = opts.action === "summarize";
    const isReadOnlyAction = isReview || isSummarize;
    const isPlan = opts.action === "plan";
    const permissionPolicy: RunPermissionPolicy = isReadOnlyAction ? "active_review" : "write";
    const lockMode = isReadOnlyAction ? "read" : "write";
    const lockLease = acquireCodeRootLock(codeRoot, lockMode, { kind: `run:${opts.action}`, taskId: opts.taskId, runId });

    const built = buildHarnessCommand(target, {
      root: codeRoot,
      action: opts.action,
      prompt,
      nativeSessionId: canResume ? existingCursor?.sessionId : undefined,
      harnesses,
      structuredJson: true,
    });

    const resolveCtx = {
      target,
      targetHarnessInfo,
      action: opts.action,
      structuredJsonEnabled: true,
      rpcFallbackHarnesses: new Set<HarnessId>(),
      commandBuilderAvailable: false,
      built,
      resumedSessionId: canResume ? existingCursor?.sessionId : undefined,
      disableRpcStdio: opts.disableRpcStdio === true,
    };
    const driverPlan = this.driverRegistry.resolve(resolveCtx);
    const driver = driverPlan.driver;
    // Plan needs writable task data but read-only code, even when a driver can sandbox itself.
    const nativeReadOnlyReview = isReadOnlyAction && driverPlan.capabilities.osSandbox === "native";
    const wantsHubSandbox = isPlan || (isReadOnlyAction && !nativeReadOnlyReview);
    const sandboxed = wantsHubSandbox
      ? wrapSpawnWithOsSandbox(driverPlan.spawn, {
          readOnly: true,
          allowedWriteRoots: [taskDir(base, opts.taskId)],
          readOnlyRoots: [...new Set([...(isPlan ? [base] : []), codeRoot, ...resolveGitCommonDirs(codeRoot)])],
        })
      : { spawn: driverPlan.spawn, wrapped: false };
    if (wantsHubSandbox && !sandboxed.wrapped) {
      lockLease.release();
      throw new WorkbenchError(
        "invalid_transition",
        isPlan ? "所需系统沙箱不可用，无法运行源码只读的 Plan" : "所需系统沙箱不可用，无法安全启动 Agent",
      );
    }
    const spawnSpec = sandboxed.spawn;
    const osSandboxActive = nativeReadOnlyReview || sandboxed.wrapped;
    const capabilities: DriverCapabilities = {
      ...driverPlan.capabilities,
      osSandbox: nativeReadOnlyReview ? "native" : sandboxed.wrapped ? "hub_wrapped" : "none",
    };

    const quotaInfo = resolveQuotaPool(target.harness, target.model);
    const modelSpec = resolveModelSpec(target.harness, target.model, harnesses);
    const quotaPool = quotaInfo.quotaPool;
    const billingMode = quotaInfo.billingMode;
    const startedAt = Date.now();
    const initialRunRecord: AgentRunRecord = {
      id: runId,
      taskId: opts.taskId,
      action: opts.action,
      harness: target.harness,
      model: target.model,
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      hubPid: process.pid,
      status: "running",
      startedAt,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: `runs/${runId}.log`,
      tracePath: `runs/${runId}.events.jsonl`,
      contextPath: `runs/${runId}.context.json`,
      quotaPool,
      billingMode,
      dispatchReason: opts.dispatchReason,
      handoffMode,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
    };
    await upsertTaskRun(base, opts.taskId, initialRunRecord);
    if (opts.summarySignal?.aborted) {
      lockLease.release();
      await upsertTaskRun(base, opts.taskId, {
        ...initialRunRecord,
        status: "failed",
        endedAt: Date.now(),
        errorSummary: "运行超时",
      });
      opts.summarySignal.throwIfAborted();
    }

    const handle: LiveRunHandle = {
      runId,
      taskId: opts.taskId,
      root: base,
      codeRoot,
      action: opts.action,
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      status: "running",
      startedAt,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      capabilities,
      lockLease,
      rawLog: `$ ${spawnSpec.displayCommand}\n`,
      traceEvents: [],
      cancelled: false,
      waitingElicitationCount: 0,
    };
    this.runs.set(runId, handle);
    this.activeRunByTask.set(this.taskKey(base, opts.taskId), runId);

    this.emit({
      type: "run.started",
      root: base,
      taskId: opts.taskId,
      run: {
        ...initialRunRecord,
        capabilities,
      },
    });

    // Spawn child process in detached process group for clean -pgid termination.
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: codeRoot,
      detached: true,
      stdio: spawnSpec.stdioPipe ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(driverPlan.spawn.env ?? {}),
        ...buildAgentGitGuardEnv(process.env),
        WORKBENCH_TASK_ID: opts.taskId,
        WORKBENCH_RUN_ID: runId,
        WORKBENCH_ROOT: base,
      },
    });
    handle.child = child;

    const traceCollector = new RunTraceCollector({
      runId,
      action: opts.action,
      traceFilePath: tracePath,
      startedAt,
      billingMode,
      quotaPool,
      modelSpec,
      onEvent: (ev) => {
        handle.traceEvents.push(ev);
        this.emit({ type: "run.trace", root: base, taskId: opts.taskId, runId, event: ev });
      },
    });

    traceCollector.append({
      type: "run.init",
      action: opts.action,
      harness: target.harness,
      model: target.model,
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      quotaPool,
      billingMode,
      dispatchReason: opts.dispatchReason,
      handoffMode,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(canResume && existingCursor?.sessionId ? { resumedSessionId: existingCursor.sessionId } : {}),
      structuredJson: true,
    });

    let lastActivityAt = Date.now();
    let capturedSessionId: string | undefined = canResume ? existingCursor?.sessionId : undefined;
    let replyParts: string[] = [];
    let authoritativeUsage: RunTokenUsage | undefined;
    let authoritativeTurnsCount: number | undefined;
    let spawnErrorMsg: string | undefined;

    this.elicitationBroker.registerRun({
      runId,
      root: base,
      taskId: opts.taskId,
      action: opts.action,
      harness: target.harness,
    });

    const appendLog = (chunk: string) => {
      if (!chunk) return;
      if (handle.rawLog.length < MAX_RUN_LOG_BYTES) {
        handle.rawLog += chunk;
      }
      this.emit({ type: "run.log", root: base, taskId: opts.taskId, runId, chunk });
    };

    child.stderr?.on("data", (buf: Buffer) => {
      lastActivityAt = Date.now();
      appendLog(buf.toString("utf8"));
    });

    child.once("error", (err) => {
      spawnErrorMsg = err.message;
      appendLog(`\n[spawn error] ${err.message}\n`);
    });

    const session = driver.attach(child, {
      cwd: codeRoot,
      prompt,
      ...(fallbackFreshPrompt ? { fallbackFreshPrompt } : {}),
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      targetModelInfo: targetHarnessInfo?.models.find((m) => m.id === target.model),
      resumedSessionId: canResume ? existingCursor?.sessionId : undefined,
      permissionPolicy,
      osSandboxActive,
      structuredJsonEnabled: true,
      onActivity: () => {
        lastActivityAt = Date.now();
      },
      onSessionId: (sid) => {
        if (sid) capturedSessionId = sid;
      },
      onEffectiveModel: (upd) => {
        if (upd.model) handle.effectiveModel = upd.model;
        if (upd.fallback) handle.modelFallback = true;
      },
      onDelta: (kind, text) => {
        lastActivityAt = Date.now();
        this.emit({ type: "run.delta", root: base, taskId: opts.taskId, runId, kind, text });
      },
      onTraceEvent: (ev) => {
        lastActivityAt = Date.now();
        traceCollector.append(ev);
      },
      onContextUsage: (update) => {
        traceCollector.observeContextUsage(update);
      },
      onAuthoritativeTotals: (totals) => {
        if (totals.usage) authoritativeUsage = totals.usage;
        if (totals.turnsCount !== undefined) authoritativeTurnsCount = totals.turnsCount;
        traceCollector.setAuthoritativeTotals(totals);
      },
      onReplyText: (text) => {
        if (text.trim()) replyParts.push(text.trim());
      },
      onDisplayText: (text) => {
        appendLog(text);
      },
      onWarning: (msg) => {
        appendLog(`\n[warning] ${msg}\n`);
      },
      onApprovalRequest: createRunApprovalPolicy(permissionPolicy, osSandboxActive),
      onElicitationRequest: async (req) => {
        return this.elicitationBroker.request(runId, req);
      },
    });
    handle.session = session;

    // Idle timeout watchdog (paused while waiting for a reply to an agent question).
    let idleTimedOut = false;
    const isTimedOut = () => idleTimedOut || opts.summarySignal?.aborted === true;
    const watchdog = setInterval(() => {
      if (handle.waitingElicitationCount > 0) {
        lastActivityAt = Date.now();
        return;
      }
      if (Date.now() - lastActivityAt > DEFAULT_IDLE_TIMEOUT_MS) {
        idleTimedOut = true;
        appendLog("\n[timeout] 运行长时间无输出，已自动终止\n");
        killProcessGroup(child);
      }
    }, 10_000);
    watchdog.unref();

    // Handle completion asynchronously without blocking HTTP response.
    void session.done
      .then(async (driverResult) => {
        clearInterval(watchdog);
        session.flush();
        this.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();

        const endedAt = Date.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        const exitCode = driverResult.exitCode;
        const timedOut = isTimedOut();
        const rateLimited = !handle.cancelled && detectRateLimitOrQuotaError(handle.rawLog, exitCode);
        const effectiveHandoffMode: RunHandoffMode =
          canResume && driverResult.resumed === false ? "fresh_handoff" : handoffMode;

        const taskKey = this.taskKey(base, opts.taskId);
        this.addPipelineBusy(taskKey, runId);
        try {
          // Clear active task lock before potential continuation.
          if (this.activeRunByTask.get(taskKey) === runId) {
            this.activeRunByTask.delete(taskKey);
          }

          // Check if code changed & create automatic WIP checkpoint for worktree write turns.
          const isCodingRun = opts.action === "turn" || opts.action === "heal";
          let codeChanged = false;
          let wipCommitHash: string | undefined;
          let afterCodeTreeHash: string | null = codeTreeBefore;
          let afterHead: string | null = headBefore;
          let afterWorkspace: WorkspaceSignalSummary | undefined = workspaceBefore;
          const baseSucceeded = !handle.cancelled && !timedOut && !spawnErrorMsg && exitCode === 0 && !rateLimited;
          if (baseSucceeded && isCodingRun) {
            this.setPipelinePhase(base, opts.taskId, runId, "wip");
          }
          if (isCodingRun) {
            const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: true });
            afterCodeTreeHash = insp.codeTreeHash;
            afterHead = insp.head;
            afterWorkspace = {
              branch: insp.branch,
              baseBranch: task.worktree.baseBranch,
              diffStats: insp.diffStats,
              changedFiles: insp.changedFiles,
              codeTreeHash: insp.codeTreeHash,
            };
            codeChanged = Boolean(afterCodeTreeHash && afterCodeTreeHash !== codeTreeBefore);
            if (insp.dirty) {
              const wip = await commitTaskWipCheckpoint(base, opts.taskId, opts.action);
              if (wip.committed) {
                codeChanged = true;
                wipCommitHash = wip.commitHash;
                afterHead = wip.commitHash ?? afterHead;
              }
            }
          }

          // Degraded empty-completion guard (excludes Plan runs which may legitimately write plan.md only).
          const rawReplyText = replyParts.join("\n\n").trim() || session.readReplyTail().trim();
          const preMetrics = traceCollector.snapshotMetrics(endedAt);
          const preUsage = authoritativeUsage ?? preMetrics.usage;
          const prePeakCtx = preMetrics.peakContextTokens ?? preUsage?.inputTokens ?? 0;
          const preCtxWin = preMetrics.contextWindow ?? modelSpec.contextWindow;
          const degradedEmptyReply = Boolean(
            baseSucceeded &&
              isCodingRun &&
              !codeChanged &&
              rawReplyText === "" &&
              (preMetrics.toolCallsCount ?? 0) === 0 &&
              ((preUsage && preUsage.outputTokens <= 8 && (preUsage.inputTokens > 0 || prePeakCtx > 0)) ||
                (preCtxWin && prePeakCtx >= preCtxWin * 0.85)),
          );
          const succeeded = baseSucceeded && !degradedEmptyReply;
          const status: AgentRunRecord["status"] = handle.cancelled ? "cancelled" : succeeded ? "succeeded" : "failed";

          handle.status = status;
          handle.endedAt = endedAt;
          handle.exitCode = exitCode;
          handle.durationMs = durationMs;

          const errorSummary =
            status === "succeeded"
              ? undefined
              : handle.cancelled
                ? "已手动停止"
                : timedOut
                  ? "运行超时"
                  : rateLimited
                    ? "触发模型限流（429）"
                    : degradedEmptyReply
                      ? `模型返回空响应（输入 ${preUsage?.inputTokens ?? prePeakCtx} / 输出 ${preUsage?.outputTokens ?? 0} tokens），疑似触及上下文窗口上限，建议执行 /compact 后重试`
                      : spawnErrorMsg || driverResult.errorMessage || `进程异常退出（code ${exitCode ?? "?"}）`;

          const traceFinal = traceCollector.finalizeRun({
            status,
            exitCode,
            durationMs,
            codeChanged,
            errorSummary,
          });
          const effectiveUsage = authoritativeUsage ?? traceFinal.usage;
          const costSummary = computeRunCost(effectiveUsage, modelSpec, billingMode, quotaPool);
          atomicWriteFile(logPath, sanitizeOutput(handle.rawLog, MAX_RUN_LOG_BYTES).text);

          recordModelRunOutcome({
            harness: target.harness,
            model: target.model,
            action: opts.action,
            status,
            durationMs,
            quotaPool,
            rateLimited,
            timedOut,
            ...(rateLimited ? { cooldownMs: 5 * 60_000 } : {}),
            ...(effectiveUsage ? { tokens: effectiveUsage.totalTokens, cacheReadTokens: effectiveUsage.cacheReadTokens } : {}),
            ...(costSummary ? { apiCostUsd: costSummary.apiCostUsd, equivalentCostUsd: costSummary.equivalentCostUsd } : {}),
          });

          // Establish the post-run phase before run.ended so the UI never falls back to idle
          // between the main run card disappearing and Checks starting.
          if (succeeded && isCodingRun) {
            const automation = projectMeta.automation ?? DEFAULT_PROJECT_AUTOMATION;
            const autoCheckCmds = (projectMeta.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false);
            if (codeChanged && automation.autoCheck && autoCheckCmds.length > 0) {
              this.setPipelinePhase(base, opts.taskId, runId, "checks");
            } else {
              this.clearPipelinePhase(base, opts.taskId, runId);
            }
          }

          const finalRecord: AgentRunRecord = {
            ...initialRunRecord,
            handoffMode: effectiveHandoffMode,
            status,
            endedAt,
            exitCode,
            durationMs,
            ...(handle.effectiveModel ? { effectiveModel: handle.effectiveModel } : {}),
            ...(handle.modelFallback ? { modelFallback: true } : {}),
            ...(capturedSessionId ? { nativeSessionId: capturedSessionId } : {}),
            ...(rateLimited ? { rateLimited: true } : {}),
            ...(errorSummary ? { errorSummary } : {}),
            ...(effectiveUsage ? { usage: effectiveUsage, usageSource: "reported" } : {}),
            ...(costSummary ? { cost: costSummary } : {}),
            ...(authoritativeTurnsCount !== undefined
              ? { turnsCount: authoritativeTurnsCount }
              : traceFinal.turnsCount !== undefined
                ? { turnsCount: traceFinal.turnsCount }
                : {}),
            ...(traceFinal.toolCallsCount !== undefined ? { toolCallsCount: traceFinal.toolCallsCount } : {}),
            ...(traceFinal.toolErrorCount !== undefined ? { toolErrorCount: traceFinal.toolErrorCount } : {}),
            ...(traceFinal.compactionCount !== undefined ? { compactionCount: traceFinal.compactionCount } : {}),
            ...(traceFinal.peakContextTokens !== undefined ? { peakContextTokens: traceFinal.peakContextTokens } : {}),
            ...(traceFinal.contextWindow !== undefined ? { contextWindow: traceFinal.contextWindow } : {}),
            llmDurationMs: traceFinal.llmDurationMs,
            toolDurationMs: traceFinal.toolDurationMs,
            ...(traceFinal.ttftMs !== undefined ? { ttftMs: traceFinal.ttftMs } : {}),
            ...(traceFinal.traceTruncated ? { traceTruncated: true } : {}),
            ...(traceFinal.healthWarnings ? { healthWarnings: traceFinal.healthWarnings } : {}),
            codeChanged,
            ...(wipCommitHash ? { wipCommitHash } : {}),
          };
          await upsertTaskRun(base, opts.taskId, finalRecord);

          // Handshake failure single-hop downgrade to Headless CLI.
          if (
            shouldFallbackToHeadless({
              rpcStdio: driver.id !== "headless_cli",
              disableRpcStdio: opts.disableRpcStdio,
              cancelled: handle.cancelled,
              timedOut: isTimedOut(),
              spawnErr: spawnErrorMsg,
              exitCode,
              handshakeFailed: driverResult.handshakeFailed,
            })
          ) {
            this.clearPipelinePhase(base, opts.taskId, runId);
            this.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
            try {
              await this.startRunInternal({
                ...opts,
                runnerOverride: target,
                disableRpcStdio: true,
                parentRunId: runId,
              });
            } catch (err) {
              // The summary deadline can expire while preparing the successor.
              if (!opts.summarySignal?.aborted || err !== opts.summarySignal.reason) throw err;
              this.removePipelineBusy(taskKey, runId);
              await this.drainNextQueuedTurn(base, opts.taskId);
            }
            return;
          }

          // Headless CLI expired-session single-hop recovery: invalidate dead cursor and re-run with fresh_handoff.
          if (
            driver.id === "headless_cli" &&
            canResume &&
            !handle.cancelled &&
            !succeeded &&
            !codeChanged &&
            !opts.retriedExpiredSession &&
            isSessionExpiredError(handle.rawLog, exitCode)
          ) {
            await markTaskProviderSessionUnhealthy(base, opts.taskId, bucketKey);
            this.clearPipelinePhase(base, opts.taskId, runId);
            this.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
            await this.startRunInternal({
              ...opts,
              runnerOverride: target,
              forceFreshHandoff: true,
              retriedExpiredSession: true,
              parentRunId: runId,
            });
            return;
          }

          const finalReply =
            rawReplyText ||
            (succeeded ? "已完成本轮处理。" : errorSummary || "执行失败。");
          const stepsSummary = summarizeTraceSteps(handle.traceEvents);

          // Persist conversation reply message. Summarize runs are one-shot read-only
          // extractions: they never append a task message (see cursor guard below).
          let latestMessageId: string | undefined;
          if (opts.action === "summarize") {
            this.resolveSummaryWaiter(opts.summarizeToken, {
              succeeded,
              replyText: finalReply,
              ...(timedOut ? { timedOut: true, reason: "timeout" } : {}),
              ...(!succeeded && errorSummary ? { reason: errorSummary } : {}),
            });
          } else if (opts.action === "review" && succeeded) {
            const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: true });
            const report = parseReviewReportFromReply({
              replyText: finalReply,
              reviewerHarness: target.harness,
              reviewerModel: handle.effectiveModel || target.model,
              reviewedCodeTreeHash: insp.codeTreeHash,
              reviewedCommit: insp.head ?? undefined,
              reviewerSessionId: capturedSessionId,
            });
            await recordTaskReview(base, opts.taskId, report);
            const { message } = await appendTaskMessage(base, opts.taskId, {
              role: "reviewer",
              text: report.markdown,
              runId,
              harness: target.harness,
              model: target.model,
              effectiveModel: handle.effectiveModel,
              modelFallback: handle.modelFallback,
              stepsSummary,
              reviewReport: report,
            });
            latestMessageId = message.id;
            if (report.verdict === "block") {
              const reviewTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
              this.emit({
                type: "task.attention",
                kind: "review_block",
                root: base,
                taskId: opts.taskId,
                taskTitle: reviewTaskTitle,
                title: "Workbench · 异构审查发现阻塞项",
                body: report.summary || `发现 ${report.findings?.length ?? 0} 条建议，请决定是否让主程修复`,
                at: Date.now(),
              });
            }
          } else {
            const { message } = await appendTaskMessage(base, opts.taskId, {
              role: "assistant",
              text: finalReply,
              mode: opts.mode,
              runId,
              harness: target.harness,
              model: target.model,
              effectiveModel: handle.effectiveModel,
              modelFallback: handle.modelFallback,
              stepsSummary,
            });
            latestMessageId = message.id;
          }

          // Persist WB-26 provider session cursor with 4 continuity watermarks on success.
          // Summarize runs must not move the provider cursor nor leave an attention warning on failure.
          if (opts.action === "summarize") {
            // Intentionally skipped: one-shot runs have no conversation to sync.
          } else if (succeeded && capturedSessionId) {
            const finalPlanHash = computePlanHash(readTaskPlanMarkdown(base, opts.taskId));
            await updateTaskProviderSession(base, opts.taskId, bucketKey, {
              harness: target.harness,
              model: target.model,
              sessionId: capturedSessionId,
              lastSyncedMessageId: latestMessageId,
              lastSyncedRunId: runId,
              lastSyncedAt: endedAt,
              lastDispatchId: runId,
              dispatchSeq,
              healthy: true,
              lastSyncedPlanHash: finalPlanHash,
              lastSyncedCodeTreeHash: afterCodeTreeHash,
              lastSyncedHead: afterHead,
              lastSyncedMode: opts.action === "plan" ? "plan" : "auto",
            });
          } else if (!succeeded && !handle.cancelled) {
            const failReason = errorSummary || "运行失败";
            await updateTaskMeta(base, opts.taskId, {
              attentionReason: failReason,
            });
            const failTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
            this.emit({
              type: "task.attention",
              kind: "attention",
              root: base,
              taskId: opts.taskId,
              taskTitle: failTaskTitle,
              title: "Workbench · 任务运行失败",
              body: failReason,
              at: Date.now(),
            });
          }

          // Refresh deterministic living handoff archive after every non-summarize run.
          if (opts.action !== "summarize") {
            try {
              const latestTaskForHandoff = readTaskState(base, opts.taskId);
              atomicWriteFile(
                taskHandoffPath(base, opts.taskId),
                buildLivingHandoffMarkdown({
                  projectRoot: base,
                  task: latestTaskForHandoff,
                  workspace: afterWorkspace,
                }),
              );
            } catch {
              // Living handoff archive write is best-effort.
            }
          }

          this.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
          this.emit({ type: "task.updated", root: base, taskId: opts.taskId });

          // L1 background async post-run pipeline (only for successful code-changing turn/heal).
          if (succeeded && isCodingRun && codeChanged) {
            const automation = projectMeta.automation ?? DEFAULT_PROJECT_AUTOMATION;
            const autoCheckCmds = (projectMeta.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false);

            if (automation.autoCheck && autoCheckCmds.length > 0) {
              this.setPipelinePhase(base, opts.taskId, runId, "checks");
              const snap = await runTaskChecks(base, opts.taskId, {
                onlyAutoCheck: true,
                postSystemMessage: true,
                onCheckStart: (info) => this.setPipelinePhase(base, opts.taskId, runId, "checks", info.name),
              });
              this.emit({ type: "task.updated", root: base, taskId: opts.taskId });

              if (!snap.allPassed) {
                const isInfraFailure = snap.results.some((r) => !r.passed && (r.timedOut || r.exitCode === 127));
                const nextHealAttempt = (opts.healAttempt ?? 0) + 1;
                if (!isInfraFailure && automation.autoHeal && nextHealAttempt <= 2) {
                  // Keep a busy phase through heal preparation (which awaits
                  // startRunInternal) instead of clearing here: with a stale or
                  // still-loading task detail the UI would otherwise fall back
                  // to idle until the heal run.started lands. The finally block
                  // below clears it only after that run.started.
                  this.setPipelinePhase(base, opts.taskId, runId, "heal_prepare");
                  await this.startRunInternal({
                    root: base,
                    taskId: opts.taskId,
                    action: "heal",
                    dispatchReason: "auto_heal",
                    userText: "自动修复失败的 Checks",
                    mode: "auto",
                    healAttempt: nextHealAttempt,
                    runnerOverride: target,
                    forceFreshHandoff: nextHealAttempt >= 2,
                    parentRunId: runId,
                  });
                  return;
                }
                const attentionText = isInfraFailure ? "项目检查执行环境异常或超时" : "自动修复已达上限，检查仍未通过";
                await updateTaskMeta(base, opts.taskId, {
                  attentionReason: attentionText,
                });
                this.emit({ type: "task.updated", root: base, taskId: opts.taskId });
                const attTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
                this.emit({
                  type: "task.attention",
                  kind: "attention",
                  root: base,
                  taskId: opts.taskId,
                  taskTitle: attTaskTitle,
                  title: "Workbench · 检查未通过，需人工介入",
                  body: attentionText,
                  at: Date.now(),
                });
              } else {
                const readyTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
                this.emit({
                  type: "task.attention",
                  kind: "ready_to_deliver",
                  root: base,
                  taskId: opts.taskId,
                  taskTitle: readyTaskTitle,
                  title: "Workbench · 检查已通过，待交付",
                  body: "代码改动与项目 Checks 已全部通过，可以查看 Diff 或直接合并交付。",
                  at: Date.now(),
                });
              }
            } else {
              const readyTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
              this.emit({
                type: "task.attention",
                kind: "ready_to_deliver",
                root: base,
                taskId: opts.taskId,
                taskTitle: readyTaskTitle,
                title: "Workbench · 产码已完成，待审查或交付",
                body: "本轮代码改动已提交 WIP 检查点，可以查看 Diff 或触发审查。",
                at: Date.now(),
              });
            }
          }

          // Finally, automatically dequeue and execute the next queued turn if present.
          if (!handle.cancelled) {
            this.removePipelineBusy(taskKey, runId);
            await this.drainNextQueuedTurn(base, opts.taskId);
            return;
          }
        } finally {
          this.removePipelineBusy(taskKey, runId);
          // Cleared after any successor run.started (review/heal/fallback/drained turn),
          // so the successor card takes over before the phase label disappears.
          this.clearPipelinePhase(base, opts.taskId, runId);
          this.emit({ type: "task.updated", root: base, taskId: opts.taskId });
        }
      })
      .catch(async (err) => {
        clearInterval(watchdog);
        this.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();
        // Reuse the already-canonical base instead of re-resolving it, so a project dir that
        // vanished mid-run cannot turn this error path into an unhandled rejection.
        const activeKey = `${base}::${opts.taskId}`;
        if (this.activeRunByTask.get(activeKey) === runId) {
          this.activeRunByTask.delete(activeKey);
        }
        this.removePipelineBusy(activeKey, runId);
        this.clearPipelinePhase(base, opts.taskId, runId);
        handle.status = "failed";
        handle.endedAt = Date.now();
        const msg = err instanceof Error ? err.message : String(err);
        await upsertTaskRun(base, opts.taskId, {
          ...initialRunRecord,
          status: "failed",
          endedAt: handle.endedAt,
          errorSummary: msg,
        }).catch(() => {});
        if (opts.action === "summarize") {
          this.resolveSummaryWaiter(opts.summarizeToken, {
            succeeded: false,
            replyText: "",
            reason: msg,
          });
        } else {
          await updateTaskMeta(base, opts.taskId, { attentionReason: msg }).catch(() => {});
        }
        this.emit({ type: "task.updated", root: base, taskId: opts.taskId });
      });

    return runId;
  }

  private async drainNextQueuedTurn(root: string, taskId: string): Promise<void> {
    // Another run for this task is still starting or running (e.g. a
    // summarize holding the read lock): leave the queued turn in place for
    // that run's completion to drain. Dequeuing now would dispatch a write
    // run that fails on the code-root lock and silently lose the request.
    if (this.isTaskBusy(root, taskId)) return;
    const { turn } = await dequeueTurn(root, taskId);
    if (!turn) return;
    this.emit({ type: "task.updated", root, taskId });
    await this.dispatchTaskTurn(root, taskId, {
      text: turn.text,
      mode: turn.mode,
      attachments: turn.attachments,
      mentions: turn.mentions,
      pasteBlocks: turn.pasteBlocks,
      runnerOverride: turn.runnerOverride,
      skillName: turn.skillName,
      dispatch: "send",
    });
  }
}
