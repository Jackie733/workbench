import type { AgentAction, HumanAttention, Stage, UiMessageParams } from "../../core/types.ts";
import { t, type MessageKey, type UiLanguage } from "../i18n.ts";

export interface AttentionNotice {
  projectId?: string;
  root?: string;
  requirementId: string;
  title: string;
  runId?: string;
  action?: AgentAction;
  at: number;
  attention: HumanAttention;
}

export type AttentionDelivery = "toast" | "system" | "none";

const STAGES: readonly Stage[] = ["planning", "coding", "done", "cancelled"];
const REQUIREMENT_ID_RE = /^REQ-\d+$/i;

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readUiMessageParams(value: unknown): UiMessageParams | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UiMessageParams)
    : undefined;
}

/**
 * Parses a `requirement.attention` WebSocket frame.
 * Malformed or unrelated frames return null so the transport keeps working for old/new peers.
 */
export function parseAttentionEvent(event: Record<string, unknown>): AttentionNotice | null {
  if (event.type !== "requirement.attention") return null;
  const requirementId = readOptionalString(event.requirementId)?.toUpperCase();
  if (!requirementId || !REQUIREMENT_ID_RE.test(requirementId)) return null;

  const rawAttention = event.attention;
  if (!rawAttention || typeof rawAttention !== "object" || Array.isArray(rawAttention)) return null;
  const attention = rawAttention as Record<string, unknown>;
  const signature = readOptionalString(attention.signature);
  const stage = attention.stage;
  if (!signature || typeof stage !== "string" || !STAGES.includes(stage as Stage)) return null;

  const reasonKey = readOptionalString(attention.reasonKey) ?? "core.decision.blocked";
  const reason = readOptionalString(attention.reason) ?? "已阻塞";
  const reasonParams = readUiMessageParams(attention.reasonParams);

  return {
    ...(readOptionalString(event.projectId) ? { projectId: readOptionalString(event.projectId) } : {}),
    ...(readOptionalString(event.root) ? { root: readOptionalString(event.root) } : {}),
    requirementId,
    title: readOptionalString(event.title) ?? requirementId,
    ...(readOptionalString(event.runId) ? { runId: readOptionalString(event.runId) } : {}),
    ...(typeof event.action === "string" ? { action: event.action as AgentAction } : {}),
    at: typeof event.at === "number" && Number.isFinite(event.at) ? event.at : Date.now(),
    attention: {
      stage: stage as Stage,
      reasonKey,
      reason,
      ...(reasonParams ? { reasonParams } : {}),
      blocking: attention.blocking === true,
      signature,
    },
  };
}

export function resolveAttentionProjectId(
  projectId: string | undefined,
  root: string | undefined,
  projects: readonly { id: string; root: string }[],
): string | null {
  if (projectId && projects.some((project) => project.id === projectId)) return projectId;
  if (root) {
    const matched = projects.find((project) => project.root === root);
    if (matched) return matched.id;
  }
  return null;
}

/**
 * Only the currently visible workspace detail suppresses alerts; background or hidden tabs still alert.
 */
export function isAttentionRequirementVisible(input: {
  mainView: string;
  activeProjectId: string | null;
  selectedId: string | null;
  projectId: string | null;
  requirementId: string;
}): boolean {
  if (input.mainView !== "workspace") return false;
  if (!input.projectId || input.activeProjectId !== input.projectId) return false;
  return input.selectedId?.toUpperCase() === input.requirementId.toUpperCase();
}

/**
 * Picks exactly one delivery channel so a single event cannot alert twice.
 * The actual multi-tab mutual exclusion happens later in `delivery.ts`; a tab
 * that is not the local `leader` may still enter the system path and let the
 * Web Lock decide who really sends.
 */
export function resolveAttentionDelivery(input: {
  pageVisible: boolean;
  pageFocused: boolean;
  sameDetailVisible: boolean;
  desktopReady: boolean;
  connected: boolean;
  coordinationReady: boolean;
  anyVisibleFocusedPeer: boolean;
}): AttentionDelivery {
  const pageActive = input.pageVisible && input.pageFocused;
  if (pageActive && input.sameDetailVisible) return "none";
  if (pageActive) return "toast";
  if (!input.desktopReady) return "toast";
  if (!input.connected) return "none";
  if (!input.coordinationReady) return "toast";
  if (input.anyVisibleFocusedPeer) return "none";
  return "system";
}

export function attentionStageMessageKey(stage: Stage): MessageKey {
  switch (stage) {
    case "planning":
      return "notification.stage.planning";
    case "coding":
      return "notification.stage.coding";
    case "done":
      return "notification.stage.done";
    case "cancelled":
      return "notification.stage.cancelled";
  }
}

/** Total pending decisions and approval requests across Hub projects. */
export function countHubAttention(
  projects: readonly { decisionCount?: number; waitingApprovalCount?: number }[],
): number {
  return projects.reduce(
    (total, project) =>
      total + Math.max(0, project.decisionCount ?? 0) + Math.max(0, project.waitingApprovalCount ?? 0),
    0,
  );
}

export function formatAttentionDocumentTitle(count: number, language: UiLanguage): string {
  return count > 0 ? t(language, "app.titleAttention", { count }) : t(language, "app.title");
}

export function attentionToastId(projectKey: string, requirementId: string): string {
  return `attention:${projectKey}:${requirementId}`;
}
