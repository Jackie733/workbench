import { describe, expect, test } from "bun:test";
import {
  adoptPlanFallbackRun,
  evaluatePlanAutoOpen,
  hasCoreSlashCommand,
  isPlanDispatchIntent,
  togglePlanCommandPrefix,
  type PendingPlanRun,
  type PlanAutoOpenInput,
  type PlanRunRecord,
} from "../../src/web/lib/planAutoOpen.ts";
import { usePlanAutoOpenStore } from "../../src/web/stores/planAutoOpenStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const TASK_KEY = "proj-a::task-1";
const RUN_ID = "run-plan-1";

function decide(overrides: Partial<PlanAutoOpenInput>): ReturnType<typeof evaluatePlanAutoOpen> {
  return evaluatePlanAutoOpen({
    pending: null,
    taskKey: TASK_KEY,
    runningPlanRunId: null,
    registeredPlanRun: null,
    planMarkdown: null,
    preRunPlanMarkdown: undefined,
    alreadyOpenedPlanMarkdown: null,
    runFinished: false,
    runStatus: null,
    consumedRunIds: new Set(),
    ...overrides,
  });
}

function observing(preRunPlanMarkdown: string | null | undefined): PendingPlanRun {
  const result = decide({ runningPlanRunId: RUN_ID, preRunPlanMarkdown });
  expect(result.open).toBe(false);
  expect(result.pending).not.toBeNull();
  return result.pending!;
}

describe("evaluatePlanAutoOpen", () => {
  test("opens once a succeeded Plan run finishes with a newly generated plan.md", () => {
    const pending = observing(null);

    // Mid-run write: still running, so the panel must stay closed.
    const midRun = decide({
      pending,
      runningPlanRunId: RUN_ID,
      planMarkdown: "# 方案\n",
    });
    expect(midRun).toEqual({ pending, open: false });

    const finished = decide({
      pending: midRun.pending,
      planMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(finished).toEqual({ pending: null, open: true });

    // Consumed: later renders never reopen (a manual close stays closed).
    const after = decide({
      pending: finished.pending,
      planMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(after).toEqual({ pending: null, open: false });
  });

  test("opens when a succeeded Plan run updates an existing plan.md", () => {
    const pending = observing("# 旧方案\n");
    const result = decide({
      pending,
      planMarkdown: "# 新方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: true });
  });

  test("stays closed when the Plan run succeeds without producing a plan.md", () => {
    const pending = observing("# 旧方案\n");
    const result = decide({
      pending,
      planMarkdown: "# 旧方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: false });
  });

  test("stays closed for failed or cancelled Plan runs even if plan.md changed", () => {
    for (const runStatus of ["failed", "cancelled"]) {
      const pending = observing(null);
      const result = decide({
        pending,
        planMarkdown: "# 半截方案\n",
        runFinished: true,
        runStatus,
      });
      expect(result).toEqual({ pending: null, open: false });
    }
  });

  test("waits for a confirmed finish before deciding", () => {
    const pending = observing(null);
    const result = decide({ pending, planMarkdown: "# 方案\n" });
    expect(result).toEqual({ pending, open: false });
  });

  test("discards the observation when the user navigates to another task", () => {
    const pending = observing(null);
    const result = decide({
      pending,
      taskKey: "proj-a::task-2",
      planMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: false });
  });

  test("without a pre-run baseline, opens for a document no earlier run auto-opened", () => {
    // Brand-new Plan task: the run beat the first detail fetch, so there is
    // no pre-run sighting; the generated document still opens the panel.
    const pending = observing(undefined);
    expect(pending.baselinePlanMarkdown).toBeUndefined();
    const result = decide({
      pending,
      planMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: true });
  });

  test("without a pre-run baseline, stays closed for the already-auto-opened document", () => {
    const pending = observing(undefined);
    const result = decide({
      pending,
      planMarkdown: "# 方案\n",
      alreadyOpenedPlanMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: false });
  });

  test("a superseding Plan run (e.g. handshake fallback) inherits the same pre-run baseline", () => {
    const pending = observing(null);
    const result = decide({
      pending,
      runningPlanRunId: "run-plan-2",
      planMarkdown: "# 半截方案\n",
      preRunPlanMarkdown: null,
    });
    expect(result.open).toBe(false);
    expect(result.pending).toEqual({
      taskKey: TASK_KEY,
      runId: "run-plan-2",
      baselinePlanMarkdown: null,
    });
  });

  test("adopts a dispatch registration before the first detail and opens after a fast finish", () => {
    const registeredPlanRun: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: RUN_ID,
      baselinePlanMarkdown: null,
    };

    // No running detail frame exists: the run already ended before the first
    // task detail arrived. The registration alone seeds the observation.
    const seeded = decide({ registeredPlanRun });
    expect(seeded).toEqual({ pending: registeredPlanRun, open: false });

    const opened = decide({
      pending: seeded.pending,
      planMarkdown: "# 方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(opened).toEqual({ pending: null, open: true });
  });

  test("a newly registered Plan run supersedes an older pending run", () => {
    const pending = observing(null);
    const registeredPlanRun: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: "run-plan-2",
      baselinePlanMarkdown: null,
    };
    const result = decide({
      pending,
      registeredPlanRun,
      planMarkdown: "# 上一轮的半截方案\n",
    });
    expect(result).toEqual({ pending: registeredPlanRun, open: false });
  });

  test("ignores a registration belonging to another task", () => {
    const result = decide({
      registeredPlanRun: {
        taskKey: "proj-a::task-2",
        runId: RUN_ID,
        baselinePlanMarkdown: null,
      },
      planMarkdown: "# 历史方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: false });
  });

  test("ignores a late registration for a run already consumed", () => {
    const pending = observing("# 旧方案\n");
    const opened = decide({
      pending,
      planMarkdown: "# 新方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(opened).toEqual({ pending: null, open: true });

    // The dispatch response can land after the run was observed, opened and
    // manually closed. Re-registering it must not seed a second observation.
    const late = decide({
      registeredPlanRun: {
        taskKey: TASK_KEY,
        runId: RUN_ID,
        baselinePlanMarkdown: "# 旧方案\n",
      },
      consumedRunIds: new Set([RUN_ID]),
      planMarkdown: "# 新方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(late).toEqual({ pending: null, open: false });
  });
});

describe("adoptPlanFallbackRun", () => {
  test("follows a handshake fallback Plan run and keeps the original baseline", () => {
    const pending: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: RUN_ID,
      baselinePlanMarkdown: "# 旧方案\n",
    };
    const taskRuns = [
      { id: RUN_ID, action: "plan", status: "failed", endedAt: 10 },
      {
        id: "run-plan-2",
        action: "plan",
        parentRunId: RUN_ID,
        status: "succeeded",
        endedAt: 20,
      },
    ] satisfies PlanRunRecord[];

    const adopted = adoptPlanFallbackRun(pending, taskRuns);
    expect(adopted).toEqual({ ...pending, runId: "run-plan-2" });

    // The fallback's success is what confirms the observation.
    const result = decide({
      pending: adopted,
      planMarkdown: "# 新方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: true });
  });

  test("a late registration of the original run resolves to the consumed fallback", () => {
    const taskRuns = [
      { id: RUN_ID, action: "plan", status: "failed", endedAt: 10 },
      {
        id: "run-plan-2",
        action: "plan",
        parentRunId: RUN_ID,
        status: "succeeded",
        endedAt: 20,
      },
    ] satisfies PlanRunRecord[];
    const lateRegistration = adoptPlanFallbackRun(
      { taskKey: TASK_KEY, runId: RUN_ID, baselinePlanMarkdown: "# 旧方案\n" },
      taskRuns,
    );
    expect(lateRegistration?.runId).toBe("run-plan-2");

    const result = decide({
      registeredPlanRun: lateRegistration,
      consumedRunIds: new Set(["run-plan-2"]),
      planMarkdown: "# 新方案\n",
      runFinished: true,
      runStatus: "succeeded",
    });
    expect(result).toEqual({ pending: null, open: false });
  });

  test("stays on the observed run when only unrelated or non-Plan children exist", () => {
    const pending: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: RUN_ID,
      baselinePlanMarkdown: null,
    };
    const taskRuns = [
      { id: RUN_ID, action: "plan", status: "failed", endedAt: 10 },
      {
        id: "run-review-2",
        action: "review",
        parentRunId: RUN_ID,
        status: "succeeded",
        endedAt: 20,
      },
      { id: "run-plan-3", action: "plan", status: "succeeded", endedAt: 30 },
    ] satisfies PlanRunRecord[];

    expect(adoptPlanFallbackRun(pending, taskRuns)).toBe(pending);
  });
});

describe("plan dispatch intent", () => {
  test("recognizes Plan mode and an explicit /plan command", () => {
    expect(isPlanDispatchIntent({ mode: "plan", text: "写方案" })).toBe(true);
    expect(isPlanDispatchIntent({ mode: "auto", text: "/plan 写方案" })).toBe(true);
    expect(isPlanDispatchIntent({ mode: "auto", text: "普通对话" })).toBe(false);
  });

  test("explicit non-Plan slash commands win over the Plan toggle", () => {
    expect(isPlanDispatchIntent({ mode: "plan", text: "/review" })).toBe(false);
    expect(isPlanDispatchIntent({ mode: "plan", text: "/check" })).toBe(false);
    expect(isPlanDispatchIntent({ mode: "plan", text: "/compact" })).toBe(false);
    expect(isPlanDispatchIntent({ mode: "plan", text: "/planx 不是命令" })).toBe(true);
  });

  test("toggles /plan command prefix cleanly for Shift+Tab", () => {
    expect(togglePlanCommandPrefix("")).toBe("/plan ");
    expect(togglePlanCommandPrefix("/plan ")).toBe("");
    expect(togglePlanCommandPrefix("/plan")).toBe("");
    expect(togglePlanCommandPrefix("重构认证模块")).toBe("/plan 重构认证模块");
    expect(togglePlanCommandPrefix("/plan 重构认证模块")).toBe("重构认证模块");
    expect(togglePlanCommandPrefix("  /PLAN   重构认证模块")).toBe("重构认证模块");
    expect(togglePlanCommandPrefix("/plan\n补充细节")).toBe("补充细节");
  });

  test("detects built-in core slash commands", () => {
    expect(hasCoreSlashCommand("/plan 写方案")).toBe(true);
    expect(hasCoreSlashCommand("/review")).toBe(true);
    expect(hasCoreSlashCommand("/check")).toBe(true);
    expect(hasCoreSlashCommand("/compact")).toBe(true);
    expect(hasCoreSlashCommand("/planx 不是命令")).toBe(false);
    expect(hasCoreSlashCommand("普通消息")).toBe(false);
  });
});

describe("plan auto-open registration store", () => {
  test("takes a dispatch registration once so a later visit stays closed", () => {
    usePlanAutoOpenStore.setState({ runsByTask: {}, consumedRunIdsByTask: {} });
    const run: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: RUN_ID,
      baselinePlanMarkdown: null,
    };
    usePlanAutoOpenStore.getState().registerPlanRun(run);
    expect(usePlanAutoOpenStore.getState().takePlanRun(TASK_KEY)).toEqual(run);
    expect(usePlanAutoOpenStore.getState().takePlanRun(TASK_KEY)).toBeNull();
  });

  test("drops a late registration for an already-consumed run", () => {
    usePlanAutoOpenStore.setState({ runsByTask: {}, consumedRunIdsByTask: {} });
    const run: PendingPlanRun = {
      taskKey: TASK_KEY,
      runId: RUN_ID,
      baselinePlanMarkdown: "# 旧方案\n",
    };
    usePlanAutoOpenStore.getState().markPlanRunConsumed(TASK_KEY, RUN_ID);
    usePlanAutoOpenStore.getState().registerPlanRun(run);
    expect(usePlanAutoOpenStore.getState().takePlanRun(TASK_KEY)).toBeNull();

    // The next Plan run of the same task is still observable.
    const next = { ...run, runId: "run-plan-2", baselinePlanMarkdown: "# 新方案\n" };
    usePlanAutoOpenStore.getState().registerPlanRun(next);
    expect(usePlanAutoOpenStore.getState().takePlanRun(TASK_KEY)).toEqual(next);

    // Consumption is scoped to the task as well as the run id.
    usePlanAutoOpenStore.setState({ runsByTask: {}, consumedRunIdsByTask: {} });
    usePlanAutoOpenStore.getState().markPlanRunConsumed(TASK_KEY, RUN_ID);
    usePlanAutoOpenStore.getState().registerPlanRun({ ...run, taskKey: "proj-a::task-2" });
    expect(usePlanAutoOpenStore.getState().takePlanRun("proj-a::task-2")).toEqual({
      ...run,
      taskKey: "proj-a::task-2",
    });
  });
});

describe("showRightPanelTab", () => {
  test("always opens the requested tab instead of toggling it closed", () => {
    const store = useUiStore.getState();
    store.setRightPanelOpen(false);
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("plan");

    // Already open on the same tab: an automatic reveal must not close it,
    // unlike the manual header-pill toggle.
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    store.openRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(false);

    // Switching tabs while open reveals the new tab.
    store.setRightPanelOpen(true);
    store.setRightTab("diff");
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightTab).toBe("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
  });
});
