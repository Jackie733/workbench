export const AGENT_ACTIONS = ["ask", "design", "implement", "fix", "review"] as const;

export type AgentAction = (typeof AGENT_ACTIONS)[number];

export type RunBillingMode = "subscription" | "api" | "free";

export type RunCostSource = "reported" | "estimated" | "free" | "unknown";

export type RunHandoffMode = "first_run" | "native_resume" | "fresh_handoff";

export type SteerMode = "native_mid_turn" | "cancel_and_continue" | "none";

export type DriverOsSandboxMode = "native" | "hub_wrapped" | "none";

export interface DriverCapabilities {
  steerMode: SteerMode;
  interactiveApproval: boolean;
  tokenStreaming: boolean;
  nativeResume: boolean;
  osSandbox?: DriverOsSandboxMode;
}

export type ApprovalDecision = "allow_once" | "allow_for_run" | "allow_all_for_run" | "deny";
export type ApprovalKind = "file_write" | "command" | "other";
export type ApprovalRiskLevel = "medium" | "high";
export type ApprovalResolutionStatus =
  | "approved_once"
  | "approved_for_run"
  | "denied"
  | "auto_allowed"
  | "auto_denied"
  | "cancelled";

export interface PendingApprovalItem {
  approvalId: string;
  runId: string;
  root: string;
  projectId?: string;
  requirementId: string;
  threadId?: string;
  action: AgentAction;
  harness: string;
  kind: ApprovalKind;
  riskLevel: ApprovalRiskLevel;
  toolName: string;
  title: string;
  summary: string;
  /** 用于 `allow_for_run` 内存匹配的同类规则键，如 `cmd:rm_rf`、`write:outside:/tmp/x`。 */
  ruleKey: string;
  command?: string;
  paths?: string[];
  /** 触发人工审批的简明中文说明。 */
  reason: string;
  requestedAt: number;
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export type ElicitationFieldKind = "single_select" | "multi_select" | "text" | "number" | "boolean";

export interface ElicitationOption {
  value: string;
  label: string;
  description?: string;
}

export interface ElicitationField {
  key: string;
  kind: ElicitationFieldKind;
  title: string;
  description?: string;
  required: boolean;
  options?: ElicitationOption[];
  defaultValue?: string | number | boolean | string[];
  /** 可选自定义文本伴随字段键名（如 OpenCode ACP 约定的 `${key}_custom`）。 */
  customFieldKey?: string;
  customPlaceholder?: string;
  minimum?: number;
  maximum?: number;
  integer?: boolean;
}

export interface PendingElicitationItem {
  elicitationId: string;
  runId: string;
  root: string;
  projectId?: string;
  requirementId: string;
  threadId?: string;
  action: AgentAction;
  harness: string;
  toolCallId?: string;
  message: string;
  fields: ElicitationField[];
  requestedAt: number;
}

export interface ElicitationResponsePayload {
  action: ElicitationAction;
  content?: Record<string, string | number | boolean | string[]>;
}

export type RunDispatchReason =
  | "user"
  | "route_primary"
  | "session_affinity"
  | "manual_fallback"
  | "auto_fallback"
  | "auto_heal"
  | "auto_review"
  | "auto_review_fix"
  | "auto_re_review"
  | "auto_design_review"
  | "auto_design_revise"
  | "design_review"
  | "sota_escalate"
  | "conflict_resolve"
  | "refine"
  | "ask";

export type RunToolCategory =
  | "read"
  | "write"
  | "bash"
  | "search"
  | "mcp"
  | "wb_cli"
  | "subagent"
  | "web"
  | "other";

export interface RunTokenUsage {
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface RunCostSummary {
  apiCostUsd: number;
  equivalentCostUsd: number;
  billingMode: RunBillingMode;
  costSource: RunCostSource;
  quotaPool: string;
  currency: "USD";
}

export interface HandoffSectionMetric {
  key: string;
  label: string;
  priority: number;
  rawBytes: number;
  finalBytes: number;
  estTokens: number;
  truncated: boolean;
}

export interface RunContextSnapshot {
  schemaVersion: 1;
  runId: string;
  requirementId: string;
  action: AgentAction;
  capturedAt: number;
  handoffMode: RunHandoffMode;
  parentRunId?: string;
  resumedSessionId?: string;
  dispatchReason: RunDispatchReason;
  selectedTarget: { harness: string; model: string; reasoningEffort?: string };
  routeCandidates: Array<{ harness: string; model: string; reasoningEffort?: string; skippedReason?: string }>;
  specHashBefore: string;
  codeSnapshotHashBefore: string | null;
  handoffTotalBytes: number;
  handoffBudgetBytes: number;
  handoffEstTokens: number;
  promptBytes: number;
  promptEstTokens: number;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
  handoffMarkdown: string;
  promptText: string;
}

export type RunTraceEvent =
  | {
      seq: number;
      ts: number;
      type: "run.init";
      action: AgentAction;
      harness: string;
      model: string;
      effectiveModel?: string;
      modelFallback?: boolean;
      reasoningEffort?: string;
      quotaPool: string;
      billingMode: RunBillingMode;
      dispatchReason: RunDispatchReason;
      handoffMode: RunHandoffMode;
      parentRunId?: string;
      resumedSessionId?: string;
      structuredJson: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "handoff.snapshot";
      handoffMode: RunHandoffMode;
      contextPath: string;
      handoffTotalBytes: number;
      handoffBudgetBytes: number;
      handoffEstTokens: number;
      promptBytes: number;
      promptEstTokens: number;
      sections: HandoffSectionMetric[];
      truncatedSections: string[];
    }
  | {
      seq: number;
      ts: number;
      type: "turn.start";
      turnIndex: number;
    }
  | {
      seq: number;
      ts: number;
      type: "turn.end";
      turnIndex: number;
      durationMs?: number;
      contextTokens?: number;
      usage?: RunTokenUsage;
      costUsd?: number;
    }
  | {
      seq: number;
      ts: number;
      type: "thinking";
      turnIndex: number;
      text: string;
      truncated?: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "tool.start";
      turnIndex: number;
      callId: string;
      parentCallId?: string;
      toolName: string;
      category: RunToolCategory;
      summary: string;
      inputText?: string;
      inputTruncated?: boolean;
      filesTouched?: string[];
      wbCommand?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "tool.end";
      turnIndex: number;
      callId: string;
      parentCallId?: string;
      toolName: string;
      category: RunToolCategory;
      summary: string;
      output?: string;
      outputBytes?: number;
      outputTruncated?: boolean;
      isError?: boolean;
      exitCode?: number | null;
      durationMs?: number;
      filesTouched?: string[];
      wbCommand?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "context.compaction";
      turnIndex: number;
      mode: "explicit" | "inferred";
      beforeTokens?: number;
      afterTokens?: number;
      reclaimedTokens?: number;
      summary?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "assistant.message";
      turnIndex: number;
      text: string;
      truncated?: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "user.steer";
      steerId: string;
      text: string;
      mode: Exclude<SteerMode, "none">;
      turnIndex: number;
    }
  | {
      seq: number;
      ts: number;
      type: "approval.requested";
      approvalId: string;
      kind: ApprovalKind;
      riskLevel: ApprovalRiskLevel;
      toolName: string;
      summary: string;
      ruleKey: string;
      reason: string;
      command?: string;
      paths?: string[];
    }
  | {
      seq: number;
      ts: number;
      type: "approval.resolved";
      approvalId: string;
      resolution: ApprovalResolutionStatus;
      source: "policy_l2" | "human" | "run_cleanup";
      decision?: ApprovalDecision;
      ruleKey?: string;
      reason?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "raw.line";
      stream: "stdout" | "stderr" | "system";
      text: string;
    }
  | {
      seq: number;
      ts: number;
      type: "run.error";
      message: string;
      code?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "trace.truncated";
      maxBytes: number;
    }
  | {
      seq: number;
      ts: number;
      type: "run.end";
      status: "succeeded" | "failed" | "cancelled";
      exitCode: number | null;
      durationMs: number;
      llmDurationMs?: number;
      toolDurationMs?: number;
      ttftMs?: number;
      turnsCount?: number;
      toolCallsCount?: number;
      toolErrorCount?: number;
      compactionCount?: number;
      peakContextTokens?: number;
      contextWindow?: number;
      usage?: RunTokenUsage;
      cost?: RunCostSummary;
      specChanged?: boolean;
      codeChanged?: boolean;
      errorSummary?: string;
    };

export interface AgentRunRecord {
  id: string;
  threadId?: string;
  action: AgentAction;
  harness: string;
  model: string;
  /** Model the CLI reported for the session, when it differs from the requested model. */
  effectiveModel?: string;
  /** True when the CLI silently downgraded the requested model (e.g. requested model -> auto). */
  modelFallback?: boolean;
  reasoningEffort?: string;
  nativeSessionId?: string;
  hubPid?: number;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  durationMs: number;
  rateLimited?: boolean;
  errorSummary?: string;
  logPath: string;
  quotaPool?: string;
  billingMode?: RunBillingMode;
  dispatchReason?: RunDispatchReason;
  handoffMode?: RunHandoffMode;
  parentRunId?: string;
  usage?: RunTokenUsage;
  /** Whether usage was reported by the harness or inferred from unstructured output. */
  usageSource?: "reported" | "estimated";
  cost?: RunCostSummary;
  turnsCount?: number;
  toolCallsCount?: number;
  toolErrorCount?: number;
  compactionCount?: number;
  peakContextTokens?: number;
  contextWindow?: number;
  llmDurationMs?: number;
  toolDurationMs?: number;
  ttftMs?: number;
  specChanged?: boolean;
  specHashAfter?: string;
  codeChanged?: boolean;
  /** True when an implement run exited cleanly with zero changes relative to baseline (zero-change guard). */
  noCodeChange?: boolean;
  /** Commit SHA of the automatic WIP checkpoint created at run end, when applicable. */
  wipCommitHash?: string;
  tracePath?: string;
  contextPath?: string;
  traceTruncated?: boolean;
  healthWarnings?: string[];
}

export interface ProviderSessionCursor {
  harness: string;
  model: string;
  sessionId: string;
  /** Project thread: ID of the last ledger message synced into this native session. */
  lastSyncedMessageId?: string;
  /** Requirement run: ID of the last AgentRunRecord synced into this native session. */
  lastSyncedRunId?: string;
  /** Requirement run: specHash observed when this session last synced. */
  lastSpecHash?: string;
  lastSyncedAt: number;
  /** Dispatch fencing token: runId that last reserved/updated this bucket. */
  lastDispatchId: string;
  /** Monotonic dispatch sequence number used to fence out stale late completions. */
  dispatchSeq?: number;
  healthy: boolean;
}
