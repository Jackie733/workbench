import type { RequirementKind, RequirementTier } from "./requirement.ts";
import type { RunHandoffMode, AgentRunRecord, ProviderSessionCursor } from "./runs.ts";
import type { AttachmentMeta, SCHEMA_VERSION } from "./shared.ts";

export const THREAD_ACTION_KINDS = [
  "create_requirement",
  "add_annotation",
  "update_spec",
] as const;

export type ThreadActionKind = (typeof THREAD_ACTION_KINDS)[number];

export type ThreadActionStatus = "pending" | "applied" | "dismissed";

export interface CreateRequirementActionPayload {
  title: string;
  kind?: RequirementKind;
  tier?: RequirementTier;
  spec: string;
}

export interface AddAnnotationActionPayload {
  requirementId: string;
  anchor?: string;
  message: string;
}

export interface UpdateSpecActionPayload {
  requirementId: string;
  spec: string;
  summary?: string;
}

export type ThreadActionPayload =
  | CreateRequirementActionPayload
  | AddAnnotationActionPayload
  | UpdateSpecActionPayload;

export interface ThreadActionResult {
  requirementId?: string;
  discussionId?: string;
  warning?: string;
}

export interface ThreadActionProposal {
  id: string;
  kind: ThreadActionKind;
  status: ThreadActionStatus;
  rationale?: string;
  payload: ThreadActionPayload;
  appliedAt?: number;
  dismissedAt?: number;
  result?: ThreadActionResult;
}

export interface ThreadSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** 若存在，表示该会话绑定于指定需求（需求专属会话）；缺省为项目全局自由会话。 */
  requirementId?: string;
  relatedReqIds: string[];
  pendingActionCount: number;
  archived?: boolean;
}

export interface ThreadMessage {
  id: string;
  at: number;
  actor: "human" | "agent";
  message: string;
  source?: "chat" | "steer";
  steerId?: string;
  focusedReqId?: string;
  /** 用户在消息中通过 @REQ-xxx 显式引用的需求列表。 */
  referencedReqIds?: string[];
  anchor?: string;
  harness?: string;
  model?: string;
  runId?: string;
  durationMs?: number;
  toolCallsCount?: number;
  handoffMode?: RunHandoffMode;
  actions?: ThreadActionProposal[];
  /** 会话消息附件，与需求附件相互独立，随消息生命周期落盘与清理。 */
  attachments?: AttachmentMeta[];
}

export interface ProjectThread {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  title: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** 若存在，表示该会话为需求专属会话，上下文严格聚焦该需求；缺省为项目全局自由会话。 */
  requirementId?: string;
  relatedReqIds: string[];
  archived?: boolean;
  messages: ThreadMessage[];
  agentRuns: AgentRunRecord[];
  /** Per-provider native session cursors for dual-layer context handoff (WB-26). */
  providerSessions?: Record<string, ProviderSessionCursor>;
}

export interface ThreadsIndex {
  schemaVersion: typeof SCHEMA_VERSION;
  updatedAt: number;
  threads: ThreadSummary[];
}
