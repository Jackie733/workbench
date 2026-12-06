import type { UiFileChanges } from "../../core/ui_changes.ts";
import type { HubStateResponse, ProjectInfoResponse } from "../api.ts";
import { queryClient, queryKeys } from "./cache.ts";
import { queryProjectId, queryRefreshQueue, refreshQueries, type QueryImpact } from "./updates.ts";

export function resolveEventProject(event: Record<string, unknown>, hub?: HubStateResponse): string | null | undefined {
  if (typeof event.projectId === "string") return event.projectId === "default" && hub && !hub.hubMode ? null : event.projectId;
  if (typeof event.root === "string") {
    const project = hub?.projects.find((p) => p.root === event.root);
    if (project) return project.id;
    if (hub && !hub.hubMode) return null;
  }
  return undefined;
}

export function eventQueryImpact(event: Record<string, unknown>, hub?: HubStateResponse): QueryImpact | null {
  const type = String(event.type ?? "");
  if ([
    "agent.run.output",
    "agent.run.delta",
    "agent.run.event",
    "agent.run.steered",
    "agent.approval.requested",
    "agent.approval.resolved",
    "agent.run.metrics",
  ].includes(type)) return null;
  const reason = String(event.reason ?? "");
  const projectId = resolveEventProject(event, hub);
  const id = typeof event.requirementId === "string" ? event.requirementId : typeof event.id === "string" ? event.id : undefined;
  const threadId = typeof event.threadId === "string" ? event.threadId : undefined;
  const impact: QueryImpact = { projectId, ...(id ? { requirementIds: [id] } : {}), ...(threadId ? { threadIds: [threadId] } : {}) };
  if (type === "agent.run.started") return {
    ...impact,
    areas: threadId ? ["thread", "threads", "hub"] : ["requirement", "requirements", "runs", "hub"],
  };
  if (type.startsWith("agent.run.")) return {
    ...impact,
    areas: threadId ? ["thread", "threads", "hub", "insights"] : ["requirement", "requirements", "runs", "diff", "delivery", "hub", "insights"],
  };
  if (type === "hub.updated") {
    if (!reason) return {};
    if (reason === "observability.updated") return { areas: ["pricing", "insights", "requirement", "runs"] };
    if (reason === "observability.pruned") return { areas: ["insights", "runs", "thread"] };
    if (reason === "project.updated") {
      return event.rootChanged === true ? { projectId } : { ...impact, areas: ["hub", "project"] };
    }
    if (reason === "project.removed") {
      return { areas: ["hub"] };
    }
    // Hub configuration does not invalidate requirement bodies or lists.
    return { ...impact, areas: reason === "preferences.updated" ? ["hub", "project", "gitee"] : ["hub"] };
  }
  if (type !== "workbench.updated") return null;
  if (reason === "fs") {
    const changes = event.changes as UiFileChanges | undefined;
    if (!changes || changes.projectWide) return { projectId };
    return {
      projectId,
      ...(changes.requirementIds.length ? { requirementIds: changes.requirementIds } : {}),
      ...(changes.threadIds.length ? { threadIds: changes.threadIds } : {}),
      areas: changes.areas,
    };
  }
  if (reason === "preview.updated") return { ...impact, areas: ["preview"] };
  if (/archiv|restor/.test(reason)) return { ...impact, areas: ["requirement", "requirements", "sandboxes", "hub"] };
  if (reason.startsWith("project.")) return { ...impact, areas: ["project", "preview", "hub", "github", "gitee"] };
  if (reason === "runs.pruned") return { ...impact, areas: ["runs", "thread", "insights"] };
  if (reason.startsWith("thread.")) return { ...impact, areas: ["thread", "threads"] };
  if (/sandbox\.|delivered|delivery\.|github.pr|cancelled/.test(reason)) {
    // 合入与同步主干会影响同项目其他需求的代码有效性。
    const sharedCode = /applied|merged_local|pr_synced/.test(reason);
    return { ...impact, ...(sharedCode ? { requirementIds: undefined } : {}), areas: ["requirement", "requirements", "sandboxes", "diff", "delivery", "preview", "hub"] };
  }
  if (id) return { ...impact, areas: ["requirement", "requirements", ...(reason === "verified" ? ["runs", "insights"] as const : [])] };
  return { projectId };
}

/** Parent details embed child summaries; refresh every cached parent of a changed requirement. */
function resolveDependentParents(projectId: string | null | undefined, requirementIds: string[] | undefined): string[] {
  if (!requirementIds?.length || projectId === undefined) return [];
  const changed = new Set(requirementIds);
  const parents = new Set<string>();
  for (const [, cached] of queryClient.getQueriesData<{
    detail: { state: { id: string; parentId?: string }; subRequirements?: Array<{ id: string }> };
  }>({ queryKey: ["requirement", projectId] })) {
    const detail = cached?.detail;
    if (!detail) continue;
    if (detail.state.parentId && changed.has(detail.state.id)) parents.add(detail.state.parentId);
    if (detail.subRequirements?.some((child) => changed.has(child.id))) parents.add(detail.state.id);
  }
  return [...parents];
}

export function refreshForEvent(event: Record<string, unknown>): void {
  if (event.type === "hub.updated" && event.reason === "project.removed" && typeof event.projectId === "string") {
    const removedId = event.projectId;
    queryClient.removeQueries({ predicate: (q) => queryProjectId(q.queryKey) === removedId });
  }
  const impact = eventQueryImpact(event, queryClient.getQueryData<HubStateResponse>(queryKeys.hubState));
  if (impact) {
    const parents = resolveDependentParents(impact.projectId, impact.requirementIds);
    if (parents.length) refreshQueries({ projectId: impact.projectId, requirementIds: parents, areas: ["requirement"] });
    if (event.reason === "preferences.updated") {
      for (const [key, project] of queryClient.getQueriesData<ProjectInfoResponse>({ queryKey: ["project"] })) {
        if (key.length === 2 && !project?.project?.outputLanguage) refreshQueries({ projectId: key[1] as string | null, areas: ["project"] });
      }
      refreshQueries({ areas: ["hub", "gitee"] });
    } else refreshQueries(impact);
  }
}

/** 首次连接与重连都经这一入口，只发起一次数据补偿。 */
export function compensateConnection(): void {
  queryRefreshQueue.clear();
  refreshQueries({ areas: ["project", "sandboxes", "requirements", "requirement", "runs", "threads", "thread", "diff", "delivery", "preview", "insights", "pricing", "github", "gitee"] });
}
