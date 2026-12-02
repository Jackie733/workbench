import type { ChildProcess } from "node:child_process";
import * as path from "node:path";
import { getProjectStatus } from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import type {
  AgentAction,
  AgentRunRecord,
  OutputLanguage,
  ProjectThread,
  RequirementDetail,
  RunTraceEvent,
} from "../core/types.ts";
import { discoverHarnesses, discoverHarnessesQuick, getLocalCatalogFingerprint } from "./discovery.ts";
import type { CustomCommandBuilder, TimeoutReason } from "./harness_cmd.ts";
import { appendRunLedger, type RunLedgerEntry } from "./ledger.ts";
import { normalizeRoutingConfig } from "./routing.ts";
import { recordModelRunOutcome } from "./telemetry.ts";
import { RunTraceCollector } from "./trace_collector.ts";
import type { HarnessId, HarnessInfo, HubObservabilityConfig, ModelTarget, RoutingConfig } from "./types.ts";
import { recoverOrphanedRunsInRoots } from "./executor/orphan_recovery.ts";
import { executeRequirementRun } from "./executor/requirement_run.ts";
import { executeThreadRun } from "./executor/thread_run.ts";
import {
  type ActiveJob,
  type ExecutorHost,
  type RunExecutorEvent,
  type StartRunInput,
  type StartThreadRunInput,
  type TelemetryOutcomeInput,
} from "./executor/types.ts";

export {
  type RunExecutorEvent,
  type StartRunInput,
  type StartThreadRunInput,
  type TelemetryOutcomeInput,
} from "./executor/types.ts";
export { buildExecutionPrompt, buildProjectThreadPrompt } from "./prompt.ts";
export {
  buildHarnessCommand,
  buildHarnessIsolationEnv,
  buildOpencodeNonInteractiveConfig,
  HARNESS_ISOLATION_MATRIX,
  resolveRunTimeouts,
  type BuiltCommand,
  type CustomCommandBuilder,
  type TimeoutReason,
} from "./harness_cmd.ts";

export class HubExecutor {
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly startingThreads = new Set<string>();
  private readonly runLogs = new Map<string, string>();
  private readonly traceCollectors = new Map<string, RunTraceCollector>();
  private readonly plainTextFallbackHarnesses = new Set<HarnessId>();
  private readonly rpcFallbackHarnesses = new Set<HarnessId>();
  private readonly listeners = new Set<(ev: RunExecutorEvent) => void>();
  private readonly runAdmissionGuards = new Set<() => void>();
  private pendingRunStarts = 0;
  private readonly cliEntryPath: string;
  private readonly commandBuilder?: CustomCommandBuilder;
  private readonly getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    observability?: HubObservabilityConfig;
  };
  private readonly onTelemetryOutcome?: (outcome: TelemetryOutcomeInput) => void;
  private readonly onLedgerEntry?: (entry: RunLedgerEntry) => void;
  private readonly nodeId?: string;
  private readonly hasCustomInitialHarnesses: boolean;
  private readonly discoverQuickFn: () => HarnessInfo[];
  private readonly discoverFullFn: (signal?: AbortSignal) => Promise<HarnessInfo[]>;
  private cachedHarnesses: HarnessInfo[] | null = null;
  private lastFullRefreshAt = 0;
  private cachedCatalogFingerprint = "";
  private inFlightRefresh: Promise<HarnessInfo[]> | null = null;
  private refreshAbortController: AbortController | null = null;

  constructor(options: {
    cliEntryPath?: string;
    commandBuilder?: CustomCommandBuilder;
    initialHarnesses?: HarnessInfo[];
    discoverQuick?: () => HarnessInfo[];
    discoverFull?: (signal?: AbortSignal) => Promise<HarnessInfo[]>;
    getHubPreferences?: () => {
      outputLanguage?: OutputLanguage;
      observability?: HubObservabilityConfig;
    };
    onTelemetryOutcome?: (outcome: TelemetryOutcomeInput) => void;
    onLedgerEntry?: (entry: RunLedgerEntry) => void;
    nodeId?: string;
  } = {}) {
    this.cliEntryPath = options.cliEntryPath ?? path.resolve(import.meta.dir, "../cli/index.ts");
    this.commandBuilder = options.commandBuilder;
    this.discoverQuickFn = options.discoverQuick ?? (() => discoverHarnessesQuick());
    this.discoverFullFn = options.discoverFull ?? ((signal) => discoverHarnesses({ signal }));
    this.getHubPreferences = options.getHubPreferences;
    this.onTelemetryOutcome = options.onTelemetryOutcome;
    this.onLedgerEntry = options.onLedgerEntry;
    this.nodeId = options.nodeId;
    this.hasCustomInitialHarnesses = Boolean(options.initialHarnesses);
    if (options.initialHarnesses) {
      this.cachedHarnesses = options.initialHarnesses;
      this.lastFullRefreshAt = Date.now();
    }
  }

  subscribe(fn: (ev: RunExecutorEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  addRunAdmissionGuard(guard: () => void): () => void {
    this.runAdmissionGuards.add(guard);
    return () => this.runAdmissionGuards.delete(guard);
  }

  getPendingRunCount(): number { return this.pendingRunStarts; }

  private emit(ev: RunExecutorEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Ignore subscriber failures.
      }
    }
  }

  private resolveSpawnCommand(opts: {
    target: ModelTarget;
    action: AgentAction;
    structuredJsonEnabled: boolean;
    disableRpcStdio?: boolean;
    resumedSessionId?: string;
    targetHarnessInfo?: HarnessInfo;
    built: { command: string; args: string[]; displayCommand: string };
  }): {
    useOpencodeAcp: boolean;
    useCodexAppServer: boolean;
    useRpcStdio: boolean;
    spawnCommand: string;
    spawnArgs: string[];
    displayCommand: string;
  } {
    const rpcStdioAllowed =
      opts.structuredJsonEnabled &&
      !opts.disableRpcStdio &&
      !this.rpcFallbackHarnesses.has(opts.target.harness) &&
      !this.commandBuilder;
    const useOpencodeAcp = opts.target.harness === "opencode" && opts.action === "ask" && rpcStdioAllowed;
    const useCodexAppServer = opts.target.harness === "codex" && opts.action === "ask" && rpcStdioAllowed;
    const useRpcStdio = useOpencodeAcp || useCodexAppServer;
    const opencodeBin = opts.targetHarnessInfo?.executable || "opencode";
    const codexBin = opts.targetHarnessInfo?.executable || "codex";
    const spawnCommand = useOpencodeAcp
      ? opencodeBin
      : useCodexAppServer
        ? codexBin
        : opts.built.command;
    const spawnArgs = useOpencodeAcp
      ? ["acp"]
      : useCodexAppServer
        ? ["app-server", "--stdio"]
        : opts.built.args;
    const displayCommand = useOpencodeAcp
      ? `${opencodeBin} acp --model ${opts.target.model}${opts.resumedSessionId ? ` --resume ${opts.resumedSessionId}` : ""}`
      : useCodexAppServer
        ? `${codexBin} app-server --stdio --model ${opts.target.model}${opts.resumedSessionId ? ` --resume ${opts.resumedSessionId}` : ""}`
        : opts.built.displayCommand;
    return {
      useOpencodeAcp,
      useCodexAppServer,
      useRpcStdio,
      spawnCommand,
      spawnArgs,
      displayCommand,
    };
  }

  private createRunTimeoutController(
    job: ActiveJob,
    idleTimeoutMs: number,
    maxDurationMs: number,
    isFinalized: () => boolean,
  ): {
    resetIdleTimer: () => void;
    clearTimers: () => void;
  } {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const triggerTimeout = (reason: TimeoutReason) => {
      if (isFinalized() || job.cancelled || job.timedOut) return;
      job.timedOut = true;
      job.timeoutReason = reason;
      job.onCancel?.();
      this.killProcessGroup(job);
    };
    const resetIdleTimer = () => {
      if (isFinalized() || job.cancelled || job.timedOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout("idle"), idleTimeoutMs);
    };
    resetIdleTimer();
    const maxDurationTimer = setTimeout(() => triggerTimeout("max_duration"), maxDurationMs);
    return {
      resetIdleTimer,
      clearTimers: () => {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(maxDurationTimer);
      },
    };
  }

  private dispatchRunSidecars(outcome: TelemetryOutcomeInput, ledgerEntry: RunLedgerEntry): void {
    queueMicrotask(() => {
      try {
        if (this.onTelemetryOutcome) {
          this.onTelemetryOutcome(outcome);
        } else {
          recordModelRunOutcome(outcome);
        }
      } catch {
        // Sidecar telemetry must never crash executor.
      }
      try {
        if (this.onLedgerEntry) {
          this.onLedgerEntry(ledgerEntry);
        } else if (!this.nodeId) {
          appendRunLedger(ledgerEntry);
        }
      } catch {
        // Sidecar ledger must never crash executor.
      }
    });
  }

  private harnessesSignature(list: HarnessInfo[] | null): string {
    if (!list) return "";
    return list
      .map(
        (h) =>
          `${h.id}:${h.installed}:${h.defaultModel ?? ""}:${h.note ?? ""}:${h.models
            .map(
              (m) =>
                `${m.id}@${m.source}@${m.tier}@${m.label ?? ""}@${m.defaultEffort ?? ""}@${m.supportedEfforts?.join(",") ?? ""}`,
            )
            .join("|")}`,
      )
      .join(";");
  }

  private runFullHarnessRefresh(): Promise<HarnessInfo[]> {
    if (this.inFlightRefresh) return this.inFlightRefresh;
    const prevSig = this.harnessesSignature(this.cachedHarnesses);
    const ac = new AbortController();
    this.refreshAbortController = ac;
    this.inFlightRefresh = this.discoverFullFn(ac.signal)
      .then((full) => {
        if (ac.signal.aborted) {
          return this.cachedHarnesses ?? full;
        }
        const now = Date.now();
        this.cachedHarnesses = full;
        this.lastFullRefreshAt = now;
        this.cachedCatalogFingerprint = getLocalCatalogFingerprint();
        if (this.harnessesSignature(full) !== prevSig) {
          this.emit({
            type: "hub.updated",
            reason: "harnesses.refreshed",
            root: "",
            requirementId: "",
            runId: "",
            at: now,
          });
        }
        return full;
      })
      .finally(() => {
        if (this.refreshAbortController === ac) {
          this.refreshAbortController = null;
        }
        this.inFlightRefresh = null;
      });
    return this.inFlightRefresh;
  }

  async getHarnesses(forceRefresh = false, quickOnly = false): Promise<HarnessInfo[]> {
    const HARNESS_REFRESH_TTL_MS = 30 * 60_000;
    if (forceRefresh) {
      return this.runFullHarnessRefresh();
    }
    if (!this.cachedHarnesses) {
      this.cachedHarnesses = this.discoverQuickFn();
      this.cachedCatalogFingerprint = getLocalCatalogFingerprint();
      if (!quickOnly && !this.hasCustomInitialHarnesses) {
        void this.runFullHarnessRefresh().catch(() => {});
      }
      return this.cachedHarnesses;
    }
    if (!quickOnly && !this.hasCustomInitialHarnesses) {
      const currentFp = getLocalCatalogFingerprint();
      const expired =
        this.lastFullRefreshAt === 0 || Date.now() - this.lastFullRefreshAt > HARNESS_REFRESH_TTL_MS;
      if (expired || currentFp !== this.cachedCatalogFingerprint) {
        void this.runFullHarnessRefresh().catch(() => {});
      }
    }
    return this.cachedHarnesses;
  }

  /**
   * Strict project-scoped routing resolution (Zero Global Fallback).
   * Runtime reads ONLY `.workbench/project.json`'s `routing` field.
   */
  private resolveProjectRouting(projectRoot: string): RoutingConfig {
    const status = getProjectStatus(projectRoot);
    if (!status.initialized || !status.project) {
      throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，请先执行初始化");
    }
    if (!status.project.routing) {
      throw new WorkbenchError(
        "invalid_input",
        "项目尚未配置模型路由（.workbench/project.json 缺少 routing），请在项目路由设置中保存配置",
      );
    }
    return normalizeRoutingConfig(status.project.routing);
  }

  getActiveRuns(root?: string): Array<AgentRunRecord & { requirementId: string; threadId?: string; root?: string }> {
    const out: Array<AgentRunRecord & { requirementId: string; threadId?: string; root?: string }> = [];
    for (const job of this.activeJobs.values()) {
      if (root && job.root !== root) continue;
      const liveMetrics = this.traceCollectors.get(job.runId)?.snapshotMetrics();
      out.push({
        id: job.runId,
        requirementId: job.requirementId,
        ...(job.threadId ? { threadId: job.threadId } : {}),
        root: job.root,
        action: job.action,
        harness: job.target.harness,
        model: job.target.model,
        ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
        ...(job.modelFallback ? { modelFallback: true } : {}),
        ...(job.target.reasoningEffort ? { reasoningEffort: job.target.reasoningEffort } : {}),
        quotaPool: job.quotaPool,
        billingMode: job.billingMode,
        dispatchReason: job.dispatchReason,
        handoffMode: job.handoffMode,
        ...(job.parentRunId ? { parentRunId: job.parentRunId } : {}),
        contextWindow: job.contextWindow,
        tracePath: job.tracePath,
        contextPath: job.contextPath,
        ...(liveMetrics ?? {}),
        status: "running",
        startedAt: job.startedAt,
        endedAt: null,
        exitCode: null,
        durationMs: Date.now() - job.startedAt,
        logPath: `runs/run-${job.runId}.log`,
      });
    }
    return out;
  }

  getLiveLog(runId: string): string | null {
    return this.runLogs.get(runId) ?? null;
  }

  getLiveTrace(
    runId: string,
    afterSeq = 0,
    limit = 2000,
  ): { events: RunTraceEvent[]; nextSeq: number; totalEvents: number; hasMore: boolean } | null {
    const collector = this.traceCollectors.get(runId);
    if (!collector) return null;
    return collector.getEvents(afterSeq, limit);
  }

  private getHost(): ExecutorHost {
    return {
      activeJobs: this.activeJobs,
      startingThreads: this.startingThreads,
      runLogs: this.runLogs,
      traceCollectors: this.traceCollectors,
      plainTextFallbackHarnesses: this.plainTextFallbackHarnesses,
      rpcFallbackHarnesses: this.rpcFallbackHarnesses,
      cliEntryPath: this.cliEntryPath,
      commandBuilder: this.commandBuilder,
      getHubPreferences: this.getHubPreferences,
      nodeId: this.nodeId,
      emit: (ev) => this.emit(ev),
      resolveSpawnCommand: (opts) => this.resolveSpawnCommand(opts),
      createRunTimeoutController: (job, idleTimeoutMs, maxDurationMs, isFinalized) =>
        this.createRunTimeoutController(job, idleTimeoutMs, maxDurationMs, isFinalized),
      dispatchRunSidecars: (outcome, ledgerEntry) => this.dispatchRunSidecars(outcome, ledgerEntry),
      getHarnesses: (forceRefresh, quickOnly) => this.getHarnesses(forceRefresh, quickOnly),
      resolveProjectRouting: (projectRoot) => this.resolveProjectRouting(projectRoot),
      getActiveRuns: (root) => this.getActiveRuns(root),
      killProcessGroup: (job) => this.killProcessGroup(job),
      startRun: (input) => this.startRun(input),
      startThreadRun: (input) => this.startThreadRun(input),
    };
  }

  async startRun(input: StartRunInput): Promise<{ run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget }> {
    for (const guard of this.runAdmissionGuards) guard();
    this.pendingRunStarts++;
    try { return await executeRequirementRun(this.getHost(), input); }
    finally { this.pendingRunStarts--; }
  }

  /**
   * Starts a strictly read-only project-scoped thread turn.
   * Never acquires a `codeRoot` write lock and runs concurrently with requirement tasks.
   */
  async startThreadRun(
    input: StartThreadRunInput,
  ): Promise<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget }> {
    for (const guard of this.runAdmissionGuards) guard();
    this.pendingRunStarts++;
    try { return await executeThreadRun(this.getHost(), input); }
    finally { this.pendingRunStarts--; }
  }

  private killProcessGroup(job: ActiveJob): void {
    try {
      job.child.stdout?.destroy();
      job.child.stderr?.destroy();
    } catch {
      // Ignore stream destroy errors.
    }
    try {
      if (process.platform !== "win32" && job.child.pid) {
        process.kill(-job.child.pid, "SIGTERM");
      } else {
        job.child.kill("SIGTERM");
      }
    } catch {
      // Ignore already exited process.
    }
    job.killTimer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && job.child.pid) {
          process.kill(-job.child.pid, "SIGKILL");
        } else {
          job.child.kill("SIGKILL");
        }
      } catch {
        // Already gone.
      }
    }, 150);
    job.killTimer.unref?.();
  }

  cancelRun(runId: string): boolean {
    const job = this.activeJobs.get(runId);
    if (!job) return false;
    job.cancelled = true;
    job.onCancel?.();
    this.killProcessGroup(job);
    return true;
  }


  async recoverOrphanedRuns(roots: string[]): Promise<Array<{ root: string; requirementId: string; runId: string }>> {
    return recoverOrphanedRunsInRoots(this.getHost(), roots);
  }

  stopAllRuns(): void {
    this.refreshAbortController?.abort();
    this.refreshAbortController = null;
    for (const job of this.activeJobs.values()) {
      job.cancelled = true;
      this.killProcessGroup(job);
    }
  }
}
