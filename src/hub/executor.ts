import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { getProjectStatus } from "../core/engine.ts";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type {
  AgentRunRecord,
  ApprovalDecision,
  ElicitationResponsePayload,
  OutputLanguage,
  PendingApprovalItem,
  PendingElicitationItem,
  ProjectThread,
  RequirementDetail,
  RunTraceEvent,
  SteerMode,
} from "../core/types.ts";
import { isSafeText } from "../core/validate.ts";
import {
  ApprovalBroker,
  type ApprovalResolvedPayload,
} from "./approval_broker.ts";
import {
  ElicitationBroker,
  type ElicitationResolvedPayload,
} from "./elicitation_broker.ts";
import { discoverHarnesses, discoverHarnessesQuick, getLocalCatalogFingerprint } from "./discovery.ts";
import type { DriverCapabilities, DriverResolveContext } from "./drivers/types.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry, type RunDriverPlan } from "./drivers/registry.ts";
import type { CustomCommandBuilder, TimeoutReason } from "./harness_cmd.ts";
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
  type RunSteerRecord,
  type StartRunInput,
  type StartThreadRunInput,
  type SteerRunInput,
  type SteerRunOutput,
  type TelemetryOutcomeInput,
} from "./executor/types.ts";

export {
  type RunExecutorEvent,
  type RunSteerRecord,
  type StartRunInput,
  type StartThreadRunInput,
  type SteerRunInput,
  type SteerRunOutput,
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
  private readonly approvalBroker: ApprovalBroker;
  private readonly elicitationBroker: ElicitationBroker;
  private readonly plainTextFallbackHarnesses = new Set<HarnessId>();
  private readonly rpcFallbackHarnesses = new Set<HarnessId>();
  private readonly runDriverRegistry = new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
  private readonly listeners = new Set<(ev: RunExecutorEvent) => void>();
  private readonly cliEntryPath: string;
  private readonly commandBuilder?: CustomCommandBuilder;
  private readonly getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    observability?: HubObservabilityConfig;
  };
  private readonly onTelemetryOutcome?: (outcome: TelemetryOutcomeInput) => void;
  private readonly hasCustomInitialHarnesses: boolean;
  private readonly discoverQuickFn: () => HarnessInfo[];
  private readonly discoverFullFn: (signal?: AbortSignal) => Promise<HarnessInfo[]>;
  private cachedHarnesses: HarnessInfo[] | null = null;
  private lastFullRefreshAt = 0;
  private cachedCatalogFingerprint = "";
  private lastFingerprintCheckAt = 0;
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
  } = {}) {
    this.cliEntryPath = options.cliEntryPath ?? path.resolve(import.meta.dir, "../cli/index.ts");
    this.commandBuilder = options.commandBuilder;
    this.discoverQuickFn = options.discoverQuick ?? (() => discoverHarnessesQuick());
    this.discoverFullFn = options.discoverFull ?? ((signal) => discoverHarnesses({ signal }));
    this.getHubPreferences = options.getHubPreferences;
    this.onTelemetryOutcome = options.onTelemetryOutcome;
    this.hasCustomInitialHarnesses = Boolean(options.initialHarnesses);
    if (options.initialHarnesses) {
      this.cachedHarnesses = options.initialHarnesses;
      this.lastFullRefreshAt = Date.now();
    }
    const syncIdleTimerPause = (runId: string) => {
      const job = this.activeJobs.get(runId);
      if (!job) return;
      const totalWaiting =
        this.approvalBroker.getWaitingApprovalCount(runId) +
        this.elicitationBroker.getWaitingCount(runId);
      if (totalWaiting > 0) {
        job.onPauseIdleTimer?.();
      } else {
        job.onResumeIdleTimer?.();
      }
    };
    this.approvalBroker = new ApprovalBroker({
      onPendingCountChanged: (runId) => {
        syncIdleTimerPause(runId);
      },
      onRequested: (item, waitingApprovalCount) => {
        this.traceCollectors.get(item.runId)?.append({
          type: "approval.requested",
          approvalId: item.approvalId,
          kind: item.kind,
          riskLevel: item.riskLevel,
          toolName: item.toolName,
          summary: item.summary,
          ruleKey: item.ruleKey,
          reason: item.reason,
          ...(item.command ? { command: item.command } : {}),
          ...(item.paths && item.paths.length > 0 ? { paths: item.paths } : {}),
        });
        this.activeJobs
          .get(item.runId)
          ?.onDisplayNote?.(
            `[workbench] ⏸️ 等待人类审批 (${item.toolName}): ${item.summary} — ${item.reason}\n`,
          );
        this.emit({
          type: "agent.approval.requested",
          root: item.root,
          requirementId: item.requirementId,
          ...(item.threadId ? { threadId: item.threadId } : {}),
          runId: item.runId,
          approval: item,
          approvalId: item.approvalId,
          ruleKey: item.ruleKey,
          waitingApprovalCount,
          at: item.requestedAt,
        });
      },
      onResolved: (payload) => {
        this.traceCollectors.get(payload.runId)?.append({
          type: "approval.resolved",
          approvalId: payload.approvalId,
          resolution: payload.resolution,
          source: payload.source,
          ...(payload.decision ? { decision: payload.decision } : {}),
          ruleKey: payload.ruleKey,
          ...(payload.reason ? { reason: payload.reason } : {}),
        });
        const statusNote =
          payload.resolution === "approved_once"
            ? "✅ 人类已允许（仅本次）"
            : payload.resolution === "approved_for_run"
              ? "✅ 人类已允许（本次运行同类放行）"
              : payload.resolution === "denied"
                ? "⛔ 人类已拒绝"
                : "⏹️ 审批已取消";
        this.activeJobs
          .get(payload.runId)
          ?.onDisplayNote?.(
            `[workbench] ${statusNote} [${payload.ruleKey}]${payload.reason ? `：${payload.reason}` : ""}\n`,
          );
        this.emit({
          type: "agent.approval.resolved",
          root: payload.root,
          requirementId: payload.requirementId,
          ...(payload.threadId ? { threadId: payload.threadId } : {}),
          runId: payload.runId,
          approvalId: payload.approvalId,
          ...(payload.decision ? { approvalDecision: payload.decision } : {}),
          approvalResolution: payload.resolution,
          ruleKey: payload.ruleKey,
          ...(payload.reason ? { reason: payload.reason } : {}),
          waitingApprovalCount: payload.waitingApprovalCount,
          at: payload.resolvedAt,
        });
      },
      onPolicyDenied: (ctx, info) => {
        this.traceCollectors.get(ctx.runId)?.append({
          type: "approval.resolved",
          approvalId: `POL-${Date.now()}-${randomUUID().slice(0, 6)}`,
          resolution: "auto_denied",
          source: "policy_l2",
          ruleKey: info.ruleKey,
          reason: info.reason,
        });
        this.activeJobs
          .get(ctx.runId)
          ?.onDisplayNote?.(
            `[workbench] 🛡️ 策略自动拒绝 (${info.toolName}): ${info.summary} — ${info.reason}\n`,
          );
      },
    });
    this.elicitationBroker = new ElicitationBroker({
      onPendingCountChanged: (runId) => {
        syncIdleTimerPause(runId);
      },
      onRequested: (item, waitingElicitationCount) => {
        this.activeJobs
          .get(item.runId)
          ?.onDisplayNote?.(`[workbench] ❓ 等待人类选择：${item.message}\n`);
        this.emit({
          type: "agent.elicitation.requested",
          root: item.root,
          requirementId: item.requirementId,
          ...(item.threadId ? { threadId: item.threadId } : {}),
          runId: item.runId,
          elicitation: item,
          elicitationId: item.elicitationId,
          waitingElicitationCount,
          at: item.requestedAt,
        });
      },
      onResolved: (payload) => {
        const statusNote =
          payload.action === "accept"
            ? "✅ 人类已提交选择"
            : payload.action === "decline"
              ? "⏭️ 人类已跳过选择"
              : "⏹️ 选择提问已取消";
        this.activeJobs
          .get(payload.runId)
          ?.onDisplayNote?.(`[workbench] ${statusNote}\n`);
        this.emit({
          type: "agent.elicitation.resolved",
          root: payload.root,
          requirementId: payload.requirementId,
          ...(payload.threadId ? { threadId: payload.threadId } : {}),
          runId: payload.runId,
          elicitationId: payload.elicitationId,
          elicitationAction: payload.action,
          waitingElicitationCount: payload.waitingCount,
          at: payload.resolvedAt,
        });
      },
    });
  }

  subscribe(fn: (ev: RunExecutorEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: RunExecutorEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Ignore subscriber failures.
      }
    }
  }

  private resolveRunDriver(ctx: DriverResolveContext): RunDriverPlan {
    return this.runDriverRegistry.resolve(ctx);
  }

  private createRunTimeoutController(
    job: ActiveJob,
    idleTimeoutMs: number,
    maxDurationMs: number,
    isFinalized: () => boolean,
  ): {
    resetIdleTimer: () => void;
    pauseIdleTimer: () => void;
    resumeIdleTimer: () => void;
    clearTimers: () => void;
  } {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idlePaused = false;
    let lastActivityAt = Date.now();
    const triggerTimeout = (reason: TimeoutReason) => {
      if (isFinalized() || job.cancelled || job.timedOut) return;
      job.timedOut = true;
      job.timeoutReason = reason;
      this.approvalBroker.clearRun(job.runId, "任务已超时");
      this.elicitationBroker.clearRun(job.runId);
      job.onCancel?.();
      this.killProcessGroup(job);
    };
    const armIdleTimer = (delayMs: number) => {
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (idlePaused || isFinalized() || job.cancelled || job.timedOut) return;
        const elapsed = Date.now() - lastActivityAt;
        const remaining = idleTimeoutMs - elapsed;
        if (remaining > 5) {
          armIdleTimer(remaining);
          return;
        }
        triggerTimeout("idle");
      }, Math.max(1, delayMs));
    };
    const resetIdleTimer = () => {
      if (idlePaused || isFinalized() || job.cancelled || job.timedOut) return;
      lastActivityAt = Date.now();
      if (!idleTimer) {
        armIdleTimer(idleTimeoutMs);
      }
    };
    const pauseIdleTimer = () => {
      idlePaused = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const resumeIdleTimer = () => {
      if (!idlePaused) return;
      idlePaused = false;
      lastActivityAt = Date.now();
      if (!idleTimer) {
        armIdleTimer(idleTimeoutMs);
      }
    };
    armIdleTimer(idleTimeoutMs);
    const maxDurationTimer = setTimeout(() => triggerTimeout("max_duration"), maxDurationMs);
    return {
      resetIdleTimer,
      pauseIdleTimer,
      resumeIdleTimer,
      clearTimers: () => {
        idlePaused = false;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = undefined;
        clearTimeout(maxDurationTimer);
      },
    };
  }

  private dispatchRunSidecars(outcome: TelemetryOutcomeInput): void {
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
      const now = Date.now();
      const expired =
        this.lastFullRefreshAt === 0 || now - this.lastFullRefreshAt > HARNESS_REFRESH_TTL_MS;
      let fpChanged = false;
      if (!expired && now - this.lastFingerprintCheckAt >= 10_000) {
        this.lastFingerprintCheckAt = now;
        fpChanged = getLocalCatalogFingerprint() !== this.cachedCatalogFingerprint;
      }
      if (expired || fpChanged) {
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

  getActiveRuns(
    root?: string,
  ): Array<
    AgentRunRecord & {
      requirementId: string;
      threadId?: string;
      root?: string;
      capabilities: DriverCapabilities;
      waitingApprovalCount?: number;
    }
  > {
    const out: Array<
      AgentRunRecord & {
        requirementId: string;
        threadId?: string;
        root?: string;
        capabilities: DriverCapabilities;
        waitingApprovalCount?: number;
      }
    > = [];
    let normalizedRoot = root;
    if (root) {
      try {
        normalizedRoot = canonicalRoot(root);
      } catch {
        // Keep raw root when directory is missing or inaccessible so read queries never throw.
      }
    }
    for (const job of this.activeJobs.values()) {
      if (normalizedRoot && job.root !== normalizedRoot) continue;
      const liveMetrics = this.traceCollectors.get(job.runId)?.snapshotMetrics();
      out.push({
        id: job.runId,
        requirementId: job.requirementId,
        ...(job.threadId ? { threadId: job.threadId } : {}),
        root: job.root,
        capabilities: job.capabilities,
        waitingApprovalCount: this.approvalBroker.getWaitingApprovalCount(job.runId),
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

  listPendingApprovals(filter?: { root?: string; runId?: string }): PendingApprovalItem[] {
    return this.approvalBroker.listPendingApprovals(filter);
  }

  resolveRunApproval(input: {
    runId: string;
    approvalId: string;
    decision: ApprovalDecision;
    reason?: string;
    root?: string;
  }): ApprovalResolvedPayload {
    return this.approvalBroker.resolveApproval(input);
  }

  getWaitingApprovalCount(runId: string): number {
    return this.approvalBroker.getWaitingApprovalCount(runId);
  }

  listPendingElicitations(filter?: { root?: string; runId?: string }): PendingElicitationItem[] {
    return this.elicitationBroker.listPending(filter);
  }

  resolveRunElicitation(input: {
    runId: string;
    elicitationId: string;
    response: ElicitationResponsePayload;
    root?: string;
  }): ElicitationResolvedPayload {
    return this.elicitationBroker.resolve(input);
  }

  getWaitingApprovalCountByRoot(root: string): number {
    return this.approvalBroker.getWaitingApprovalCountByRoot(root);
  }

  private getHost(): ExecutorHost {
    return {
      activeJobs: this.activeJobs,
      startingThreads: this.startingThreads,
      runLogs: this.runLogs,
      traceCollectors: this.traceCollectors,
      approvalBroker: this.approvalBroker,
      elicitationBroker: this.elicitationBroker,
      plainTextFallbackHarnesses: this.plainTextFallbackHarnesses,
      rpcFallbackHarnesses: this.rpcFallbackHarnesses,
      cliEntryPath: this.cliEntryPath,
      commandBuilder: this.commandBuilder,
      getHubPreferences: this.getHubPreferences,
      emit: (ev) => this.emit(ev),
      resolveRunDriver: (ctx) => this.resolveRunDriver(ctx),
      createRunTimeoutController: (job, idleTimeoutMs, maxDurationMs, isFinalized) =>
        this.createRunTimeoutController(job, idleTimeoutMs, maxDurationMs, isFinalized),
      dispatchRunSidecars: (outcome) => this.dispatchRunSidecars(outcome),
      getHarnesses: (forceRefresh, quickOnly) => this.getHarnesses(forceRefresh, quickOnly),
      resolveProjectRouting: (projectRoot) => this.resolveProjectRouting(projectRoot),
      getActiveRuns: (root) => this.getActiveRuns(root),
      killProcessGroup: (job) => this.killProcessGroup(job),
      startRun: (input) => this.startRun(input),
      startThreadRun: (input) => this.startThreadRun(input),
    };
  }

  async startRun(
    input: StartRunInput,
  ): Promise<{ run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget; capabilities: DriverCapabilities }> {
    return executeRequirementRun(this.getHost(), input);
  }

  /**
   * Starts a strictly read-only project-scoped thread turn.
   * Never acquires a `codeRoot` write lock and runs concurrently with requirement tasks.
   */
  async startThreadRun(
    input: StartThreadRunInput,
  ): Promise<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget; capabilities: DriverCapabilities }> {
    return executeThreadRun(this.getHost(), input);
  }

  async steerRun(input: SteerRunInput): Promise<SteerRunOutput> {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || !isSafeText(text, 8000)) {
      throw new WorkbenchError("invalid_input", "运行中引导内容不能为空或超过长度上限");
    }
    const base = canonicalRoot(input.root);
    const job = this.activeJobs.get(input.runId);
    if (!job) {
      throw new WorkbenchError("revision_conflict", "当前任务已结束，本次引导未注入；草稿已保留", {
        reason: "not_running",
        messageKey: "steer.errNotRunning",
        runId: input.runId,
      });
    }
    if (job.root !== base) {
      throw new WorkbenchError("not_found", `未找到属于当前项目的运行任务: ${input.runId}`, {
        runId: input.runId,
      });
    }
    if (input.threadId !== undefined && job.threadId !== input.threadId) {
      throw new WorkbenchError("not_found", `未找到属于当前话题的运行任务: ${input.runId}`, {
        runId: input.runId,
        threadId: input.threadId,
      });
    }
    if (input.requirementId !== undefined && job.requirementId !== input.requirementId) {
      throw new WorkbenchError("not_found", `未找到属于当前需求的运行任务: ${input.runId}`, {
        runId: input.runId,
        requirementId: input.requirementId,
      });
    }
    if (job.cancelled || job.timedOut) {
      throw new WorkbenchError("revision_conflict", "当前任务已结束，本次引导未注入；草稿已保留", {
        reason: "not_running",
        messageKey: "steer.errNotRunning",
        runId: input.runId,
      });
    }
    if (job.capabilities.steerMode === "none" || !job.onSteer) {
      throw new WorkbenchError("capability_unsupported", "当前运行模式不支持运行中引导", {
        reason: "unsupported",
        messageKey: "steer.errUnsupported",
        steerMode: job.capabilities.steerMode,
        runId: input.runId,
      });
    }

    const steerId = `STR-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const res = await job.onSteer({ text, steerId });
    if (!res.accepted) {
      const reason = res.reason ?? "turn_completed";
      if (reason === "unsupported") {
        throw new WorkbenchError("capability_unsupported", "当前运行模式不支持运行中引导", {
          reason,
          messageKey: "steer.errUnsupported",
          ...(res.detail ? { detail: res.detail } : {}),
          runId: input.runId,
        });
      }
      const message =
        reason === "initializing"
          ? "Agent 正在初始化连接，本次引导未注入；草稿已保留"
          : reason === "turn_completed"
            ? "当前回合刚刚结束，本次引导未注入；草稿已保留"
            : "当前任务已结束，本次引导未注入；草稿已保留";
      const messageKey =
        reason === "initializing"
          ? "steer.errInitializing"
          : reason === "turn_completed"
            ? "steer.errTurnCompleted"
            : "steer.errNotRunning";
      throw new WorkbenchError("revision_conflict", message, {
        reason,
        messageKey,
        ...(res.detail ? { detail: res.detail } : {}),
        runId: input.runId,
      });
    }

    const mode = (
      res.mode === "native_mid_turn" || res.mode === "cancel_and_continue"
        ? res.mode
        : job.capabilities.steerMode
    ) as Exclude<SteerMode, "none">;
    const turnIndex = Math.max(1, res.turnIndex ?? 1);
    const at = Date.now();

    job.onActivity?.();
    job.steers.push({ steerId, text, mode, turnIndex, at });
    this.traceCollectors.get(input.runId)?.append({
      type: "user.steer",
      steerId,
      text,
      mode,
      turnIndex,
    });
    job.onDisplayNote?.(`[workbench] 🎯 运行中引导 (${mode}): ${text}\n`);
    this.emit({
      type: "agent.run.steered",
      root: job.root,
      requirementId: job.requirementId,
      ...(job.threadId ? { threadId: job.threadId } : {}),
      runId: job.runId,
      steerId,
      steerText: text,
      steerMode: mode,
      turnIndex,
      at,
    });

    return {
      accepted: true,
      runId: job.runId,
      steerId,
      mode,
      turnIndex,
      at,
    };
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
    this.approvalBroker.clearRun(runId, "任务已取消");
    this.elicitationBroker.clearRun(runId);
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
    this.approvalBroker.clearAll("工作台服务已停止");
    this.elicitationBroker.clearAll();
    for (const job of this.activeJobs.values()) {
      job.cancelled = true;
      this.killProcessGroup(job);
    }
  }
}
