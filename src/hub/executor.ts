import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock, type CodeRootLockLease } from "../core/code_lock.ts";
import {
  appendTaskMessage,
  clearTaskProviderSessions,
  commitTaskWipCheckpoint,
  dequeueTurn,
  enqueueTurn,
  ensureTaskWorktreeMounted,
  getTaskDiff,
  hasLegacyProjectReviewerRouting,
  inspectTaskWorktree,
  makeRunId,
  migrateLegacyProjectReviewer,
  readProjectMeta,
  readTaskState,
  recordTaskReview,
  recycleIdleCleanWorktrees,
  runTaskChecks,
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
  DEFAULT_PROJECT_ROUTING,
  MAX_RUN_LOG_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type AttachmentMeta,
  type DriverCapabilities,
  type ElicitationResponsePayload,
  type HarnessId,
  type ModelTarget,
  type OutputLanguage,
  type PendingApprovalItem,
  type PendingElicitationItem,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTokenUsage,
  type RunTraceEvent,
  type SlashCommandKind,
  type SteerMode,
  type TaskFileMention,
  type TaskInteractionMode,
  type TaskPermissionMode,
  type TaskState,
} from "../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../core/validate.ts";
import { ApprovalBroker, type ResolveApprovalInput } from "./approval_broker.ts";
import { buildAgentGitGuardEnv, wrapSpawnWithOsSandbox } from "./sandbox_guard.ts";
import { discoverHarnesses } from "./discovery.ts";
import { shouldFallbackToHeadless } from "./drivers/headless_driver.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "./drivers/registry.ts";
import type { RunDriverSession, RunPermissionPolicy } from "./drivers/types.ts";
import { ElicitationBroker } from "./elicitation_broker.ts";
import { buildHarnessCommand } from "./harness_cmd.ts";
import { computeRunCost, resolveModelSpec, resolveQuotaPool } from "./pricing.ts";
import {
  buildHealPrompt,
  buildReviewPrompt,
  buildTurnPrompt,
  parseReviewReportFromReply,
  summarizeTraceSteps,
} from "./prompt.ts";
import { readHubConfig } from "./registry.ts";
import {
  detectRateLimitOrQuotaError,
  providerSessionBucketKeys,
  resolveConversationTarget,
  resolveTargetVariant,
} from "./routing.ts";
import { recordModelRunOutcome } from "./telemetry.ts";
import { RunTraceCollector } from "./trace_collector.ts";
import type { HarnessInfo } from "./types.ts";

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
  waitingApprovalCount: number;
  waitingElicitationCount: number;
}

export interface DispatchTurnInput {
  text: string;
  mode?: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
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
  private readonly pipelineBusyTasks = new Set<string>();
  private readonly listeners = new Set<(event: Record<string, unknown>) => void>();
  private readonly driverRegistry: RunDriverRegistry;
  private readonly getHubPreferences: NonNullable<HubExecutorOptions["getHubPreferences"]>;
  private readonly harnessProbe: () => Promise<HarnessInfo[]>;
  private readonly approvalBroker: ApprovalBroker;
  private readonly elicitationBroker: ElicitationBroker;
  private harnessesCache: { at: number; items: HarnessInfo[] } | null = null;
  private dispatchSeqCounter = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: HubExecutorOptions = {}) {
    this.driverRegistry = options.driverRegistry ?? new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
    this.getHubPreferences =
      options.getHubPreferences ??
      (() => {
        const cfg = readHubConfig();
        return { outputLanguage: cfg.outputLanguage, observability: cfg.observability };
      });
    // Prefer an explicit probe; otherwise reuse injected fixtures (tests) before scanning the host.
    this.harnessProbe =
      options.harnessProbe ??
      (options.initialHarnesses ? async () => options.initialHarnesses! : discoverHarnesses);
    if (options.initialHarnesses) {
      this.harnessesCache = { at: Date.now(), items: options.initialHarnesses };
    }
    if (options.onBroadcast) {
      this.listeners.add(options.onBroadcast);
    }

    this.approvalBroker = new ApprovalBroker({
      onPendingCountChanged: (runId, nextCount) => {
        const handle = this.runs.get(runId);
        if (handle) handle.waitingApprovalCount = nextCount;
      },
      onRequested: (item, waitingCount) => {
        this.emit({ type: "approval.pending", item, waitingApprovalCount: waitingCount });
      },
      onResolved: (payload) => {
        this.emit({ type: "approval.resolved", ...payload });
      },
    });

    this.elicitationBroker = new ElicitationBroker({
      onPendingCountChanged: (runId, nextCount) => {
        const handle = this.runs.get(runId);
        if (handle) handle.waitingElicitationCount = nextCount;
      },
      onRequested: (item, waitingCount) => {
        this.emit({ type: "elicitation.pending", item, waitingElicitationCount: waitingCount });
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
    return `${canonicalRoot(root)}::${taskId}`;
  }

  async getHarnesses(forceRefresh = false): Promise<HarnessInfo[]> {
    const now = Date.now();
    if (!forceRefresh && this.harnessesCache && now - this.harnessesCache.at < 60_000) {
      return this.harnessesCache.items;
    }
    const items = await this.harnessProbe();
    this.harnessesCache = { at: Date.now(), items };
    return items;
  }

  private async migrateLegacyReviewerRouting(base: string): Promise<HarnessInfo[]> {
    let diskLegacy = false;
    try {
      diskLegacy = hasLegacyProjectReviewerRouting(base);
    } catch {
      // Normal project loading will report unreadable metadata.
    }
    // Only re-probe for legacy projects; a cached CLI might have been uninstalled.
    const harnesses = await this.getHarnesses(diskLegacy);
    if (!diskLegacy) return harnesses;

    const installedHarnesses = new Set<HarnessId>();
    for (const harness of harnesses) {
      if (harness.installed) installedHarnesses.add(harness.id);
    }
    try {
      await migrateLegacyProjectReviewer(base, installedHarnesses);
    } catch {
      // Best-effort migration: leave legacy routing in place and retry on the next run.
    }
    return harnesses;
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

  isTaskBusy(root: string, taskId: string): boolean {
    const key = this.taskKey(root, taskId);
    const activeId = this.activeRunByTask.get(key);
    const active = activeId ? this.runs.get(activeId) : undefined;
    return Boolean((active && active.status === "running") || this.pipelineBusyTasks.has(key));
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
    for (const key of this.pipelineBusyTasks) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }

  getRuntimeSignalsForRoot(root: string): Map<
    string,
    { isRunning: boolean; waitingApprovalCount: number; waitingElicitationCount: number }
  > {
    const base = canonicalRoot(root);
    const map = new Map<string, { isRunning: boolean; waitingApprovalCount: number; waitingElicitationCount: number }>();
    for (const handle of this.runs.values()) {
      if (handle.root !== base || handle.status !== "running") continue;
      map.set(handle.taskId, {
        isRunning: true,
        waitingApprovalCount: handle.waitingApprovalCount,
        waitingElicitationCount: handle.waitingElicitationCount,
      });
    }
    const prefix = `${base}::`;
    for (const key of this.pipelineBusyTasks) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (!map.has(tid)) {
        map.set(tid, { isRunning: true, waitingApprovalCount: 0, waitingElicitationCount: 0 });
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
    waitingApprovalCount: number;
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
        waitingApprovalCount: h.waitingApprovalCount,
        waitingElicitationCount: h.waitingElicitationCount,
      });
    }
    return out;
  }

  listPendingApprovals(root?: string): PendingApprovalItem[] {
    return this.approvalBroker.listPendingApprovals(root ? { root: canonicalRoot(root) } : undefined);
  }

  resolveApproval(input: ResolveApprovalInput) {
    return this.approvalBroker.resolveApproval(input);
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
    this.approvalBroker.clearRun(activeId);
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
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const handle of this.runs.values()) {
      if (handle.status === "running") {
        handle.cancelled = true;
        this.approvalBroker.clearRun(handle.runId);
        this.elicitationBroker.clearRun(handle.runId);
        killProcessGroup(handle.child);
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
    const isTaskRunning = Boolean((activeHandle && activeHandle.status === "running") || this.pipelineBusyTasks.has(key));

    // 1. Handle running task: Steer vs Queue.
    if (isTaskRunning) {
      const wantsSteer = input.dispatch === "steer" && !command;
      if (wantsSteer && activeHandle?.session?.steer && activeHandle.capabilities?.steerMode !== "none") {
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

    // 3. Immediate context compaction: /compact
    if (command === "compact") {
      await appendTaskMessage(base, taskId, {
        role: "user",
        text: input.text.trim(),
        slashCommand: "compact",
      });
      const latestState = readTaskState(base, taskId);
      const summaryLines = latestState.messages
        .slice(-12)
        .map((m) => `- [${m.role}] ${m.text.slice(0, 260).replace(/\s+/g, " ")}`);
      const compacted = `Compacted ${latestState.messages.length} messages at ${new Date().toISOString()}:\n${summaryLines.join("\n")}`;
      await clearTaskProviderSessions(base, taskId, compacted);
      await appendTaskMessage(base, taskId, {
        role: "system",
        text: "上下文已收敛压缩，下一轮将在干净会话中基于紧凑摘要继续。",
      });
      this.emit({ type: "task.updated", root: base, taskId });
      return { kind: "compacted" };
    }

    // 4. Explicit /review slash command
    if (command === "review") {
      await appendTaskMessage(base, taskId, {
        role: "user",
        text: input.text.trim(),
        slashCommand: "review",
      });
      const runId = await this.startRunInternal({
        root: base,
        taskId,
        action: "review",
        dispatchReason: "slash_review",
        userText: rest,
      });
      return { kind: "dispatched", runId };
    }

    // 5. Normal conversational turn or /plan turn.
    const { message: userMsg } = await appendTaskMessage(base, taskId, {
      role: "user",
      text: input.text.trim(),
      mode: effectiveMode,
      attachments: input.attachments,
      mentions: input.mentions,
      slashCommand: command ?? undefined,
      skillName: input.skillName,
    });
    this.emit({ type: "task.updated", root: base, taskId });

    const runId = await this.startRunInternal({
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

    return { kind: "dispatched", runId };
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
    parentRunId?: string;
  }): Promise<string> {
    const base = canonicalRoot(opts.root);
    const harnesses = await this.migrateLegacyReviewerRouting(base);
    const projectMeta = readProjectMeta(base);
    const routing = projectMeta.routing ?? DEFAULT_PROJECT_ROUTING;
    const { codeRoot } = await ensureTaskWorktreeMounted(base, opts.taskId);
    const task = readTaskState(base, opts.taskId);

    const requestedTarget = opts.runnerOverride ?? (
      opts.action === "review" ? routing.reviewer : resolveConversationTarget(harnesses, task.runs)
    );
    // Normalize AGY effort-variant ids and clamp unsupported depths for every route (reviewer,
    // resumed conversation, or explicit override) so the recorded target matches the launched one.
    const target = resolveTargetVariant(requestedTarget, harnesses);

    const targetHarnessInfo = harnesses.find((h) => h.id === target.harness);
    const runId = makeRunId();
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
    const canResume = Boolean(existingCursor?.healthy && existingCursor.sessionId && opts.action !== "review");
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

    // Build focused v7 prompt.
    let prompt = "";
    let codeTreeBefore: string | null = null;
    if (opts.action === "review") {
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
      prompt = buildHealPrompt({
        projectRoot: base,
        codeRoot,
        task,
        checks: task.latestChecks,
        attempt: opts.healAttempt ?? 1,
        handoffMode,
        outputLanguage,
      });
    } else {
      const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: false });
      codeTreeBefore = insp.codeTreeHash;
      prompt = buildTurnPrompt({
        projectRoot: base,
        codeRoot,
        task,
        userText: opts.userText,
        mode: opts.action === "plan" ? "plan" : "auto",
        handoffMode,
        lastSyncedMessageId: canResume ? existingCursor?.lastSyncedMessageId : undefined,
        mentions: opts.mentions,
        attachments: opts.attachments,
        skillName: opts.skillName,
        outputLanguage,
        excludeMessageId: opts.userMessageId,
      });
    }

    // Write bounded handoff snapshot for auditability.
    atomicWriteFile(taskHandoffPath(base, opts.taskId), clipHeadTailUtf8(prompt, 4096, 4096).text);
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

    const isReadOnly = opts.action === "plan" || opts.action === "review";
    const permissionPolicy: RunPermissionPolicy =
      opts.action === "review" ? "active_review" : opts.action === "plan" ? "read_only" : "write";
    const lockMode = opts.action === "review" ? "read" : "write";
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
    const permissionMode: TaskPermissionMode = task.permissionMode ?? "sandbox_auto";
    const taskDir = path.join(base, ".workbench", "tasks", opts.taskId);
    const sandboxWriteRoots = isReadOnly
      ? [taskDir]
      : [codeRoot, taskDir];
    // The outer sandbox also constrains native approval escalations and shared Git metadata.
    // Native Review is strictly read-only with approvalPolicy=never.
    // Plan needs a writable task directory, and write runs need Git metadata protection.
    const nativeReadOnlyReview = driverPlan.capabilities.osSandbox === "native" && opts.action === "review";
    const wantsHubSandbox = !nativeReadOnlyReview && (isReadOnly || permissionMode !== "full_access");
    const sandboxed = wantsHubSandbox
      ? wrapSpawnWithOsSandbox(driverPlan.spawn, {
          readOnly: isReadOnly,
          allowedWriteRoots: sandboxWriteRoots,
          readOnlyRoots: [
            ...(isReadOnly ? [codeRoot] : []),
            ...resolveGitCommonDirs(codeRoot),
          ],
        })
      : { spawn: driverPlan.spawn, wrapped: false };
    if (wantsHubSandbox && !sandboxed.wrapped) {
      lockLease.release();
      throw new WorkbenchError("invalid_transition", "所需系统沙箱不可用，无法安全启动 Agent");
    }
    const spawnSpec = sandboxed.spawn;
    const osSandboxActive = sandboxed.wrapped || driverPlan.capabilities.osSandbox === "native";
    const capabilities: DriverCapabilities = sandboxed.wrapped
      ? { ...driverPlan.capabilities, osSandbox: "hub_wrapped" }
      : driverPlan.capabilities;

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
      waitingApprovalCount: 0,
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

    this.approvalBroker.registerRun({
      runId,
      root: base,
      codeRoot,
      taskId: opts.taskId,
      action: opts.action,
      permissionPolicy,
      permissionMode,
      harness: target.harness,
      osSandboxActive,
    });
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
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      targetModelInfo: targetHarnessInfo?.models.find((m) => m.id === target.model),
      resumedSessionId: canResume ? existingCursor?.sessionId : undefined,
      readOnly: isReadOnly,
      permissionPolicy,
      permissionMode,
      osSandboxActive,
      writableRoots: [taskDir],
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
      onAuthoritativeTotals: (totals) => {
        if (totals.usage) authoritativeUsage = totals.usage;
        if (totals.turnsCount !== undefined) authoritativeTurnsCount = totals.turnsCount;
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
      onApprovalRequest: async (req) => {
        return this.approvalBroker.evaluate(runId, req);
      },
      onElicitationRequest: async (req) => {
        return this.elicitationBroker.request(runId, req);
      },
    });
    handle.session = session;

    // Idle timeout watchdog (paused while waiting for human approval/elicitation).
    let timedOut = false;
    const watchdog = setInterval(() => {
      if (handle.waitingApprovalCount > 0 || handle.waitingElicitationCount > 0) {
        lastActivityAt = Date.now();
        return;
      }
      if (Date.now() - lastActivityAt > DEFAULT_IDLE_TIMEOUT_MS) {
        timedOut = true;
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
        this.approvalBroker.clearRun(runId);
        this.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();

        const endedAt = Date.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        const exitCode = driverResult.exitCode;
        const rateLimited = !handle.cancelled && detectRateLimitOrQuotaError(handle.rawLog, exitCode);
        const succeeded = !handle.cancelled && !timedOut && !spawnErrorMsg && exitCode === 0 && !rateLimited;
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
                  : spawnErrorMsg || driverResult.errorMessage || `进程异常退出（code ${exitCode ?? "?"}）`;

        const costSummary = computeRunCost(authoritativeUsage, modelSpec, billingMode, quotaPool);

        traceCollector.append({
          type: "run.end",
          status,
          exitCode,
          durationMs,
          ...(authoritativeTurnsCount !== undefined ? { turnsCount: authoritativeTurnsCount } : {}),
          ...(authoritativeUsage ? { usage: authoritativeUsage } : {}),
          ...(costSummary ? { cost: costSummary } : {}),
          ...(errorSummary ? { errorSummary } : {}),
        });
        traceCollector.flushSync();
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
          ...(authoritativeUsage ? { tokens: authoritativeUsage.totalTokens, cacheReadTokens: authoritativeUsage.cacheReadTokens } : {}),
          ...(costSummary ? { apiCostUsd: costSummary.apiCostUsd, equivalentCostUsd: costSummary.equivalentCostUsd } : {}),
        });

        const taskKey = this.taskKey(base, opts.taskId);
        this.pipelineBusyTasks.add(taskKey);
        try {
          // Clear active task lock before potential continuation.
          if (this.activeRunByTask.get(taskKey) === runId) {
            this.activeRunByTask.delete(taskKey);
          }

          // Check if code changed & create automatic WIP checkpoint for worktree write turns.
          let codeChanged = false;
          let wipCommitHash: string | undefined;
          let afterCodeTreeHash: string | null = codeTreeBefore;
          if (!isReadOnly) {
            const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: true });
            afterCodeTreeHash = insp.codeTreeHash;
            codeChanged = Boolean(afterCodeTreeHash && afterCodeTreeHash !== codeTreeBefore);
            if (insp.dirty) {
              const wip = await commitTaskWipCheckpoint(base, opts.taskId, opts.action);
              if (wip.committed) {
                codeChanged = true;
                wipCommitHash = wip.commitHash;
              }
            }
          }

          const finalRecord: AgentRunRecord = {
            ...initialRunRecord,
            status,
            endedAt,
            exitCode,
            durationMs,
            ...(handle.effectiveModel ? { effectiveModel: handle.effectiveModel } : {}),
            ...(handle.modelFallback ? { modelFallback: true } : {}),
            ...(capturedSessionId ? { nativeSessionId: capturedSessionId } : {}),
            ...(rateLimited ? { rateLimited: true } : {}),
            ...(errorSummary ? { errorSummary } : {}),
            ...(authoritativeUsage ? { usage: authoritativeUsage, usageSource: "reported" } : {}),
            ...(costSummary ? { cost: costSummary } : {}),
            ...(authoritativeTurnsCount !== undefined ? { turnsCount: authoritativeTurnsCount } : {}),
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
              timedOut,
              spawnErr: spawnErrorMsg,
              exitCode,
              handshakeFailed: driverResult.handshakeFailed,
            })
          ) {
            this.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
            await this.startRunInternal({
              ...opts,
              runnerOverride: target,
              disableRpcStdio: true,
              parentRunId: runId,
            });
            return;
          }

          const finalReply =
            replyParts.join("\n\n").trim() ||
            session.readReplyTail().trim() ||
            (succeeded ? "已完成本轮处理。" : errorSummary || "执行失败。");
          const stepsSummary = summarizeTraceSteps(handle.traceEvents);

          // Persist conversation reply message.
          let latestMessageId: string | undefined;
          if (opts.action === "review" && succeeded) {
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

          // Persist WB-26 provider session cursor on success.
          if (succeeded && capturedSessionId) {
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
            });
          } else if (!succeeded && !handle.cancelled) {
            await updateTaskMeta(base, opts.taskId, {
              attentionReason: errorSummary || "运行失败",
            });
          }

          this.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
          this.emit({ type: "task.updated", root: base, taskId: opts.taskId });

          // L1 background async post-run pipeline (only for successful code-changing turn/heal).
          if (succeeded && (opts.action === "turn" || opts.action === "heal") && codeChanged) {
            const automation = projectMeta.automation ?? DEFAULT_PROJECT_AUTOMATION;
            const autoCheckCmds = (projectMeta.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false);
            let checksPassed = true;

            if (automation.autoCheck && autoCheckCmds.length > 0) {
              const snap = await runTaskChecks(base, opts.taskId, { onlyAutoCheck: true, postSystemMessage: true });
              checksPassed = snap.allPassed;
              this.emit({ type: "task.updated", root: base, taskId: opts.taskId });

              if (!checksPassed) {
                const isInfraFailure = snap.results.some((r) => !r.passed && (r.timedOut || r.exitCode === 127));
                const nextHealAttempt = (opts.healAttempt ?? 0) + 1;
                if (!isInfraFailure && automation.autoHeal && nextHealAttempt <= 2) {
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
                await updateTaskMeta(base, opts.taskId, {
                  attentionReason: isInfraFailure ? "项目检查执行环境异常或超时" : "自动修复已达上限，检查仍未通过",
                });
                this.emit({ type: "task.updated", root: base, taskId: opts.taskId });
              }
            }

            // When checks pass and autoReview is enabled, run the project reviewer ONCE and post to chat.
            // Per product decision: even on `block`, NEVER auto-fix — leave fix decision to the human!
            if (checksPassed && automation.autoReview) {
              await this.startRunInternal({
                root: base,
                taskId: opts.taskId,
                action: "review",
                dispatchReason: "auto_review",
                userText: "",
                parentRunId: runId,
              });
              return;
            }
          }

          // Finally, automatically dequeue and execute the next queued turn if present.
          if (!handle.cancelled) {
            this.pipelineBusyTasks.delete(taskKey);
            await this.drainNextQueuedTurn(base, opts.taskId);
            return;
          }
        } finally {
          this.pipelineBusyTasks.delete(taskKey);
        }
      })
      .catch(async (err) => {
        clearInterval(watchdog);
        this.approvalBroker.clearRun(runId);
        this.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();
        // Reuse the already-canonical base instead of re-resolving it, so a project dir that
        // vanished mid-run cannot turn this error path into an unhandled rejection.
        const activeKey = `${base}::${opts.taskId}`;
        if (this.activeRunByTask.get(activeKey) === runId) {
          this.activeRunByTask.delete(activeKey);
        }
        handle.status = "failed";
        handle.endedAt = Date.now();
        const msg = err instanceof Error ? err.message : String(err);
        await upsertTaskRun(base, opts.taskId, {
          ...initialRunRecord,
          status: "failed",
          endedAt: handle.endedAt,
          errorSummary: msg,
        }).catch(() => {});
        await updateTaskMeta(base, opts.taskId, { attentionReason: msg }).catch(() => {});
        this.emit({ type: "task.updated", root: base, taskId: opts.taskId });
      });

    return runId;
  }

  private async drainNextQueuedTurn(root: string, taskId: string): Promise<void> {
    const { turn } = await dequeueTurn(root, taskId);
    if (!turn) return;
    this.emit({ type: "task.updated", root, taskId });
    await this.dispatchTaskTurn(root, taskId, {
      text: turn.text,
      mode: turn.mode,
      attachments: turn.attachments,
      mentions: turn.mentions,
      runnerOverride: turn.runnerOverride,
      skillName: turn.skillName,
      dispatch: "send",
    });
  }
}
