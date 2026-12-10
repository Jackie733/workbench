import type { AgentRunRecord } from "../../core/types.ts";

/**
 * Decides when a Plan-mode run has finished generating `plan.md` well enough
 * to auto-open the right panel on its Plan tab.
 *
 * The agent writes `plan.md` mid-run, so a content change alone is not the
 * trigger: the run must first be observed (from a dispatch registration or a
 * running frame), then confirmed finished (with task detail refetched at/after
 * its end) and succeeded, and the final document must actually differ from what
 * was there before the run.
 */
export interface PendingPlanRun {
  taskKey: string;
  runId: string;
  /**
   * `planMarkdown` last seen for the task before this run was observed.
   * `undefined` when the task was never seen idle first (e.g. a brand-new
   * Plan task whose run started before its first detail landed): the run may
   * already have written the document by observation time, so no trustworthy
   * before-value exists.
   */
  baselinePlanMarkdown: string | null | undefined;
}

export interface PlanAutoOpenInput {
  pending: PendingPlanRun | null;
  taskKey: string;
  /** Id of the currently running Plan run for this task, if any. */
  runningPlanRunId: string | null;
  /**
   * Plan run recorded from the dispatch/create response before any task-detail
   * fetch. This keeps a run observable even when it finishes faster than the
   * first detail response, so no "running" detail frame is required.
   */
  registeredPlanRun: PendingPlanRun | null;
  planMarkdown: string | null;
  /** Last idle sighting of this task's plan.md; undefined if never seen idle. */
  preRunPlanMarkdown: string | null | undefined;
  /** Document already auto-opened for a previous completed Plan run this session. */
  alreadyOpenedPlanMarkdown: string | null;
  /** Pending run confirmed finished, backed by a detail fetch from after its end. */
  runFinished: boolean;
  /** Terminal status of the pending run in that fresh detail; null while unknown. */
  runStatus: string | null;
  /**
   * Runs already decided for this task (opened or dismissed). A dispatch
   * response can arrive after the run itself was observed, opened and manually
   * closed; re-registering that same run must not revive it.
   */
  consumedRunIds?: ReadonlySet<string>;
}

export interface PlanAutoOpenResult {
  pending: PendingPlanRun | null;
  open: boolean;
}

export type PlanRunRecord = Pick<
  AgentRunRecord,
  "id" | "action" | "parentRunId" | "status" | "endedAt"
>;

/**
 * Follows `parentRunId` links from the observed run to a handshake fallback
 * Plan run recorded in the task detail. The fallback starts with a new runId
 * while the create/dispatch response still reports the original one, so without
 * this the original failure would consume the pending observation before the
 * successful fallback can be recognized. The original pre-run document baseline
 * is kept: the fallback is a continuation of the same logical Plan run.
 */
export function adoptPlanFallbackRun(
  pending: PendingPlanRun | null,
  taskRuns: ReadonlyArray<PlanRunRecord>,
): PendingPlanRun | null {
  if (!pending || taskRuns.length === 0) return pending;
  let runId = pending.runId;
  const visited = new Set([runId]);
  for (;;) {
    let fallback: PlanRunRecord | undefined;
    for (const run of taskRuns) {
      if (run.action !== "plan" || run.parentRunId !== runId || visited.has(run.id)) continue;
      // Runs are chronological; the last match is the newest fallback in the chain.
      fallback = run;
    }
    if (!fallback) break;
    visited.add(fallback.id);
    runId = fallback.id;
  }
  return runId === pending.runId ? pending : { ...pending, runId };
}

export function evaluatePlanAutoOpen(input: PlanAutoOpenInput): PlanAutoOpenResult {
  const { taskKey, runningPlanRunId, planMarkdown } = input;
  const consumedRunIds = input.consumedRunIds;
  if (!taskKey) return { pending: null, open: false };

  // A consumed pending observation must not be revived by a stale detail or by
  // a late dispatch registration of the same run.
  const pending =
    input.pending && !(input.pending.taskKey === taskKey && consumedRunIds?.has(input.pending.runId))
      ? input.pending
      : null;
  const candidateRegistration =
    input.registeredPlanRun?.taskKey === taskKey ? input.registeredPlanRun : null;
  const registered =
    candidateRegistration && !consumedRunIds?.has(candidateRegistration.runId)
      ? candidateRegistration
      : null;

  if (runningPlanRunId) {
    if (pending?.taskKey === taskKey && pending.runId === runningPlanRunId) {
      return { pending, open: false };
    }
    const registeredBaseline =
      registered?.runId === runningPlanRunId ? registered.baselinePlanMarkdown : undefined;
    return {
      pending: {
        taskKey,
        runId: runningPlanRunId,
        baselinePlanMarkdown: registeredBaseline !== undefined ? registeredBaseline : input.preRunPlanMarkdown,
      },
      open: false,
    };
  }

  // A dispatch that beat the first detail fetch is the observation. If an
  // older pending run is still around, the freshly registered run supersedes
  // it (e.g. a fallback run started before the previous one's detail landed).
  if (registered && (!pending || pending.taskKey !== taskKey || pending.runId !== registered.runId)) {
    return { pending: registered, open: false };
  }

  // Navigating to another task (or the blank canvas) abandons the observation:
  // returning later must not yank the panel open for an already-finished run.
  if (!pending || pending.taskKey !== taskKey) return { pending: null, open: false };
  if (!input.runFinished || !input.runStatus) return { pending, open: false };

  // Consumed either way, so opening fires once and a manual close afterwards
  // is never undone by a later re-render. Without a pre-run baseline (the run
  // beat the first detail fetch), fall back to "not the document a previous
  // completed run already auto-opened".
  const produced =
    Boolean(planMarkdown) &&
    (pending.baselinePlanMarkdown === undefined
      ? planMarkdown !== input.alreadyOpenedPlanMarkdown
      : planMarkdown !== pending.baselinePlanMarkdown);
  return { pending: null, open: input.runStatus === "succeeded" && produced };
}

const SLASH_COMMAND_RE = /^\/(plan|review|check|compact)(?:\s+[\s\S]*)?$/i;
const PLAN_PREFIX_RE = /^\/plan(?:[ \t]+|\r?\n|$)/i;

/**
 * Whether the text starts with a built-in Composer slash command
 * (`/plan`, `/review`, `/check`, `/compact`).
 */
export function hasCoreSlashCommand(text: string): boolean {
  return SLASH_COMMAND_RE.test(text.trim());
}

/**
 * Toggles a leading `/plan ` prefix on the Composer draft text (bound to Shift+Tab).
 */
export function togglePlanCommandPrefix(text: string): string {
  const trimmedStart = text.trimStart();
  if (PLAN_PREFIX_RE.test(trimmedStart)) {
    return trimmedStart.replace(/^\/plan(?:[ \t]+|\r?\n)?/i, "");
  }
  return trimmedStart ? `/plan ${trimmedStart}` : "/plan ";
}

/**
 * Whether submitting this text/mode will start a Plan-mode run. Keep this in
 * sync with the executor's slash-command parsing: an explicit `/review`,
 * `/check` or `/compact` wins over the composer's Plan toggle.
 */
export function isPlanDispatchIntent(input: { mode: string; text: string }): boolean {
  const slash = SLASH_COMMAND_RE.exec(input.text.trim());
  if (slash) return slash[1]!.toLowerCase() === "plan";
  return input.mode === "plan";
}
