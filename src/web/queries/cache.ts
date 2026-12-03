import { QueryClient } from "@tanstack/react-query";
import type { InsightsQueryFilter } from "../api.ts";
import type { Scope } from "../state.ts";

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
  requirementArchivePreview: (projectId: string, id: string) => ["requirementArchivePreview", projectId, id] as const,
  project: (projectId: string | null) => ["project", projectId] as const,
  projectSandboxes: (projectId: string | null) => ["project", "sandboxes", projectId] as const,
  githubStatus: (projectId: string | null) => ["github", "status", projectId] as const,
  giteeStatus: (projectId: string | null) => ["gitee", "status", projectId] as const,
  giteeImportOptions: (projectId: string | null) => ["gitee", "importOptions", projectId] as const,
  giteeIssues: (
    projectId: string | null, filter: string, state: string, q: string,
    statuses: string[] = [], projects: string[] = [], stateIds: number[] = [], programIds: number[] = [],
  ) => ["gitee", "issues", projectId, filter, state, q, statuses, projects, stateIds, programIds] as const,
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
  preview: (projectId: string | null, id: string | null) => ["preview", projectId, id] as const,
};

