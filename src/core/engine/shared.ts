import { randomUUID } from "node:crypto";
import { completionProgress, deriveRequirementCompletion } from "../completion.ts";
import { type RequirementBundle } from "../store.ts";
import {
  MAX_TIMELINE,
  type RequirementDetail,
  type RequirementState,
  type RequirementSummary,
  type TimelineEvent,
  type TimelineEventKind,
} from "../types.ts";
import { evaluateRequirement } from "../validity.ts";

export function makeEvent(
  at: number,
  kind: TimelineEventKind,
  actor: TimelineEvent["actor"],
  summary: string,
  detail?: string,
  runId?: string,
): TimelineEvent {
  return {
    id: randomUUID(),
    at,
    kind,
    actor,
    summary,
    ...(detail ? { detail } : {}),
    ...(runId ? { runId } : {}),
  };
}

export function appendTimeline(timeline: TimelineEvent[], event: TimelineEvent): TimelineEvent[] {
  const next = [...timeline, event];
  return next.length <= MAX_TIMELINE ? next : next.slice(next.length - MAX_TIMELINE);
}

export function toDetail(bundle: RequirementBundle, currentCodeSnapshotHash: string | null): RequirementDetail {
  return {
    state: bundle.state,
    completion: deriveRequirementCompletion(bundle.state),
    specMarkdown: bundle.specMarkdown,
    designMarkdown: bundle.designMarkdown,
    handoffMarkdown: bundle.handoffMarkdown,
    designHistoryVersions: bundle.designHistoryVersions,
    validity: evaluateRequirement(bundle.state, currentCodeSnapshotHash, {
      acceptanceSnapshot: bundle.acceptanceSnapshot,
      acceptanceSnapshotStatus: bundle.acceptanceSnapshotStatus,
      acceptanceSnapshotReason: bundle.acceptanceSnapshotReason,
      acceptanceSnapshotReasonKey: bundle.acceptanceSnapshotReasonKey,
      acceptanceSnapshotReasonParams: bundle.acceptanceSnapshotReasonParams,
    }),
    acceptanceSnapshot: bundle.acceptanceSnapshot,
  };
}

function buildProgressText(
  state: RequirementState,
  requiredTotal: number,
  requiredPassed: number,
  gateOk: boolean,
): { text: string; key: string; params?: Record<string, string | number> } {
  switch (state.stage) {
    case "planning":
      if (state.designHash !== "" && !state.lastFeedback) {
        return {
          text: `方案 v${state.designVersion} 待批准`,
          key: "progress.awaitingApprovalDesign",
          params: { version: state.designVersion },
        };
      }
      return state.lastFeedback
        ? { text: "方案修订中", key: "progress.designing" }
        : { text: "规划中", key: "progress.draft" };
    case "coding": {
      if (gateOk) {
        return {
          text: `待验收 · 验证 ${requiredPassed}/${requiredTotal}`,
          key: "progress.awaitingAcceptance",
          params: { passed: requiredPassed, total: requiredTotal },
        };
      }
      const parts: string[] = ["编码中"];
      if (requiredTotal > 0) parts.push(`验证 ${requiredPassed}/${requiredTotal}`);
      return {
        text: parts.join(" · "),
        key: "progress.implementing",
        params: { passed: requiredPassed, required: requiredTotal },
      };
    }
    case "done":
      return completionProgress(deriveRequirementCompletion(state));
    case "cancelled":
      return { text: "已取消", key: "progress.cancelled" };
  }
}

export function toSummary(bundle: RequirementBundle, currentCodeSnapshotHash: string | null): RequirementSummary {
  const { state } = bundle;
  const validity = evaluateRequirement(state, currentCodeSnapshotHash, {
    acceptanceSnapshot: bundle.acceptanceSnapshot,
    acceptanceSnapshotStatus: bundle.acceptanceSnapshotStatus,
    acceptanceSnapshotReason: bundle.acceptanceSnapshotReason,
    acceptanceSnapshotReasonKey: bundle.acceptanceSnapshotReasonKey,
    acceptanceSnapshotReasonParams: bundle.acceptanceSnapshotReasonParams,
  });
  const progress = buildProgressText(
    state,
    validity.coverage.requiredTotal,
    validity.coverage.requiredPassed,
    validity.acceptanceGate.ok,
  );
  return {
    id: state.id,
    ...(state.parentId ? { parentId: state.parentId } : {}),
    title: state.title,
    stage: state.stage,
    completion: deriveRequirementCompletion(state),
    track: state.track,
    kind: state.kind ?? "feature",
    tier: state.tier,
    revision: state.revision,
    designVersion: state.designVersion,
    criteriaCount: state.criteria.length,
    requiredTotal: validity.coverage.requiredTotal,
    requiredPassed: validity.coverage.requiredPassed,
    needsDecision: validity.needsDecision,
    decisionReason: validity.decisionReason,
    ...(validity.decisionReasonKey ? { decisionReasonKey: validity.decisionReasonKey } : {}),
    ...(validity.decisionReasonParams ? { decisionReasonParams: validity.decisionReasonParams } : {}),
    progressText: progress.text,
    progressKey: progress.key,
    ...(progress.params ? { progressParams: progress.params } : {}),
    ...(state.github ? { github: state.github } : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}
