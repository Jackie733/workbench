import { useMemo, useSyncExternalStore } from "react";
import { useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { findActiveAskRun, findActiveThreadRun, findLockingRequirementRun, resolveRequirementRunScope } from "../../state.ts";
import { useStreamStore, type StreamStoreState } from "../../stores/streamStore.ts";

export type DrawerRunIds = { taskRunId: string | null; askRunId: string | null; threadRunId: string | null };

export function useDrawerRunIds(
  reqId: string | null,
  activeThreadId: string | null,
  activeProjectId: string | null,
): DrawerRunIds {
  const { data: hub } = useHubStateQuery();
  const { data: project } = useProjectQuery(activeProjectId ?? hub?.activeProjectId ?? null);
  const selectRunIds = useMemo(() => {
    const scope = resolveRequirementRunScope({
      activeProjectId,
      hubActiveProjectId: hub?.activeProjectId,
      projectRoot: project?.root,
      projects: hub?.projects,
    });
    let previousRuns: StreamStoreState["activeRuns"] | undefined;
    let ids: DrawerRunIds = { taskRunId: null, askRunId: null, threadRunId: null };
    return (s: StreamStoreState) => {
      if (s.activeRuns !== previousRuns) {
        previousRuns = s.activeRuns;
        const runs = Object.values(s.activeRuns);
        const taskRunId = reqId ? findLockingRequirementRun(runs, reqId, scope)?.id ?? null : null;
        const askRunId = reqId ? findActiveAskRun(runs, reqId, scope)?.id ?? null : null;
        const threadRunId = activeThreadId
          ? findActiveThreadRun(runs, activeThreadId, scope)?.id ?? null
          : null;
        if (
          taskRunId !== ids.taskRunId ||
          askRunId !== ids.askRunId ||
          threadRunId !== ids.threadRunId
        ) {
          ids = { taskRunId, askRunId, threadRunId };
        }
      }
      return ids;
    };
  }, [reqId, activeThreadId, activeProjectId, hub?.activeProjectId, hub?.projects, project?.root]);
  return useStreamStore(selectRunIds);
}

const skipStreamSubscription = () => () => {};

// Keep mounted pane state and the last rendered output during collapse. Read the
// latest value again on open without subscribing the closed pane to new chunks.
export function useDrawerStream<T>(active: boolean, select: (s: StreamStoreState) => T): T {
  return useSyncExternalStore(
    active ? useStreamStore.subscribe : skipStreamSubscription,
    () => select(useStreamStore.getState()),
    () => select(useStreamStore.getInitialState()),
  );
}
