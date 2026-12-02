import type { HarnessInfo, HubObservabilityConfig, ManagementOperation, RoutingConfig } from "../../hub/types.ts";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { matchesRequirementScope } from "../../core/completion.ts";
import type { AgentRunRecord, OutputLanguage, ProjectMetadata, ProjectThread, RequirementDetail, RequirementScope, RequirementSummary, SandboxDriftInfo, ThreadSummary } from "../../core/types.ts";
import type { HubPricingResponse, HubProjectSummary, HubStateResponse, ProjectInfoResponse } from "../api.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys } from "./cache.ts";

type Area = "requirements" | "requirement" | "runs" | "diff" | "delivery" | "preview" | "sandboxes" | "project" | "threads" | "thread" | "insights" | "pricing" | "hub" | "github" | "gitee" | "nodeDiagnostics" | "managementOperations";
export interface QueryImpact {
  projectId?: string | null;
  nodeId?: string;
  requirementIds?: string[];
  threadIds?: string[];
  areas?: Area[];
}

export function queryProjectId(key: QueryKey): string | null | undefined {
  if (key[0] === "requirementArchivePreview") return key[1] === "default" ? null : key[1] as string;
  if (key[0] === "requirement" && (key[1] === "runs" || key[1] === "runContext")) return key[2] as string | null;
  if (key[0] === "project" && key[1] === "sandboxes") return key[2] as string | null;
  if (key[0] === "github" || key[0] === "gitee") return key[2] as string | null;
  if (["project", "requirement", "requirements", "thread", "threads", "diff", "delivery", "preview"].includes(String(key[0]))) return key[1] as string | null;
  return undefined;
}

export function matchesQueryImpact(key: QueryKey, impact: QueryImpact): boolean {
  let area = key[0] as Area;
  if (String(key[0]) === "auth") return false;
  if (area === "hub") {
    if (key[1] === "nodeDiagnostics" || key[1] === "managementOperations") {
      return (!impact.areas || impact.areas.includes(key[1])) &&
        (!impact.nodeId || key[2] === "all" || key[2] === impact.nodeId);
    }
    if (key[1] === "insights") {
      if (key[2] === "pricing") return impact.areas?.includes("pricing") === true || (impact.projectId === undefined && !impact.areas);
      const filter = key[2] as { projectId?: string; nodeId?: string } | undefined;
      return (!impact.areas || impact.areas.includes("insights")) &&
        (impact.projectId === undefined || !filter?.projectId || filter.projectId === impact.projectId) &&
        (!impact.nodeId || !filter?.nodeId || filter.nodeId === impact.nodeId);
    }
    return !impact.areas || impact.areas.includes("hub");
  }
  if (area === "requirement" && (key[1] === "runs" || key[1] === "runContext")) area = "runs";
  if (key[0] === "requirementArchivePreview") area = "requirement";
  if (area === "project" && key[1] === "sandboxes") area = "sandboxes";
  if (impact.areas && !impact.areas.includes(area)) return false;
  if (impact.projectId !== undefined && queryProjectId(key) !== impact.projectId) return false;
  if (["requirement", "runs", "diff", "delivery", "preview"].includes(area) && impact.requirementIds) {
    const id = area === "runs" ? key[3] : key[2];
    if (!impact.requirementIds.includes(String(id))) return false;
  }
  if (area === "thread" && impact.threadIds && !impact.threadIds.includes(String(key[2]))) return false;
  return ["project", "requirements", "requirement", "runs", "threads", "thread", "diff", "delivery", "preview", "sandboxes", "github", "gitee"].includes(area);
}

/** 只保存短期脏查询键；在途查询结束后仍保留一次尾随核对。 */
export function createQueryRefreshQueue(client: QueryClient, delay = 60) {
  const pending = new Map<string, { query: Query; notify: boolean }>();
  const running = new Set<string>();
  const mutations = new Map<string | null, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const arm = () => {
    if (!disposed && timer === undefined && pending.size) timer = setTimeout(drain, delay);
  };
  const drain = () => {
    timer = undefined;
    for (const [hash, entry] of pending) {
      const projectId = queryProjectId(entry.query.queryKey);
      if (running.has(hash) || (projectId === undefined ? mutations.size > 0 : mutations.has(projectId))) continue;
      pending.delete(hash);
      running.add(hash);
      // 不取消另一刷新；先等在途请求，再核对本次变更，避免遗失外部事件。
      void (async () => {
        try {
          if (entry.query.state.fetchStatus === "fetching") await entry.query.promise?.catch(() => undefined);
          await client.invalidateQueries({ queryKey: entry.query.queryKey, exact: true }, { throwOnError: true, cancelRefetch: false });
        } catch {
          if (entry.notify) useUiStore.getState().showToast("操作已成功，相关数据刷新失败，请在对应区域重试", true);
        } finally {
          running.delete(hash);
          arm();
        }
      })();
    }
  };
  return {
    enqueue(impact: QueryImpact, notify = false) {
      for (const query of client.getQueryCache().findAll({ predicate: (q) => matchesQueryImpact(q.queryKey, impact) })) {
        const old = pending.get(query.queryHash);
        pending.set(query.queryHash, { query, notify: notify || old?.notify === true });
      }
      arm();
    },
    begin(projectId: string | null) {
      mutations.set(projectId, (mutations.get(projectId) ?? 0) + 1);
      return () => {
        const count = (mutations.get(projectId) ?? 1) - 1;
        if (count) mutations.set(projectId, count);
        else mutations.delete(projectId);
        arm();
      };
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
    dispose() { disposed = true; this.clear(); },
  };
}

export const queryRefreshQueue = createQueryRefreshQueue(queryClient);
export function refreshQueries(impact: QueryImpact, notify = false): void {
  queryRefreshQueue.enqueue(impact, notify);
}

export interface RequirementResult {
  detail: RequirementDetail;
  summary?: RequirementSummary;
  codeSnapshotHash?: string | null;
  sandbox?: Awaited<ReturnType<typeof import("../api.ts").api.getRequirement>>["sandbox"];
  sandboxDrift?: Awaited<ReturnType<typeof import("../api.ts").api.getRequirement>>["sandboxDrift"];
}
export type RequirementCache = RequirementResult;

export async function applyRequirementResult(projectId: string | null, result: RequirementResult, client = queryClient): Promise<void> {
  const id = result.detail.state.id;
  await client.cancelQueries({ predicate: (q) => matchesQueryImpact(q.queryKey, { projectId, requirementIds: [id], areas: ["requirement", "requirements"] }) });
  const key = queryKeys.requirement(projectId, id);
  const previous = client.getQueryData<RequirementCache>(key);
  const cachedRevision = Math.max(previous?.detail.state.revision ?? -1, ...client.getQueriesData<{ items: RequirementSummary[] }>({ queryKey: ["requirements", projectId] }).map(([, list]) => list?.items.find((i) => i.id === id)?.revision ?? -1));
  if (cachedRevision > result.detail.state.revision) return;
  client.setQueryData<RequirementCache>(key, { ...previous, ...result });
  if (result.summary) {
    const summary = result.summary;
    for (const [listKey, list] of client.getQueriesData<{ items: RequirementSummary[]; codeSnapshotHash?: string | null }>({ queryKey: ["requirements", projectId] })) {
      if (!list) continue;
      const old = list.items.find((i) => i.id === id);
      if (old && old.revision > summary.revision) continue;
      const items = list.items.filter((i) => i.id !== id);
      if (matchesRequirementScope(summary, listKey[2] as RequirementScope)) items.push(summary);
      items.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
      client.setQueryData(listKey, { ...list, items });
    }
  } else if (client === queryClient) refreshQueries({ projectId, areas: ["requirements"] }, true);
  const parentId = result.detail.state.parentId;
  if (parentId && client === queryClient) refreshQueries({ projectId, requirementIds: [parentId], areas: ["requirement"] }, true);
}

export async function applyThreadResult(projectId: string | null, result: { thread: ProjectThread; threadSummary?: ThreadSummary }, client = queryClient): Promise<void> {
  const key = queryKeys.thread(projectId, result.thread.id);
  await client.cancelQueries({ queryKey: ["threads", projectId] });
  await client.cancelQueries({ queryKey: key, exact: true });
  const old = client.getQueryData<{ thread: ProjectThread }>(key);
  const oldSummary = client.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId))?.threads.find((t) => t.id === result.thread.id);
  if ((old && old.thread.revision > result.thread.revision) || (oldSummary && oldSummary.updatedAt > result.thread.updatedAt)) return;
  client.setQueryData(key, { thread: result.thread });
  if (result.threadSummary) {
    client.setQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId), (prev) => prev && ({
      ...prev,
      threads: [...prev.threads.filter((t) => t.id !== result.thread.id), ...(!result.threadSummary!.archived ? [result.threadSummary!] : [])]
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    }));
  } else if (client === queryClient) refreshQueries({ projectId, areas: ["threads"] }, true);
}

interface MutationResult extends Partial<RequirementResult> {
  operation?: ManagementOperation;
  parent?: RequirementDetail;
  parentSummary?: RequirementSummary;
  created?: RequirementDetail[];
  createdSummaries?: RequirementSummary[];
  requirement?: RequirementDetail;
  requirementSummary?: RequirementSummary;
  thread?: ProjectThread;
  threadSummary?: ThreadSummary;
  results?: Array<{ requirement?: RequirementDetail; requirementSummary?: RequirementSummary; ok?: boolean; action?: { result?: { requirementId?: string } } }>;
  run?: AgentRunRecord;
  cleanedSandbox?: boolean;
  discarded?: boolean;
  sandboxCleanup?: { cleaned?: boolean };
  drift?: SandboxDriftInfo;
  mainUpdated?: boolean;
  appliedFiles?: string[];
  project?: ProjectMetadata;
  routing?: RoutingConfig;
  observability?: HubObservabilityConfig;
  projects?: HubProjectSummary[];
  activeProjectId?: string | null;
  harnesses?: HarnessInfo[];
  outputLanguage?: OutputLanguage;
  giteeTokenConfigured?: boolean;
  giteeTokenMasked?: string | null;
}
/** API 边界统一消费已确认结果，组件无需再发起第二轮全局刷新。 */
export async function applyApiMutation(url: URL, method: string, projectId: string | null, raw: Record<string, unknown>): Promise<void> {
  const data = raw as MutationResult;
  const path = url.pathname;
  // Retirement acknowledges uncertainty; even a late receipt in its response is not a requirement write.
  if (/\/management-operations\/[^/]+\/retire$/.test(path)) {
    refreshQueries({ areas: ["managementOperations"] });
    return;
  }
  const managementWrite = path.endsWith("/archive") || /\/nodes\/[^/]+\/admission$/.test(path) || /\/management-operations\/[^/]+\/reconcile$/.test(path);
  if (managementWrite || data.operation) {
    const operation = data.operation;
    refreshQueries({ ...(operation ? { nodeId: operation.nodeId } : {}), areas: ["hub", "nodeDiagnostics", "managementOperations"] });
    // A delivered request, HTTP 202, or broadcast is not a confirmed write.
    if (!operation || operation.status !== "succeeded") return;
    projectId = operation.projectId === "default" ? null : operation.projectId ?? projectId;
    if (operation.requirementId) refreshQueries({ projectId, nodeId: operation.nodeId, requirementIds: [operation.requirementId], areas: ["requirement", "requirements", "sandboxes", "diff", "delivery"] }, true);
  }
  const reqId = /^\/api\/requirements\/(REQ-\d+)/.exec(path)?.[1];
  const threadId = /^\/api\/project\/threads\/([^/]+)/.exec(path)?.[1];
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const nodeId = hub?.projects.find((p) => p.id === projectId)?.nodeId ?? (projectId === null ? "local" : undefined);
  const impact: QueryImpact = { projectId, nodeId };
  if (data.detail) {
    const patch: RequirementResult = { detail: data.detail, ...(data.summary ? { summary: data.summary } : {}) };
    if ("codeSnapshotHash" in data) patch.codeSnapshotHash = data.codeSnapshotHash;
    if ("sandbox" in data) patch.sandbox = data.sandbox;
    if ("sandboxDrift" in data) patch.sandboxDrift = data.sandboxDrift;
    if (data.cleanedSandbox || data.discarded || data.sandboxCleanup?.cleaned) { patch.sandbox = null; patch.sandboxDrift = null; }
    if (path.endsWith("/sync-base")) patch.sandboxDrift = data.drift;
    else if (/\/(sandbox|approve|sync-resolve|merge-local|deliver|github\/pr-sync)$/.test(path) && !("sandboxDrift" in patch)) patch.sandboxDrift = undefined;
    await applyRequirementResult(projectId, patch);
  }
  if (data.parent) await applyRequirementResult(projectId, { detail: data.parent, summary: data.parentSummary });
  for (const [idx, detail] of (data.created ?? []).entries()) await applyRequirementResult(projectId, { detail, summary: data.createdSummaries?.[idx] });
  if (data.requirement) await applyRequirementResult(projectId, { detail: data.requirement, summary: data.requirementSummary });
  if (data.thread) await applyThreadResult(projectId, { thread: data.thread, threadSummary: data.threadSummary });
  for (const item of data.results ?? []) {
    if (item.requirement) await applyRequirementResult(projectId, { detail: item.requirement, summary: item.requirementSummary });
    else if (item.ok && item.action?.result?.requirementId) refreshQueries({ ...impact, requirementIds: [item.action.result.requirementId], areas: ["requirements", "requirement"] }, true);
  }
  if (threadId && method === "DELETE" && path.endsWith(threadId)) {
    await queryClient.cancelQueries({ queryKey: queryKeys.thread(projectId, threadId), exact: true });
    await queryClient.cancelQueries({ queryKey: queryKeys.threads(projectId), exact: true });
    queryClient.removeQueries({ queryKey: queryKeys.thread(projectId, threadId), exact: true });
    queryClient.setQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId), (prev) => prev && ({ ...prev, threads: prev.threads.filter((t) => t.id !== threadId) }));
  }
  if (path.startsWith("/api/requirements")) {
    if (reqId && !data.detail && !data.parent) refreshQueries({ ...impact, requirementIds: [reqId], areas: ["requirement", "requirements"] }, true);
    if (!data.detail || !("codeSnapshotHash" in data)) refreshQueries({ ...impact, requirementIds: data.detail ? [data.detail.state.id] : reqId ? [reqId] : [], areas: ["requirement"] }, true);
    if (/\/(run|verify|design-review|cancel)$/.test(path)) refreshQueries({ ...impact, requirementIds: reqId ? [reqId] : [], areas: ["runs", "hub", "insights"] }, true);
    if (/sandbox|sync-base|sync-resolve|approve|merge-local|deliver|pr-sync/.test(path)) {
      const sharedCode = data.mainUpdated || data.appliedFiles || path.endsWith("/merge-local");
      refreshQueries({ ...impact, ...(sharedCode ? {} : { requirementIds: reqId ? [reqId] : [] }), areas: ["sandboxes", "diff", "delivery", ...(sharedCode ? ["requirement", "requirements"] as Area[] : [])] }, true);
    }
    refreshQueries({ ...impact, areas: ["hub"] }, true);
  } else if (path.startsWith("/api/project/threads")) {
    if (!data.thread && method !== "DELETE") refreshQueries({ ...impact, threadIds: threadId ? [threadId] : [], areas: ["thread", "threads"] }, true);
    if (data.run || path.endsWith("/cancel")) refreshQueries({ ...impact, areas: ["hub", "insights"] }, true);
  } else if (path === "/api/project/settings" || path === "/api/project/init" || path === "/api/project/routing") {
    const key = queryKeys.project(projectId);
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    queryClient.setQueryData<ProjectInfoResponse>(key, (prev) => prev && ({ ...prev, ...(data.project ? { project: data.project, initialized: true, routing: data.project.routing ?? null } : {}), ...(data.routing ? { routing: data.routing, project: prev.project ? { ...prev.project, routing: data.routing } : prev.project } : {}) }));
    refreshQueries({ ...impact, areas: ["project", "hub", "github", "gitee"] }, true);
  } else if (path === "/api/hub/insights/pricing") {
    await queryClient.cancelQueries({ queryKey: queryKeys.hubPricing, exact: true });
    queryClient.setQueryData<HubPricingResponse>(queryKeys.hubPricing, (prev) => prev && ({ ...prev, observability: data.observability ?? prev.observability }));
    refreshQueries({ areas: ["insights", "runs", "requirement"] }, true);
  } else if (path.endsWith("/prune")) {
    refreshQueries({ ...(path.startsWith("/api/project") ? impact : {}), areas: ["runs", "thread", "insights"] }, true);
  } else if (path === "/api/hub/preferences" || path === "/api/hub/harnesses/refresh") {
    await queryClient.cancelQueries({ queryKey: queryKeys.hubState, exact: true });
    queryClient.setQueryData<HubStateResponse>(queryKeys.hubState, (prev) => {
      if (!prev) return prev;
      if (path.endsWith("/refresh") && (prev.activeNodeId ?? "local") !== (url.searchParams.get("node") ?? "local")) return prev;
      return { ...prev, ...data };
    });
    if (path.endsWith("preferences")) {
      for (const [key, project] of queryClient.getQueriesData<ProjectInfoResponse>({ queryKey: ["project"] })) {
        if (key.length === 2 && !project?.project?.outputLanguage) refreshQueries({ projectId: key[1] as string | null, areas: ["project", "gitee"] }, true);
      }
    }
  } else if (path.startsWith("/api/hub/projects") && !path.endsWith("/activate")) {
    await queryClient.cancelQueries({ queryKey: queryKeys.hubState, exact: true });
    if (data.projects) queryClient.setQueryData<HubStateResponse>(queryKeys.hubState, (prev) => prev && ({ ...prev, projects: data.projects ?? prev.projects, activeProjectId: data.activeProjectId !== undefined ? data.activeProjectId : prev.activeProjectId }));
    else refreshQueries({ areas: ["hub"] }, true);
    if (method === "DELETE") {
      const removedId = decodeURIComponent(path.split("/").at(-1)!);
      await queryClient.cancelQueries({ predicate: (q) => queryProjectId(q.queryKey) === removedId });
      queryClient.removeQueries({ predicate: (q) => queryProjectId(q.queryKey) === removedId });
    }
  } else if (path.startsWith("/api/hub/telemetry")) refreshQueries({ areas: ["hub", "insights"] }, true);
}
