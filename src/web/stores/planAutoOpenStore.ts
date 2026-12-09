import { create } from "zustand";
import type { PendingPlanRun } from "../lib/planAutoOpen.ts";

/**
 * Plan runs explicitly started from this UI (a new Plan task or a Plan turn in
 * an existing task). The registration is captured from the dispatch/create
 * response, so it exists before the first task-detail fetch; a run that starts
 * and finishes before that fetch still gets remembered and can auto-open the
 * Plan panel once the document lands.
 *
 * Registrations are one-shot: CenterStage takes the matching entry when it
 * observes the task, so browsing a historical task later never re-opens it.
 * Runs already decided by the auto-open logic (opened or dismissed) are also
 * recorded, because the dispatch response can arrive after the run finished:
 * re-registering that same run must not revive it.
 */
interface PlanAutoOpenState {
  runsByTask: Record<string, PendingPlanRun>;
  consumedRunIdsByTask: Record<string, string[]>;
  registerPlanRun: (run: PendingPlanRun) => void;
  takePlanRun: (taskKey: string) => PendingPlanRun | null;
  markPlanRunConsumed: (taskKey: string, runId: string) => void;
}

export const usePlanAutoOpenStore = create<PlanAutoOpenState>((set, get) => ({
  runsByTask: {},
  consumedRunIdsByTask: {},

  registerPlanRun: (run) =>
    set((state) => {
      const consumed = state.consumedRunIdsByTask[run.taskKey];
      if (consumed?.includes(run.runId)) return state;
      return { runsByTask: { ...state.runsByTask, [run.taskKey]: run } };
    }),

  takePlanRun: (taskKey) => {
    const run = get().runsByTask[taskKey];
    if (!run) return null;
    set((state) => {
      const next = { ...state.runsByTask };
      delete next[taskKey];
      return { runsByTask: next };
    });
    return run;
  },

  markPlanRunConsumed: (taskKey, runId) =>
    set((state) => {
      const consumed = state.consumedRunIdsByTask[taskKey] ?? [];
      if (consumed.includes(runId)) return state;
      const runsByTask = { ...state.runsByTask };
      if (runsByTask[taskKey]?.runId === runId) delete runsByTask[taskKey];
      return {
        runsByTask,
        consumedRunIdsByTask: { ...state.consumedRunIdsByTask, [taskKey]: [...consumed, runId] },
      };
    }),
}));
