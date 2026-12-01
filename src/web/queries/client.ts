import type { AgentAction } from "../../core/types.ts";
import { ApiClientError, type HubStateResponse, type ProjectInfoResponse } from "../api.ts";
import { resolveRequirementRunScope, type RequirementRunScope } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";

import { queryClient, queryKeys } from "./cache.ts";
export { queryClient, queryKeys } from "./cache.ts";

export function resolveRunScope(explicitProjectId?: string | null): RequirementRunScope {
  const ui = useUiStore.getState();
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const projectId = explicitProjectId !== undefined ? explicitProjectId : ui.activeProjectId ?? hub?.activeProjectId ?? null;
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(projectId));
  return resolveRequirementRunScope({
    activeProjectId: projectId,
    hubActiveProjectId: hub?.activeProjectId,
    projectRoot: project?.root,
    projects: hub?.projects,
  });
}

export async function invalidateAllWorkbenchQueries(): Promise<void> {
  await queryClient.invalidateQueries();
}

export async function runBusy<T>(fn: () => Promise<T>): Promise<T | null> {
  const ui = useUiStore.getState();
  if (ui.busy) return null;
  ui.setBusy(true);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiClientError && err.code === "revision_conflict") {
      ui.showToastKey("toast.revisionConflict", undefined, true);
      return null;
    }
    ui.showToastError(err);
    return null;
  } finally {
    useUiStore.getState().setBusy(false);
  }
}

export function shouldUseCliRunner(_action?: AgentAction): boolean {
  return true;
}
