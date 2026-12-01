import { QueryClient } from "@tanstack/react-query";
import type { AgentAction } from "../../core/types.ts";
import { ApiClientError, type HubStateResponse, type InsightsQueryFilter, type ProjectInfoResponse } from "../api.ts";
import { resolveRequirementRunScope, type RequirementRunScope, type Scope } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 2500,
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

export const queryKeys = {
  authStatus: ["auth", "status"] as const,
  hubState: ["hub", "state"] as const,
  project: (projectId: string | null) => ["project", projectId] as const,
  projectSandboxes: (projectId: string | null) => ["project", "sandboxes", projectId] as const,
  githubStatus: (projectId: string | null) => ["github", "status", projectId] as const,
  giteeStatus: (projectId: string | null) => ["gitee", "status", projectId] as const,
  giteeIssues: (projectId: string | null, filter: string, state: string, q: string) =>
    ["gitee", "issues", projectId, filter, state, q] as const,
  requirements: (projectId: string | null, scope: Scope) => ["requirements", projectId, scope] as const,
  requirement: (projectId: string | null, id: string | null) => ["requirement", projectId, id] as const,
  threads: (projectId: string | null) => ["threads", projectId] as const,
  thread: (projectId: string | null, threadId: string | null) => ["thread", projectId, threadId] as const,
  requirementRuns: (projectId: string | null, id: string | null) => ["requirement", "runs", projectId, id] as const,
  runContext: (projectId: string | null, id: string | null, runId: string | null) =>
    ["requirement", "runContext", projectId, id, runId] as const,
  hubInsights: (filter: InsightsQueryFilter) => ["hub", "insights", filter] as const,
  hubPricing: ["hub", "insights", "pricing"] as const,
  diff: (projectId: string | null, id: string | null, live = false) => ["diff", projectId, id, live ? "live" : "default"] as const,
  delivery: (projectId: string | null, id: string | null) => ["delivery", projectId, id] as const,
};

export function resolveRunScope(): RequirementRunScope {
  const ui = useUiStore.getState();
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const projectId = ui.activeProjectId ?? hub?.activeProjectId ?? null;
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(projectId));
  return resolveRequirementRunScope({
    activeProjectId: ui.activeProjectId,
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
      await invalidateAllWorkbenchQueries();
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
