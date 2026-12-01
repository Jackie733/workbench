import { getRequirement } from "../../core/engine.ts";
import type { AgentAction, RequirementDetail } from "../../core/types.ts";
import { deriveHumanAttention, shouldEmitAttention } from "../../core/validity.ts";
import type { ExecutorHost, StartRunInput } from "./types.ts";

/**
 * Records the attention signature at the start of an automatic continuation chain.
 * The chain start is propagated through `StartRunInput.attentionChainStartSignature`
 * so later rounds compare against the same baseline instead of their own local state.
 */
export function resolveChainStartSignature(
  input: Pick<StartRunInput, "attentionChainStartSignature">,
  beforeDetail: RequirementDetail,
): string | null {
  return input.attentionChainStartSignature !== undefined
    ? input.attentionChainStartSignature
    : deriveHumanAttention(beforeDetail)?.signature ?? null;
}

export interface AttentionContinuationOutcome {
  /** true means a follow-up automatic run was dispatched, or another main run is already in flight. */
  chainContinues: boolean;
}

/**
 * Settles the post-run continuation and the attention fallback in one place.
 * A throwing continuation hub is treated as "handoff not confirmed": the current
 * round re-reads authoritative state and emits at most one attention event when
 * nothing else has taken over.
 */
export async function continueWithAttentionFallback(input: {
  continueRun: () => Promise<AttentionContinuationOutcome>;
  emitAttention: () => Promise<boolean>;
  onContinuationError?: (error: unknown) => void;
}): Promise<AttentionContinuationOutcome> {
  let continuation: AttentionContinuationOutcome;
  try {
    continuation = await input.continueRun();
  } catch (error) {
    input.onContinuationError?.(error);
    continuation = { chainContinues: false };
  }
  if (!continuation.chainContinues) {
    await input.emitAttention();
  }
  return continuation;
}

export interface EmitAttentionInput {
  base: string;
  id: string;
  runId: string;
  action: AgentAction;
  beforeSignature: string | null;
  currentCodeSnapshotHash: string | null;
}

interface EmitAttentionDeps {
  /** Test seam: lets unit tests supply an authoritative detail without touching disk. */
  readDetail?: (
    base: string,
    id: string,
    options: { currentCodeSnapshotHash: string | null },
  ) => RequirementDetail;
}

/**
 * Re-reads authoritative state after an automatic chain converged and emits a single
 * `requirement.attention` event when the requirement genuinely needs a human.
 */
export async function emitAttentionIfNeeded(
  host: ExecutorHost,
  input: EmitAttentionInput,
  deps: EmitAttentionDeps = {},
): Promise<boolean> {
  if (input.action === "ask") return false;

  let detail: RequirementDetail;
  try {
    const readDetail = deps.readDetail ?? getRequirement;
    detail = readDetail(input.base, input.id, {
      currentCodeSnapshotHash: input.currentCodeSnapshotHash,
    });
  } catch {
    return false;
  }

  const notice = deriveHumanAttention(detail);
  if (!notice) return false;
  if (!shouldEmitAttention(input.beforeSignature, notice)) return false;

  // Another main-track run may have taken over while this round was finalizing.
  const otherMainRun = host
    .getActiveRuns(input.base)
    .some((run) => run.requirementId === input.id && run.action !== "ask");
  if (otherMainRun) return false;

  host.emit({
    type: "requirement.attention",
    root: input.base,
    requirementId: input.id,
    runId: input.runId,
    action: input.action,
    title: detail.state.title,
    attention: notice,
    at: Date.now(),
  });
  return true;
}
