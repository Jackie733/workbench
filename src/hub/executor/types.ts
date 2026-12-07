import { type ChildProcess } from "node:child_process";
import { type CodeRootLockLease } from "../../core/code_lock.ts";
import {
  type AgentAction,
  type AgentRunRecord,
  type ApprovalDecision,
  type ApprovalResolutionStatus,
  type ElicitationAction,
  type OutputLanguage,
  type PendingApprovalItem,
  type PendingElicitationItem,
  type ProjectThread,
  type RequirementDetail,
  type HumanAttention,
  type RunBillingMode,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTraceEvent,
  type SteerMode,
} from "../../core/types.ts";
import type { ApprovalBroker } from "../approval_broker.ts";
import type { ElicitationBroker } from "../elicitation_broker.ts";
import { type CustomCommandBuilder, type TimeoutReason } from "../harness_cmd.ts";
import type { DriverCapabilities, DriverResolveContext, RunDriverId, SteerResult } from "../drivers/types.ts";
import type { RunDriverPlan } from "../drivers/registry.ts";
import { recordModelRunOutcome } from "../telemetry.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessId, HarnessInfo, HubObservabilityConfig, ModelTarget, RoutingConfig } from "../types.ts";

export interface RunSteerRecord {
  steerId: string;
  text: string;
  mode: Exclude<SteerMode, "none">;
  turnIndex: number;
  at: number;
}

export interface SteerRunInput {
  root: string;
  runId: string;
  requirementId?: string;
  threadId?: string;
  text: string;
}

export interface SteerRunOutput {
  accepted: true;
  runId: string;
  steerId: string;
  mode: Exclude<SteerMode, "none">;
  turnIndex: number;
  at: number;
}

export interface RunExecutorEvent {
  type:
    | "agent.run.started"
    | "agent.run.output"
    | "agent.run.delta"
    | "agent.run.event"
    | "agent.run.steered"
    | "agent.approval.requested"
    | "agent.approval.resolved"
    | "agent.elicitation.requested"
    | "agent.elicitation.resolved"
    | "agent.run.metrics"
    | "agent.run.finished"
    | "requirement.attention"
    | "workbench.updated"
    | "hub.updated";
  root: string;
  requirementId: string;
  threadId?: string;
  runId: string;
  title?: string;
  attention?: HumanAttention;
  reason?: string;
  action?: AgentAction;
  harness?: string;
  model?: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
  quotaPool?: string;
  billingMode?: RunBillingMode;
  dispatchReason?: RunDispatchReason;
  handoffMode?: RunHandoffMode;
  parentRunId?: string;
  contextWindow?: number;
  tracePath?: string;
  contextPath?: string;
  /** 仅 `agent.run.started` 填充：本轮运行驱动的基础能力说明。 */
  capabilities?: DriverCapabilities;
  effectiveModel?: string;
  modelFallback?: boolean;
  chunk?: string;
  channel?: "text" | "thinking";
  delta?: string;
  event?: RunTraceEvent;
  steerId?: string;
  steerText?: string;
  steerMode?: Exclude<SteerMode, "none">;
  turnIndex?: number;
  approval?: PendingApprovalItem;
  approvalId?: string;
  approvalDecision?: ApprovalDecision;
  approvalResolution?: ApprovalResolutionStatus;
  ruleKey?: string;
  waitingApprovalCount?: number;
  elicitation?: PendingElicitationItem;
  elicitationId?: string;
  elicitationAction?: ElicitationAction;
  waitingElicitationCount?: number;
  metrics?: Partial<AgentRunRecord>;
  status?: AgentRunRecord["status"];
  rateLimited?: boolean;
  errorSummary?: string;
  exitCode?: number | null;
  durationMs?: number;
  at: number;
}

export interface StartRunInput {
  root: string;
  requirementId: string;
  action: AgentAction;
  harness?: string;
  model?: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
  message?: string;
  anchor?: string;
  anchorIds?: string[];
  adoptDiscussionId?: string;
  mode?: "ask" | "refine";
  useFallback?: boolean;
  autoFallbackAttempt?: number;
  failedTargets?: string[];
  failedQuotaPools?: string[];
  autoHealAttempt?: number;
  /** Tracks the bounded 1-round automatic `block -> fix -> verify -> re-review` cycle (0 or 1). */
  reviewFixCycle?: number;
  /** Tracks the bounded 1-round automatic design review (block) -> design revise cycle (0 or 1). */
  designReviseCycle?: number;
  forcePlainText?: boolean;
  disableRpcStdio?: boolean;
  forceFreshSession?: boolean;
  isInternalRetry?: boolean;
  reviewFormatRescue?: { sessionId: string; harness: HarnessId; model: string; reasoningEffort?: ModelTarget["reasoningEffort"] };
  dispatchReasonOverride?: RunDispatchReason;
  isAutoReview?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  resolveConflict?: boolean;
  /** Review execution tier selected by diff risk assessment (static_fast = 1-turn inlined diff, active_full = full active verification). */
  reviewMode?: "static_fast" | "active_full";
  /**
   * In-memory only: start signature of the whole automatic continuation chain.
   * Absent on user-initiated runs; never persisted or exposed over HTTP/MCP.
   */
  attentionChainStartSignature?: string | null;
}

export interface StartThreadRunInput {
  root: string;
  threadId: string;
  message: string;
  focusedReqId?: string;
  /** 用户在消息中通过 @REQ-xxx 显式引用的需求列表。 */
  referencedReqIds?: string[];
  anchor?: string;
  /** 本轮待认领的暂存附件 ID；首轮发送时由 appendThreadMessage 认领落盘。 */
  attachmentIds?: string[];
  /** 内部重试时透传已落盘的本轮用户消息 ID，避免重复认领暂存区或丢失附件上下文。 */
  retryMessageId?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
  forceFreshSession?: boolean;
  useFallback?: boolean;
  autoFallbackAttempt?: number;
  failedTargets?: string[];
  failedQuotaPools?: string[];
  forcePlainText?: boolean;
  disableRpcStdio?: boolean;
  isInternalRetry?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface ActiveJob {
  runId: string;
  root: string;
  requirementId: string;
  threadId?: string;
  action: AgentAction;
  target: ModelTarget;
  driverId: RunDriverId;
  capabilities: DriverCapabilities;
  effectiveModel?: string;
  modelFallback?: boolean;
  quotaPool: string;
  billingMode: RunBillingMode;
  dispatchReason: RunDispatchReason;
  handoffMode: RunHandoffMode;
  parentRunId?: string;
  resumedSessionId?: string;
  contextWindow?: number;
  tracePath: string;
  contextPath: string;
  child: ChildProcess;
  startedAt: number;
  cancelled: boolean;
  timedOut: boolean;
  timeoutReason: TimeoutReason | null;
  killTimer?: ReturnType<typeof setTimeout>;
  lockLease?: CodeRootLockLease;
  /** Attention signature at the start of this automatic chain (in-memory). */
  attentionBeforeSignature?: string | null;
  steers: RunSteerRecord[];
  onCancel?: () => void;
  onSteer?: (input: { text: string; steerId: string }) => Promise<SteerResult>;
  onActivity?: () => void;
  onPauseIdleTimer?: () => void;
  onResumeIdleTimer?: () => void;
  onDisplayNote?: (line: string) => void;
}

export const ORPHAN_LEGACY_GRACE_MS = 5_000;
export const MAX_AUTO_HEAL_ATTEMPTS = 2;
export const MAX_AUTO_FALLBACK_ATTEMPTS = 3;
export const MAX_RESUME_CONTEXT_TOKENS = 100_000;
/** Action-aware native resume context ceilings to prevent bloated sessions from multiplying per-turn token cost. */
export const MAX_RESUME_CONTEXT_TOKENS_BY_ACTION: Readonly<Record<AgentAction, number>> = {
  ask: 80_000,
  design: 60_000,
  implement: 80_000,
  fix: 60_000,
  review: 60_000,
};
export const globalActiveRunIds = new Set<string>();

export type TelemetryOutcomeInput = Parameters<typeof recordModelRunOutcome>[0];

export interface ExecutorHost {
  readonly activeJobs: Map<string, ActiveJob>;
  readonly startingThreads: Set<string>;
  readonly runLogs: Map<string, string>;
  readonly traceCollectors: Map<string, RunTraceCollector>;
  readonly approvalBroker: ApprovalBroker;
  readonly elicitationBroker: ElicitationBroker;
  readonly plainTextFallbackHarnesses: Set<HarnessId>;
  readonly rpcFallbackHarnesses: Set<HarnessId>;
  readonly cliEntryPath: string;
  readonly commandBuilder?: CustomCommandBuilder;
  readonly getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    observability?: HubObservabilityConfig;
  };
  emit(ev: RunExecutorEvent): void;
  resolveRunDriver(ctx: DriverResolveContext): RunDriverPlan;
  createRunTimeoutController(
    job: ActiveJob,
    idleTimeoutMs: number,
    maxDurationMs: number,
    isFinalized: () => boolean,
  ): {
    resetIdleTimer: () => void;
    pauseIdleTimer: () => void;
    resumeIdleTimer: () => void;
    clearTimers: () => void;
  };
  dispatchRunSidecars(outcome: TelemetryOutcomeInput): void;
  getHarnesses(forceRefresh?: boolean, quickOnly?: boolean): Promise<HarnessInfo[]>;
  resolveProjectRouting(projectRoot: string): RoutingConfig;
  getActiveRuns(root?: string): Array<
    AgentRunRecord & {
      requirementId: string;
      threadId?: string;
      root?: string;
      capabilities: DriverCapabilities;
      waitingApprovalCount?: number;
    }
  >;
  killProcessGroup(job: ActiveJob): void;
  startRun(input: StartRunInput): Promise<{ run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget; capabilities: DriverCapabilities }>;
  startThreadRun(input: StartThreadRunInput): Promise<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget; capabilities: DriverCapabilities }>;
}
