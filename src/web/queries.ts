import { useEffect, useMemo } from "react";
import { QueryClient, useQuery } from "@tanstack/react-query";
import type { GiteeIssueFilter, GiteeIssueItem } from "../core/gitee.ts";
import type {
  AgentAction,
  AgentRunRecord,
  CascadeSyncItemResult,
  ProjectThread,
  RequirementDetail,
  RequirementKind,
  RequirementTier,
  RunTraceEvent,
  SandboxDriftInfo,
  Stage,
  ThreadActionPayload,
  ThreadActionProposal,
  ThreadSummary,
} from "../core/types.ts";
import type { RoutingConfig } from "../hub/types.ts";
import {
  api,
  ApiClientError,
  connectUiWebSocket,
  setApiProjectScope,
  type HubStateResponse,
  type InsightsQueryFilter,
  type ProjectInfoResponse,
} from "./api.ts";
import { resolveWarningParam } from "./i18n.ts";
import {
  activeRunnerChoice,
  findActiveAskRun,
  findActiveThreadRun,
  findLockingRequirementRun,
  formatReviewFixFeedback,
  getModelEffortCapability,
  getPendingRefineAnnotations,
  matchesRequirementRunScope,
  resolveRequirementRunScope,
  type RequirementRunScope,
  type Scope,
} from "./state.ts";
import { useDraftStore } from "./stores/draftStore.ts";
import { useStreamStore, type ActiveRunItem, type LastAskErrorItem } from "./stores/streamStore.ts";
import { useUiStore } from "./stores/uiStore.ts";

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

function resolveRunScope(): RequirementRunScope {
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

/** 命令式读取最新运行状态，用于请求与组合流程在产生副作用前复查。 */
export function findRequirementLockingRun(requirementId: string): ActiveRunItem | null {
  return (
    findLockingRequirementRun(Object.values(useStreamStore.getState().activeRuns), requirementId, resolveRunScope()) ??
    null
  );
}

export function guardRequirementRunLock(requirementId: string): boolean {
  if (!findRequirementLockingRun(requirementId)) return false;
  useUiStore.getState().showToastKey("toast.agentRunning", undefined, true);
  return true;
}

/** 命令式读取当前需求独立的只读研讨（ask）运行状态。 */
export function findRequirementAskRun(requirementId: string): ActiveRunItem | null {
  return (
    findActiveAskRun(Object.values(useStreamStore.getState().activeRuns), requirementId, resolveRunScope()) ??
    null
  );
}

export function guardRequirementAskLock(requirementId: string): boolean {
  if (!findRequirementAskRun(requirementId)) return false;
  useUiStore.getState().showToastKey("toast.askRunning", undefined, true);
  return true;
}

/** 详情页及其弹窗共用的响应式运行期限制判定（主任务轨，不含 ask）。 */
export function useRequirementRunLock(requirementId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    return findLockingRequirementRun(Object.values(activeRuns), requirementId, scope) ?? null;
  }, [activeRuns, requirementId, scope]);
}

/** 右侧研讨区专用的响应式只读探讨（ask）运行判定，与主任务轨完全独立。 */
export function useRequirementAskRun(requirementId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    return findActiveAskRun(Object.values(activeRuns), requirementId, scope) ?? null;
  }, [activeRuns, requirementId, scope]);
}

/** 右侧研讨区专用的响应式 ask 失败/取消状态，按当前项目作用域严格隔离。 */
export function useRequirementAskError(requirementId: string | null): LastAskErrorItem | null {
  const lastAskErrorByReq = useStreamStore((s) => s.lastAskErrorByReq);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    for (const item of Object.values(lastAskErrorByReq)) {
      if (!item || (item.reqId && item.reqId !== requirementId)) continue;
      if (matchesRequirementRunScope(item, scope)) return item;
    }
    return null;
  }, [lastAskErrorByReq, requirementId, scope]);
}

export function findActiveProjectThreadRun(threadId: string | null): ActiveRunItem | null {
  if (!threadId) return null;
  return (
    findActiveThreadRun(Object.values(useStreamStore.getState().activeRuns), threadId, resolveRunScope()) ??
    null
  );
}

export function useThreadRun(threadId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!threadId) return null;
    return findActiveThreadRun(Object.values(activeRuns), threadId, scope) ?? null;
  }, [activeRuns, threadId, scope]);
}

export function useThreadRunError(threadId: string | null): LastAskErrorItem | null {
  const lastThreadErrorByThread = useStreamStore((s) => s.lastThreadErrorByThread);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!threadId) return null;
    for (const item of Object.values(lastThreadErrorByThread)) {
      if (!item || (item.threadId && item.threadId !== threadId)) continue;
      if (matchesRequirementRunScope(item, scope)) return item;
    }
    return null;
  }, [lastThreadErrorByThread, threadId, scope]);
}

export function useThreadsQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.threads(activeProjectId),
    queryFn: ({ queryKey: [, projectId] }) => api.listThreads(projectId),
    enabled,
  });
}

export function useThreadQuery(activeProjectId: string | null, threadId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.thread(activeProjectId, threadId),
    queryFn: ({ queryKey: [, projectId, tid] }) => api.getThread(projectId, tid!),
    enabled: Boolean(threadId) && enabled,
  });
}

export function useActiveThreadId(activeProjectId: string | null, enabled: boolean): {
  activeThreadId: string | null;
  threads: ThreadSummary[];
  isLoading: boolean;
} {
  const projectKey = activeProjectId || "__local__";
  const selected = useUiStore((s) => s.activeThreadIdByProject[projectKey]);
  const { data, isLoading } = useThreadsQuery(activeProjectId, enabled);
  const threads = data?.threads ?? [];

  const activeThreadId = useMemo(() => {
    if (selected === null) return null;
    if (typeof selected === "string") {
      if (!data) return selected;
      if (threads.some((t) => t.id === selected)) return selected;
      const cachedThread = queryClient.getQueryData<{ thread: ProjectThread }>(
        queryKeys.thread(activeProjectId, selected),
      );
      if (cachedThread?.thread) return selected;
    }
    return threads[0]?.id ?? null;
  }, [selected, data, threads, activeProjectId]);

  return { activeThreadId, threads, isLoading };
}

export function useAuthStatusQuery() {
  return useQuery({
    queryKey: queryKeys.authStatus,
    queryFn: () => api.authStatus(),
    staleTime: 30_000,
  });
}

export function useGitHubStatusQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.githubStatus(activeProjectId),
    queryFn: ({ queryKey: [, , projectId] }) => api.getGitHubStatus(projectId),
    enabled,
  });
}

export function useGiteeStatusQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.giteeStatus(activeProjectId),
    queryFn: ({ queryKey: [, , projectId] }) => api.getGiteeStatus(projectId),
    enabled,
  });
}

export function useGiteeIssuesQuery(
  activeProjectId: string | null,
  params: {
    filter: GiteeIssueFilter;
    q: string;
  },
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.giteeIssues(activeProjectId, params.filter, "all", params.q),
    queryFn: ({ queryKey: [, , projectId] }) => api.listGiteeIssues(projectId, { filter: params.filter, state: "all", q: params.q }),
    enabled,
  });
}

export function useRequirementRunsQuery(activeProjectId: string | null, id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.requirementRuns(activeProjectId, id),
    queryFn: async ({ queryKey: [, , projectId, requirementId] }) => {
      if (!requirementId) return [];
      const res = await api.listRequirementRuns(projectId, requirementId);
      return res.runs;
    },
    enabled: Boolean(id) && enabled,
  });
}

export function useRunContextQuery(
  activeProjectId: string | null,
  id: string | null,
  runId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.runContext(activeProjectId, id, runId),
    queryFn: ({ queryKey: [, , projectId, requirementId, contextRunId] }) =>
      requirementId && contextRunId
        ? api.getAgentRunContext(projectId, requirementId, contextRunId)
        : Promise.resolve({ runId: "", hasContext: false, context: null }),
    enabled: Boolean(id && runId) && enabled,
    staleTime: 15_000,
  });
}

export function useHubInsightsQuery(filter: InsightsQueryFilter, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.hubInsights(filter),
    queryFn: () => api.getHubInsights(filter),
    enabled,
    staleTime: 10_000,
  });
}

export function useHubPricingQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.hubPricing,
    queryFn: () => api.getHubPricing(),
    enabled,
    staleTime: 15_000,
  });
}

const traceHydrationInFlight = new Map<string, Promise<void>>();
const logHydrationInFlight = new Map<string, Promise<void>>();

export async function hydrateRunLog(reqId: string, runId: string, force = false): Promise<void> {
  if (!reqId || !runId) return;
  const stream = useStreamStore.getState();
  if (!force && stream.logHydrated[runId]) return;
  const existing = logHydrationInFlight.get(runId);
  if (existing) return existing;
  const task = (async () => {
    try {
      const res = await api.getAgentRunLog(reqId, runId);
      useStreamStore.getState().setRunLogFull(runId, res.log, true);
    } catch {
      // Mark hydrated when missing on disk so UI does not spin forever.
      const prev = useStreamStore.getState().liveRunLogs[runId] ?? "";
      useStreamStore.getState().setRunLogFull(runId, prev, true);
    } finally {
      logHydrationInFlight.delete(runId);
    }
  })();
  logHydrationInFlight.set(runId, task);
  return task;
}

export async function hydrateRunTrace(reqId: string, runId: string, incremental = false): Promise<void> {
  if (!reqId || !runId) return;
  const inflightKey = `${runId}:${incremental ? "inc" : "full"}`;
  const existing = traceHydrationInFlight.get(inflightKey);
  if (existing) return existing;
  const task = (async () => {
    try {
      const stream = useStreamStore.getState();
      const prev = stream.runTraces[runId];
      let afterSeq = incremental && prev ? prev.lastSeq : 0;
      let append = incremental && Boolean(prev);
      for (let page = 0; page < 8; page += 1) {
        const res = await api.getAgentRunTrace(reqId, runId, afterSeq, 2000);
        useStreamStore.getState().applyTraceSnapshot(runId, res, append);
        if (!res.hasMore || res.events.length === 0) break;
        afterSeq = res.nextSeq;
        append = true;
      }
    } catch {
      const prev = useStreamStore.getState().runTraces[runId];
      if (!prev) {
        useStreamStore.getState().applyTraceSnapshot(runId, { events: [], nextSeq: 0, hasTrace: false }, false);
      }
    } finally {
      traceHydrationInFlight.delete(inflightKey);
    }
  })();
  traceHydrationInFlight.set(inflightKey, task);
  return task;
}

export async function hydrateThreadRunTrace(threadId: string, runId: string, incremental = false): Promise<void> {
  if (!threadId || !runId) return;
  const inflightKey = `thread:${threadId}:${runId}:${incremental ? "inc" : "full"}`;
  const existing = traceHydrationInFlight.get(inflightKey);
  if (existing) return existing;
  const task = (async () => {
    try {
      const stream = useStreamStore.getState();
      const prev = stream.runTraces[runId];
      let afterSeq = incremental && prev ? prev.lastSeq : 0;
      let append = incremental && Boolean(prev);
      for (let page = 0; page < 8; page += 1) {
        const res = await api.getThreadRunTrace(threadId, runId, afterSeq, 2000);
        useStreamStore.getState().applyTraceSnapshot(runId, res, append);
        if (!res.hasMore || res.events.length === 0) break;
        afterSeq = res.nextSeq;
        append = true;
      }
    } catch {
      const prev = useStreamStore.getState().runTraces[runId];
      if (!prev) {
        useStreamStore.getState().applyTraceSnapshot(runId, { events: [], nextSeq: 0, hasTrace: false }, false);
      }
    } finally {
      traceHydrationInFlight.delete(inflightKey);
    }
  })();
  traceHydrationInFlight.set(inflightKey, task);
  return task;
}

export function resolveEffectiveRouting(
  project?: ProjectInfoResponse | null,
): RoutingConfig | null {
  return project?.project?.routing ?? project?.routing ?? null;
}

function applyHubState(hub: HubStateResponse, snapshotStartedAt: number): void {
  useStreamStore.getState().syncActiveRuns(hub.activeRuns, snapshotStartedAt);
  const ui = useUiStore.getState();
  if (hub.hubMode) {
    const currentValid = Boolean(ui.activeProjectId && hub.projects.some((p) => p.id === ui.activeProjectId));
    if (!currentValid) {
      const nextId = hub.activeProjectId ?? hub.projects[0]?.id ?? null;
      if (ui.activeProjectId !== nextId) {
        setApiProjectScope(nextId);
        ui.setActiveProjectId(nextId);
        useDraftStore.getState().setProjectScope(nextId);
      }
    } else {
      useDraftStore.getState().setProjectScope(ui.activeProjectId);
    }
  } else {
    useDraftStore.getState().setProjectScope(null);
  }
}

/**
 * 连接建立后强制拉取一次权威 Hub 快照。
 * react-query 在缓存尚无数据时会复用在途请求（cancelRefetch 也不会中断），
 * 因此不能依赖 refetchQueries，必须真实发出新请求并清理旧的在途查询。
 */
export async function refreshHubStateAfterConnect(): Promise<void> {
  await queryClient.cancelQueries({ queryKey: queryKeys.hubState }, { revert: false });
  const snapshotStartedAt = Date.now();
  const hub = await api.getHubState();
  applyHubState(hub, snapshotStartedAt);
  queryClient.setQueryData(queryKeys.hubState, hub);
}

export function useHubStateQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.hubState,
    queryFn: async () => {
      // 记录请求发出时间：比它更晚到达的运行事件不能被这份快照回滚。
      const snapshotStartedAt = Date.now();
      const hub = await api.getHubState();
      applyHubState(hub, snapshotStartedAt);
      return hub;
    },
    refetchInterval: (query) => query.state.data?.nodes?.some((node) => node.update?.phase === "running") ? 3_000 : false,
    enabled,
  });
}

export function useProjectQuery(activeProjectId: string | null) {
  const { data: hub } = useHubStateQuery();
  const projectId = activeProjectId ?? (hub?.hubMode ? hub.activeProjectId ?? hub.projects[0]?.id ?? null : null);
  const activeProj = hub?.projects.find((p) => p.id === projectId);
  const nodeOffline = Boolean(hub?.hubMode && activeProj && activeProj.nodeOnline === false);
  const enabled = hub !== undefined && (!hub.hubMode || hub.projects.length > 0) && !nodeOffline;
  return useQuery({
    queryKey: queryKeys.project(projectId),
    queryFn: async ({ queryKey: [, requestProjectId] }) => {
      const proj = await api.getProject(requestProjectId);
      const ui = useUiStore.getState();
      if (ui.activeProjectId === requestProjectId && !proj.initialized && !ui.initName) {
        ui.setInitName(proj.root.split("/").pop() || "workbench");
      }
      return proj;
    },
    enabled,
  });
}

export function useProjectSandboxesQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectSandboxes(activeProjectId),
    queryFn: ({ queryKey: [, , projectId] }) => api.getProjectSandboxes(projectId),
    enabled,
  });
}

export function useRequirementsQuery(activeProjectId: string | null, scope: Scope, enabled: boolean) {
  const fetchScope = scope === "decisions" || scope === "sandboxes" ? "all" : scope;
  return useQuery({
    queryKey: queryKeys.requirements(activeProjectId, fetchScope),
    queryFn: ({ queryKey: [, projectId] }) => api.listRequirements(projectId, fetchScope),
    enabled,
  });
}

export function isRequirementNotFoundError(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === "not_found";
}

export function useRequirementQuery(activeProjectId: string | null, id: string | null) {
  return useQuery({
    queryKey: queryKeys.requirement(activeProjectId, id),
    queryFn: ({ queryKey: [, projectId, requirementId] }) => api.getRequirement(projectId, requirementId!),
    enabled: Boolean(id),
  });
}

export function useDiffQuery(activeProjectId: string | null, id: string | null, enabled: boolean, live = false) {
  return useQuery({
    queryKey: queryKeys.diff(activeProjectId, id, live),
    queryFn: ({ queryKey: [, projectId, requirementId, mode] }) =>
      api.getDiff(projectId, requirementId!, { live: mode === "live" }),
    enabled: Boolean(id && enabled),
  });
}

export function useDeliveryQuery(activeProjectId: string | null, id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.delivery(activeProjectId, id),
    queryFn: ({ queryKey: [, projectId, requirementId] }) => api.getDelivery(projectId, requirementId!),
    enabled: Boolean(id && enabled),
  });
}

export async function invalidateAllWorkbenchQueries(): Promise<void> {
  await queryClient.invalidateQueries();
}

export type ReloadUiAction = "reload-now" | "defer";

/**
 * 决定收到 `workbench.reload_ui` 后是立即热刷新还是暂缓。
 * 纯函数便于单测：手动触发的热重建优先；弹窗/忙碌/输入中一律暂缓，避免打断用户操作。
 */
export function resolveReloadUiAction(input: {
  manual: boolean;
  modalOpen: boolean;
  busy: boolean;
  activeTag?: string | null;
  contentEditable?: boolean;
}): ReloadUiAction {
  if (input.manual) return "reload-now";
  if (input.modalOpen || input.busy) return "defer";
  const tag = input.activeTag?.toUpperCase();
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return "defer";
  if (input.contentEditable === true) return "defer";
  return "reload-now";
}

export function useWorkbenchWsSync(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const finishedSeen = new Set<string>();

    let reloadTimer: ReturnType<typeof setTimeout> | undefined;

    const readReloadGate = (manual: boolean): ReloadUiAction => {
      const ui = useUiStore.getState();
      const active = typeof document !== "undefined" ? document.activeElement : null;
      return resolveReloadUiAction({
        manual,
        modalOpen: ui.modal !== null,
        busy: ui.busy,
        activeTag: active?.tagName,
        contentEditable: active instanceof HTMLElement ? active.isContentEditable : false,
      });
    };

    const deferReload = () => {
      if (reloadTimer !== undefined) {
        clearTimeout(reloadTimer);
        reloadTimer = undefined;
      }
      const ui = useUiStore.getState();
      ui.setPendingWebReload(true);
      ui.showReloadPendingToast();
    };

    const scheduleReload = (manual: boolean) => {
      const ui = useUiStore.getState();
      ui.setPendingWebReload(false);
      ui.dismissReloadPendingToast();
      clearTimeout(reloadTimer);
      ui.showToastKey("toast.reloadNow");
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        // 定时器内复核：180ms 内若用户打开弹窗或开始输入，则转为暂缓而不是打断。
        if (readReloadGate(manual) === "reload-now") {
          window.location.reload();
          return;
        }
        deferReload();
      }, 180);
    };

    const requestReload = (manual: boolean) => {
      if (readReloadGate(manual) === "reload-now") scheduleReload(manual);
      else deferReload();
    };

    const drainPendingReload = () => {
      if (!useUiStore.getState().pendingWebReload) return;
      if (reloadTimer !== undefined) return;
      if (readReloadGate(false) !== "reload-now") return;
      scheduleReload(false);
    };

    const unsubscribeReloadDrain = useUiStore.subscribe(drainPendingReload);
    const onFocusOut = () => drainPendingReload();
    if (typeof document !== "undefined") document.addEventListener("focusout", onFocusOut);

    const disconnect = connectUiWebSocket(
      (ev) => {
        const type = ev.type;
        if (type === "agent.run.started") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!runId) return;
          const rec: AgentRunRecord & { requirementId: string; threadId?: string; root?: string; projectId?: string } = {
            id: runId,
            requirementId: reqId,
            ...(threadId ? { threadId } : {}),
            ...(typeof ev.root === "string" ? { root: ev.root } : {}),
            ...(typeof ev.projectId === "string" ? { projectId: ev.projectId } : {}),
            action: (ev.action as AgentAction) ?? "design",
            harness: String(ev.harness ?? ""),
            model: String(ev.model ?? ""),
            status: "running",
            startedAt: typeof ev.at === "number" ? ev.at : Date.now(),
            endedAt: null,
            exitCode: null,
            durationMs: 0,
            logPath: "",
          };
          useStreamStore.getState().setRunStarted(rec);
          if (threadId) {
            void queryClient.invalidateQueries({ queryKey: ["threads"] });
            void queryClient.invalidateQueries({ queryKey: ["thread"] });
          } else {
            void queryClient.invalidateQueries({ queryKey: ["requirement"] });
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          return;
        }

        if (type === "agent.run.output") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const chunk = typeof ev.chunk === "string" ? ev.chunk : "";
          if (!runId || !chunk) return;
          useStreamStore.getState().appendRunLog(runId, chunk);
          return;
        }

        if (type === "agent.run.delta") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const channel = ev.channel === "thinking" ? "thinking" : ev.channel === "text" ? "text" : null;
          const delta = typeof ev.delta === "string" ? ev.delta : "";
          if (!runId || !channel || !delta) return;
          useStreamStore.getState().appendRunDelta(runId, channel, delta);
          return;
        }

        if (type === "agent.run.event") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const evtObj = ev.event;
          if (!runId || !evtObj || typeof evtObj !== "object") return;
          useStreamStore.getState().pushTraceEvent(runId, evtObj as RunTraceEvent);
          return;
        }

        if (type === "agent.run.metrics") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const metricsObj = ev.metrics;
          if (!runId || !metricsObj || typeof metricsObj !== "object") return;
          useStreamStore.getState().updateLiveMetrics(runId, metricsObj as Partial<AgentRunRecord>);
          return;
        }

        if (type === "agent.run.finished") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          if (!runId) return;
          const streamState = useStreamStore.getState();
          const recordedPrompt = streamState.askPromptsByRun[runId];
          streamState.markRunFinished(runId);
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : recordedPrompt?.threadId ?? "";
          const action = ev.action as AgentAction | undefined;
          const status = ev.status as AgentRunRecord["status"] | undefined;
          const evProjectId = typeof ev.projectId === "string" ? ev.projectId : recordedPrompt?.projectId;
          const evRoot = typeof ev.root === "string" ? ev.root : recordedPrompt?.root;
          if (threadId) {
            if (status === "failed" || status === "cancelled") {
              useStreamStore.getState().setLastThreadError(threadId, {
                ...(reqId ? { reqId } : {}),
                threadId,
                runId,
                status,
                errorSummary: typeof ev.errorSummary === "string" ? ev.errorSummary : undefined,
                message: recordedPrompt?.message ?? "",
                anchor: recordedPrompt?.anchor,
                harness: typeof ev.harness === "string" ? ev.harness : undefined,
                model: typeof ev.model === "string" ? ev.model : undefined,
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
                at: typeof ev.at === "number" ? ev.at : Date.now(),
              });
            } else if (status === "succeeded") {
              useStreamStore.getState().setLastThreadError(threadId, null, {
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
              });
            }
            void hydrateThreadRunTrace(threadId, runId, true);
          } else if (action === "ask" && reqId) {
            if (status === "failed" || status === "cancelled") {
              useStreamStore.getState().setLastAskError(reqId, {
                reqId,
                runId,
                status,
                errorSummary: typeof ev.errorSummary === "string" ? ev.errorSummary : undefined,
                message: recordedPrompt?.message ?? "",
                anchor: recordedPrompt?.anchor,
                harness: typeof ev.harness === "string" ? ev.harness : undefined,
                model: typeof ev.model === "string" ? ev.model : undefined,
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
                at: typeof ev.at === "number" ? ev.at : Date.now(),
              });
            } else if (status === "succeeded") {
              useStreamStore.getState().setLastAskError(reqId, null, {
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
              });
            }
          }
          if (reqId) {
            void hydrateRunTrace(reqId, runId, true);
            void hydrateRunLog(reqId, runId, true);
          }
          if (!finishedSeen.has(runId)) {
            finishedSeen.add(runId);
            const status = ev.status as AgentRunRecord["status"] | undefined;
            const model = typeof ev.model === "string" ? ev.model : "";
            const ui = useUiStore.getState();
            const labelId = reqId || threadId;
            if (threadId && !reqId) {
              if (status === "failed") {
                ui.showToastKey(
                  ev.rateLimited ? "toast.runRateLimited" : "toast.runFailed",
                  { id: labelId, error: String(ev.errorSummary ?? "unknown") },
                  true,
                );
              }
            } else if (status === "succeeded") {
              if (ev.modelFallback === true) {
                ui.showToastKey("toast.runSucceededFallback", {
                  id: labelId,
                  model,
                  effective: String(ev.effectiveModel ?? "auto"),
                });
              } else {
                ui.showToastKey("toast.runSucceeded", { id: labelId, model });
              }
            } else if (status === "cancelled") {
              ui.showToastKey("toast.runCancelled", { id: labelId });
            } else if (ev.rateLimited) {
              ui.showToastKey("toast.runRateLimited", { id: labelId }, true);
            } else {
              ui.showToastKey(
                "toast.runFailed",
                { id: labelId, error: String(ev.errorSummary ?? "unknown") },
                true,
              );
            }
          }
          void queryClient.invalidateQueries({ queryKey: ["requirement"] });
          void queryClient.invalidateQueries({ queryKey: ["requirements"] });
          void queryClient.invalidateQueries({ queryKey: ["threads"] });
          void queryClient.invalidateQueries({ queryKey: ["thread"] });
          void queryClient.invalidateQueries({ queryKey: ["diff"] });
          void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          void queryClient.invalidateQueries({ queryKey: ["hub", "insights"] });
          return;
        }

        if (type === "workbench.reload_ui") {
          requestReload(ev.manual === true);
          return;
        }

        if (type === "hub.updated" && ev.reason === "project.activated") {
          const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
          if (typeof ev.projectId === "string" && typeof ev.at === "number" && hub?.projects.some((p) => p.id === ev.projectId)) {
            cacheProjectActivation(ev.projectId, ev.at);
          } else {
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          }
          return;
        }

        if (type === "workbench.updated" || type === "hub.updated") {
          void queryClient.invalidateQueries();
        }
      },
      {
        onConnected: () => {
          // 首次连接与重连都补拉运行快照；初始请求在途时也必须真实发出新请求。
          void refreshHubStateAfterConnect().catch(() => {
            void queryClient.refetchQueries({ queryKey: queryKeys.hubState, type: "active" }, { cancelRefetch: true });
          });
          void queryClient.refetchQueries({ queryKey: ["requirement"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["requirements"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["threads"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["thread"], type: "active" }, { cancelRefetch: true });
        },
        onReconnect: () => {
          void queryClient.invalidateQueries();
          const ui = useUiStore.getState();
          const stream = useStreamStore.getState();
          const reqId = ui.selectedId;
          if (reqId) {
            const runId =
              stream.selectedRunByReq[reqId] ??
              Object.values(stream.activeRuns).find((r) => r.requirementId === reqId)?.id ??
              ui.inspectedRunId;
            if (runId) {
              void hydrateRunTrace(reqId, runId, true);
              void hydrateRunLog(reqId, runId, true);
            }
          }
          const projKey = ui.activeProjectId || "__local__";
          const thrId = ui.activeThreadIdByProject[projKey];
          if (thrId) {
            const thrRun = Object.values(stream.activeRuns).find((r) => r.threadId === thrId);
            if (thrRun) {
              void hydrateThreadRunTrace(thrId, thrRun.id, true);
            }
          }
        },
      },
    );
    return () => {
      clearTimeout(reloadTimer);
      unsubscribeReloadDrain();
      if (typeof document !== "undefined") document.removeEventListener("focusout", onFocusOut);
      disconnect();
    };
  }, [enabled]);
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

export async function openRequirement(id: string): Promise<void> {
  const ui = useUiStore.getState();
  const scrollEl = typeof document !== "undefined" ? document.querySelector(".sb-req-scroll") : null;
  if (scrollEl) {
    ui.setHomeScrollY(scrollEl.scrollTop);
  }
  ui.setMainView("workspace");
  ui.setSelectedId(id);
  ui.setInspectedRunId(null);
  ui.setSidebarOpen(false);
  ui.setWorkspaceTab("spec");
  ui.setSelectedDiffFile(null);
  ui.setDiffFileQuery("");
  ui.setDesignViewVersion(null);
  ui.setDesignComparePrev(false);
  ui.setDesignCompareText(null);
  ui.clearExpandedLogs();
  useDraftStore.getState().cancelEditSpec();
  useDraftStore.getState().cancelEditDesign();
  await queryClient.invalidateQueries({ queryKey: queryKeys.requirement(ui.activeProjectId, id) });
}

export function backHome(): void {
  const ui = useUiStore.getState();
  const savedY = ui.homeScrollY;
  const isMobile = typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
  if (isMobile) {
    ui.setSidebarOpen(true);
  } else {
    ui.setDesktopSidebarOpen(true);
  }
  void queryClient.invalidateQueries({ queryKey: ["requirements"] });
  requestAnimationFrame(() => {
    const scrollEl = typeof document !== "undefined" ? document.querySelector(".sb-req-scroll") : null;
    if (scrollEl && savedY > 0) scrollEl.scrollTop = savedY;
  });
}

function cacheProjectActivation(pid: string, lastOpenedAt: number): void {
  queryClient.setQueryData<HubStateResponse>(queryKeys.hubState, (hub) => hub && ({
    ...hub,
    activeProjectId: pid,
    projects: hub.projects.map((item) => item.id === pid ? { ...item, lastOpenedAt } : item),
  }));
}

export async function switchProject(pid: string): Promise<void> {
  const ui = useUiStore.getState();
  ui.setSidebarOpen(false);
  ui.setMainView("workspace");
  if (pid === ui.activeProjectId) return;
  await runBusy(async () => {
    const { project } = await api.activateHubProject(pid);
    setApiProjectScope(pid);
    ui.setActiveProjectId(pid);
    useDraftStore.getState().setProjectScope(pid);
    ui.setSelectedId(null);
    ui.setInspectedRunId(null);
    ui.setSelectedDiffFile(null);
    ui.setQuery("");
    ui.setHomeScrollY(0);
    cacheProjectActivation(pid, project.lastOpenedAt);
  });
}

export async function openAddProjectModal(preferredNodeId?: string): Promise<void> {
  const ui = useUiStore.getState();
  ui.setSidebarOpen(false);
  const nodeId = preferredNodeId && preferredNodeId !== "local" ? preferredNodeId : "local";
  try {
    const browse = await api.browseFs(undefined, nodeId);
    ui.setModal({
      kind: "add_project",
      nodeId,
      browse,
      pathInput: browse.currentPath,
      nameInput: "",
      initPrivacy: "local",
    });
  } catch (err) {
    ui.setModal({ kind: "add_project", nodeId, browse: null, pathInput: "", nameInput: "", initPrivacy: "local" });
    ui.showToastError(err);
  }
}

export async function logoutSession(): Promise<void> {
  const session = await api.logout();
  await queryClient.cancelQueries({ queryKey: queryKeys.authStatus });
  queryClient.setQueryData(queryKeys.authStatus, { required: true, ...session });
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth" });
}

export async function triggerActiveRun(
  reqId: string,
  action: AgentAction,
  opts?: {
    message?: string;
    anchor?: string;
    anchorIds?: string[];
    adoptDiscussionId?: string;
    mode?: "ask" | "refine";
    useFallback?: boolean;
    forceFreshSession?: boolean;
    runnerActionKey?: AgentAction;
  },
): Promise<boolean> {
  const isAsk = action === "ask";
  if (isAsk ? guardRequirementAskLock(reqId) : guardRequirementRunLock(reqId)) return false;
  const scope = resolveRunScope();
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const drafts = useDraftStore.getState().runnerOverrides;
  const override =
    opts?.runnerActionKey && drafts[opts.runnerActionKey]?.key ? drafts[opts.runnerActionKey] : drafts[action];
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const cachedReq = queryClient.getQueryData<{ detail?: RequirementDetail }>(
    queryKeys.requirement(scope.projectId, reqId),
  );
  const reqTier: RequirementTier = cachedReq?.detail?.state.tier ?? "standard";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    action,
    selectedEffort,
    reqTier,
  );
  const effortCap = getModelEffortCapability(hub?.harnesses ?? [], choice.harness, choice.model);
  const effectiveEffort =
    effortCap.mode === "configurable"
      ? choice.effort && effortCap.efforts.includes(choice.effort)
        ? choice.effort
        : undefined
      : undefined;
  const ui = useUiStore.getState();

  let requestStartedAt = 0;
  const res = await runBusy(async () => {
    // 产生请求副作用前读取最新运行状态，防住延迟回调与并发入口。
    if (isAsk ? guardRequirementAskLock(reqId) : guardRequirementRunLock(reqId)) return null;
    requestStartedAt = Date.now();
    return api.startAgentRun(reqId, {
      action,
      harness: selectedRunnerKey ? choice.harness : undefined,
      model: selectedRunnerKey ? choice.model : undefined,
      reasoningEffort: effectiveEffort,
      message: opts?.message,
      anchor: opts?.anchor,
      anchorIds: opts?.anchorIds,
      adoptDiscussionId: opts?.adoptDiscussionId,
      mode: opts?.mode,
      useFallback: opts?.useFallback,
      forceFreshSession: opts?.forceFreshSession,
    });
  });

  if (res) {
    const stream = useStreamStore.getState();
    stream.setRunStarted({
      ...res.run,
      requirementId: reqId,
      // 使用发起请求时的项目作用域，避免响应到达前切换项目导致归属漂移。
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
    }, requestStartedAt);
    if (isAsk && opts?.message?.trim()) {
      stream.recordAskPrompt(res.run.id, {
        reqId,
        message: opts.message.trim(),
        anchor: opts.anchor,
        forceFreshSession: opts.forceFreshSession,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      });
    }
    ui.setDrawerOpen(true);
    ui.setDrawerTab(isAsk ? "discuss" : "console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action,
    });
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    // Hub 快照刷新属于请求完成后的后台同步，不应继续占用按钮的局部 loading，
    // 否则网络或远端状态挂起时，已启动运行的操作按钮会长时间保持不可用。
    void queryClient.invalidateQueries({ queryKey: queryKeys.hubState }).catch(() => undefined);
    return true;
  }
  return false;
}

export async function executeVerify(id: string, body: Parameters<typeof api.verify>[1]) {
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.verify(id, body);
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    await queryClient.invalidateQueries({ queryKey: ["requirements"] });
    return out;
  });
}

export async function captureUiScreenshots(id: string, label?: string) {
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.captureScreenshots(id, label);
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    await queryClient.invalidateQueries({ queryKey: ["requirements"] });
    return out;
  });
}

/** Uploads human/agent-supplied scenario screenshots (PNG base64) as one scenario batch. */
export async function uploadScenarioScreenshots(
  id: string,
  shots: Parameters<typeof api.attachScenarioScreenshots>[1],
) {
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.attachScenarioScreenshots(id, shots);
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    await queryClient.invalidateQueries({ queryKey: ["requirements"] });
    return out;
  });
}

export async function dispatchFixFromReview(
  detail: RequirementDetail,
  opts?: { selectedFindingIds?: string[] },
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const report = detail.state.reviewReport;
  const feedback = report
    ? formatReviewFixFeedback(report, opts?.selectedFindingIds)
    : "请根据最新跨模型 Code Review 意见定位修复问题，并重跑全量验证。";
  await triggerActiveRun(id, "fix", { message: feedback });
}

export async function setRequirementTierAction(
  detail: RequirementDetail,
  tier: RequirementTier,
  opts?: { reason?: string; dispatchFix?: boolean },
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.setRequirementTier(id, {
      tier,
      expectedRevision: detail.state.revision,
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.dispatchFix ? { dispatchFix: true } : {}),
    });
  });
  if (!res) return;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: id,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "fix",
    });
  } else {
    ui.showToastKey(tier === "sota" ? "toast.tierSota" : "toast.tierStandard", { id });
  }
  await invalidateAllWorkbenchQueries();
}

export async function syncSandboxBaseAction(
  reqId: string,
  options: { fetchRemote?: boolean } = {},
): Promise<boolean> {
  if (guardRequirementRunLock(reqId)) return false;
  const ui = useUiStore.getState();
  const res = await runBusy(() =>
    api.syncSandboxBase(reqId, { fetchRemote: options.fetchRemote !== false }),
  );
  if (!res) return false;
  await invalidateAllWorkbenchQueries();
  if (res.upToDate) {
    ui.showToastKey("toast.sandboxUpToDate", { id: reqId });
    return true;
  }
  if (res.synced) {
    if (res.reopenedForReverify) {
      if (useUiStore.getState().modal?.kind === "deliver") {
        useUiStore.getState().closeModal();
      }
      ui.showToastKey("toast.sandboxSyncedReverify", { id: reqId });
    } else if (res.detail.state.stage === "done") {
      ui.showToastKey("toast.sandboxSyncedReady", { id: reqId });
    } else {
      ui.showToastKey("toast.sandboxSynced", { id: reqId });
    }
    return true;
  }
  ui.showToastKey("toast.sandboxConflicts", { count: res.conflictFiles.length }, true);
  return false;
}

export function notifyCascadeSyncResults(results?: CascadeSyncItemResult[]): void {
  if (!results || results.length === 0) return;
  const ui = useUiStore.getState();
  const synced = results.filter((r) => r.status === "synced");
  const drifted = results.filter((r) => r.status === "drifted");
  const conflicted = results.filter((r) => r.status === "conflict");
  if (conflicted.length > 0) {
    ui.showToastKey(
      "home.cascadeConflict",
      {
        synced: synced.length,
        conflicts: conflicted.map((c) => c.requirementId).join(", "),
      },
      true,
    );
  } else if (drifted.length > 0) {
    ui.showToastKey("home.cascadeDrifted", {
      synced: synced.length,
      drifted: drifted.map((d) => d.requirementId).join(", "),
    });
  } else if (synced.length > 0) {
    ui.showToastKey("home.cascadeSynced", {
      count: synced.length,
      ids: synced.map((s) => s.requirementId).join(", "),
    });
  }
}

export async function dispatchSyncBaseWithAgent(
  detail: RequirementDetail,
  drift: SandboxDriftInfo,
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const ui = useUiStore.getState();
  const conflicts = drift.conflictFiles.slice(0, 8).join(", ");
  const targetLabel = drift.targetRef ?? drift.mainHead.slice(0, 7);
  const msg =
    `当前工作目录是需求 ${id} 的隔离 Worktree 沙箱分支 ${drift.branch}（当前基线 ${drift.baseHead.slice(0, 7)}），落后主干目标 ${targetLabel} 共 ${drift.behindCount} 个提交` +
    (conflicts ? `，真实冲突文件：${conflicts}` : "") +
    `。本次任务仅聚焦同步主干与解决合并冲突，切勿重复返工已通过的功能或已过期的旧审查意见。同步步骤：\n` +
    `1. 检查 git status：若存在未提交业务/测试改动，使用 git add -u 与显式业务文件路径暂存后 git commit -m "chore(${id}): wip before base sync"（或 git stash）保存当前进度；严禁提交 node_modules 或临时目录；\n` +
    `2. 执行 git merge --no-edit ${drift.mainHead}，手工解决冲突并保留当前需求全部功能与主干新增改动，完成后提交合并（若 stash 过请 pop）；\n` +
    `3. 运行 wb verify ${id} --all。`;
  const scope = resolveRunScope();
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const drafts = useDraftStore.getState().runnerOverrides;
  const override = drafts.fix;
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    "fix",
    selectedEffort,
    detail.state.tier ?? "standard",
  );
  const effortCap = getModelEffortCapability(hub?.harnesses ?? [], choice.harness, choice.model);
  const effectiveEffort =
    effortCap.mode === "configurable"
      ? choice.effort && effortCap.efforts.includes(choice.effort)
        ? choice.effort
        : undefined
      : undefined;

  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.syncResolveSandbox(id, {
      approveFirst: detail.state.stage === "planning" && Boolean(detail.state.designHash),
      expectedRevision: detail.state.revision,
      harness: selectedRunnerKey ? choice.harness : undefined,
      model: selectedRunnerKey ? choice.model : undefined,
      reasoningEffort: effectiveEffort,
      message: msg,
    });
  });
  if (!res) return;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted({
      ...res.run,
      requirementId: id,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
    }, requestStartedAt);
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "fix",
    });
  }
  await invalidateAllWorkbenchQueries();
}

export async function reviseDecisionsAndDispatch(
  id: string,
  input: {
    selections: Array<{ id: string; selectedOptionId?: string | null; customAnswer?: string | null }>;
    expectedRevision: number;
    dispatchAgent?: boolean;
  },
): Promise<boolean> {
  if (guardRequirementRunLock(id)) return false;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.reviseDecisions(id, input);
  });
  if (!res) return false;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: id,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
  }
  await invalidateAllWorkbenchQueries();
  ui.showToastKey("decisions.revisedToast");
  return true;
}

export async function dispatchDesignReview(reqId: string): Promise<void> {
  if (guardRequirementRunLock(reqId)) return;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.triggerDesignReview(reqId);
  });
  if (res) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: reqId,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "review",
    });
    await invalidateAllWorkbenchQueries();
  }
}

export async function reviseFromDesignReview(detail: RequirementDetail): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const report = detail.state.designReviewReport;
  if (!report) return;
  const lines: string[] = [
    `请结合独立异构方案评审（${report.reviewerHarness}/${report.reviewerModel} · ${report.verdict}）的意见修订技术方案：`,
    `核心结论：${report.summary}`,
  ];
  if (report.findings && report.findings.length > 0) {
    lines.push("", "待修订方案要点：");
    for (const f of report.findings.slice(0, 12)) {
      lines.push(`- [${f.severity}] ${f.id} ${f.title}${f.detail ? `：${f.detail}` : ""}`);
      if (f.suggestion) lines.push(`  建议：${f.suggestion}`);
    }
  }
  const feedback = lines.join("\n").slice(0, 1950);
  const res = await runBusy(() =>
    api.requestChanges(id, {
      feedback,
      expectedRevision: detail.state.revision,
    }),
  );
  if (res) {
    await invalidateAllWorkbenchQueries();
    await triggerActiveRun(id, "design", { message: feedback });
  }
}

export async function openDeliverModal(
  reqId: string,
  opts?: { preferredMode?: "local" | "pr" | "local_merge" },
): Promise<void> {
  if (guardRequirementRunLock(reqId)) return;
  const ui = useUiStore.getState();
  const preview = await runBusy(() => api.getDelivery(ui.activeProjectId, reqId));
  if (!preview) return;
  const candidates = preview.candidates ?? [];
  const matched = candidates.filter((c) => c.inAcceptedSnapshot).map((c) => c.path);
  const defaultSelected = matched.length > 0 ? matched : candidates.map((c) => c.path);
  const deliveryMode = preview.sandboxActive
    ? opts?.preferredMode === "pr" && preview.canCreatePr
      ? "pr"
      : preview.canMergeLocal
        ? "local_merge"
        : preview.canCreatePr
          ? "pr"
          : "local_merge"
    : preview.canCommit
      ? "local"
      : preview.canCreatePr
        ? "pr"
        : "local";
  ui.setModal({
    kind: "deliver",
    commitMessage: preview.suggestedMessage || `feat(${reqId.toLowerCase()}): deliver`,
    selectedFiles: defaultSelected,
    note: "",
    createPr: deliveryMode === "pr",
    deliveryMode,
    branchName: preview.suggestedBranch ?? `feat/${reqId.toLowerCase()}`,
    baseBranch: preview.baseBranch ?? "main",
    prTitle: preview.suggestedPrTitle ?? reqId,
  });
}

export async function rememberProjectLesson(
  lesson: string,
  source: "reject" | "accept" | "review_block" | "manual",
  requirementId?: string,
): Promise<boolean> {
  const ui = useUiStore.getState();
  const clean = lesson.trim();
  if (!clean) return false;
  const res = await runBusy(() =>
    api.appendPlaybookLesson({
      lesson: clean,
      source,
      ...(requirementId ? { requirementId } : {}),
    }),
  );
  if (res) {
    ui.showToastKey(res.added ? "playbook.savedToast" : "playbook.duplicateToast");
    return true;
  }
  return false;
}

export async function handleBannerAction(
  detail: RequirementDetail,
  actionId: string,
  opts?: { resetSandbox?: boolean },
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const rev = detail.state.revision;
  const ui = useUiStore.getState();

  switch (actionId) {
    case "dispatch_design": {
      await triggerActiveRun(id, "design");
      break;
    }
    case "approve":
    case "approve_only": {
      const res = await runBusy(() =>
        api.approve(id, {
          expectedRevision: rev,
          ...(opts?.resetSandbox ? { resetSandbox: true } : {}),
        }),
      );
      if (res) {
        await invalidateAllWorkbenchQueries();
        ui.showToastKey("toast.approved", { id });
      }
      break;
    }
    case "approve_and_implement": {
      const res = await runBusy(() =>
        api.approve(id, {
          expectedRevision: rev,
          ...(opts?.resetSandbox ? { resetSandbox: true } : {}),
        }),
      );
      if (res) {
        await invalidateAllWorkbenchQueries();
        await triggerActiveRun(id, "implement");
      }
      break;
    }
    case "fast_track":
    case "authorize_fast_track": {
      const res = await runBusy(() =>
        api.fastTrack(id, {
          expectedRevision: rev,
        }),
      );
      if (res) {
        await invalidateAllWorkbenchQueries();
        await triggerActiveRun(id, "implement");
      }
      break;
    }
    case "dispatch_implement": {
      await triggerActiveRun(id, "implement");
      break;
    }
    case "dispatch_fix": {
      await triggerActiveRun(id, "fix");
      break;
    }
    case "escalate_sota": {
      await setRequirementTierAction(detail, "sota", { dispatchFix: true });
      break;
    }
    case "dispatch_review": {
      await triggerActiveRun(id, "review");
      break;
    }
    case "dispatch_design_review": {
      await dispatchDesignReview(id);
      break;
    }
    case "dispatch_fix_review": {
      await dispatchFixFromReview(detail);
      break;
    }
    case "sync_base": {
      await syncSandboxBaseAction(id);
      break;
    }
    case "request_changes": {
      ui.setModal({
        kind: "feedback",
        feedback: "",
        dispatchAgent: true,
      });
      break;
    }
    case "revise_plan": {
      ui.setModal({
        kind: "revise_plan",
        reason: "",
        dispatchAgent: true,
      });
      break;
    }
    case "run_all_verifications": {
      const res = await executeVerify(id, { all: true });
      if (res) {
        const passed = res.runs.filter((r) => r.passed).length;
        ui.showToastKey(
          "toast.verifyDone",
          { passed, total: res.runs.length },
          passed < res.runs.length,
        );
      }
      break;
    }
    case "accept_override":
    case "accept": {
      if (!detail.validity.acceptanceGate.ok) {
        ui.setModal({
          kind: "accept_override",
          verdict: "block",
          summary: detail.validity.acceptanceGate.blockers.join("；"),
          reason: "",
          acceptedRisks: detail.validity.acceptanceGate.blockers,
        });
        break;
      }
      const report = detail.state.reviewReport;
      const revState = detail.validity.reviewValidity.effectiveState;
      const needsOverrideModal =
        Boolean(report) &&
        ((revState === "current" && (report!.verdict === "block" || report!.verdict === "concern")) ||
          (revState === "stale" && report!.verdict === "block"));
      if (needsOverrideModal && report) {
        ui.setModal({
          kind: "accept_override",
          verdict: revState === "stale" ? "stale" : report.verdict,
          summary: report.summary,
          reason: "",
          acceptedRisks: (report.findings ?? []).map((f) => `[${f.severity}] ${f.id}: ${f.title}`),
        });
        break;
      }
      ui.setModal({ kind: "accept", reason: "" });
      break;
    }
    case "reopen":
      ui.setModal({
        kind: "lifecycle",
        action: "reopen",
        reason: "",
        preserveApproval: detail.validity.approval.valid,
      });
      break;
  }
}

export async function openHandoff(reqId: string): Promise<void> {
  const ui = useUiStore.getState();
  ui.setMoreMenuOpen(false);
  await runBusy(async () => {
    const out = await api.getHandoff(reqId);
    ui.setModal({ kind: "handoff_preview", markdown: out.markdown });
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    return out;
  });
}

export async function toggleVerificationLog(reqId: string, vid: string): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.expandedLogs[vid] !== undefined) {
    ui.setExpandedLog(vid, null);
    return;
  }
  try {
    const res = await api.getEvidence(reqId, vid);
    ui.setExpandedLog(vid, res.log);
  } catch (err) {
    ui.showToastError(err);
  }
}

export async function openRunConsole(reqId: string, runId: string): Promise<void> {
  const ui = useUiStore.getState();
  const stream = useStreamStore.getState();
  stream.setSelectedRunForReq(reqId, runId);
  ui.setDrawerOpen(true);
  ui.setDrawerTab("console");
  await Promise.all([
    hydrateRunTrace(reqId, runId, false),
    hydrateRunLog(reqId, runId, false),
  ]);
}

export async function openRunAudit(reqId: string, runId: string): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.selectedId !== reqId) {
    await openRequirement(reqId);
  }
  const latestUi = useUiStore.getState();
  latestUi.setMainView("workspace");
  latestUi.setWorkspaceTab("audit");
  latestUi.setInspectedRunId(runId);
  void hydrateRunTrace(reqId, runId, false);
  void hydrateRunLog(reqId, runId, false);
}

export async function jumpToRequirementFromInsights(projectId: string | undefined, reqId: string): Promise<void> {
  const ui = useUiStore.getState();
  let targetProjectId: string | undefined;
  if (projectId) {
    const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
    const matched = hub?.projects.find((p) => p.id === projectId || p.root === projectId);
    targetProjectId = matched?.id ?? (!projectId.startsWith("/") ? projectId : undefined);
    if (targetProjectId && targetProjectId !== ui.activeProjectId) {
      await switchProject(targetProjectId);
    }
  }
  if (/^thr-[a-z0-9]{6,24}$/.test(reqId)) {
    const latestUi = useUiStore.getState();
    latestUi.setMainView("workspace");
    latestUi.setSelectedId(null);
    latestUi.setActiveThreadId(targetProjectId ?? latestUi.activeProjectId, reqId);
    latestUi.setDrawerOpen(true);
    latestUi.setDrawerTab("discuss");
    return;
  }
  await openRequirement(reqId);
}

export async function cancelRun(reqId: string, runId: string): Promise<void> {
  await api.cancelAgentRun(reqId, runId);
  useUiStore.getState().showToastKey("toast.cancelled");
}

export async function initProjectSubmit(): Promise<void> {
  const ui = useUiStore.getState();
  const res = await runBusy(() =>
    api.initProject({
      name: ui.initName.trim() || undefined,
      privacyMode: ui.initPrivacy,
      ...(ui.initOutputLanguage !== "inherit" ? { outputLanguage: ui.initOutputLanguage } : {}),
    }),
  );
  if (res) {
    await invalidateAllWorkbenchQueries();
    ui.showToastKey("toast.initialized");
  }
}

export async function submitNewRequirement(
  goalRaw: string,
  dispatchAgent: boolean,
  createGitHubIssue?: boolean,
  attachmentIds: string[] = [],
  sandboxOpts?: {
    createSandbox?: boolean;
    stackedOnReqId?: string;
    tier?: RequirementTier;
    reqKind?: RequirementKind;
    startImmediately?: boolean;
  },
): Promise<void> {
  const goal = goalRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!goal) {
    ui.showToastKey("toast.needGoal", undefined, true);
    return;
  }
  const isBugStart = sandboxOpts?.reqKind === "bug" && sandboxOpts?.startImmediately === true;
  const res = await runBusy(() =>
    api.createRequirement({
      goal,
      ...(sandboxOpts?.reqKind ? { kind: sandboxOpts.reqKind } : {}),
      ...(isBugStart ? { startImmediately: true } : {}),
      ...(sandboxOpts?.tier ? { tier: sandboxOpts.tier } : {}),
      ...(createGitHubIssue !== undefined ? { createGitHubIssue } : {}),
      ...(sandboxOpts?.createSandbox ? { createSandbox: true } : {}),
      ...(sandboxOpts?.stackedOnReqId ? { stackedOnReqId: sandboxOpts.stackedOnReqId } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    ui.setSelectedId(res.detail.state.id);
    ui.setWorkspaceTab("spec");
    if (res.githubWarning) {
      ui.showToastKey(
        "toast.createdWithIssueWarn",
        {
          id: res.detail.state.id,
          warning: resolveWarningParam(res.githubWarning, res.githubWarningRef),
        },
        true,
      );
    } else if (!dispatchAgent) {
      if (res.detail.state.github?.issue) {
        ui.showToastKey("toast.createdIssue", {
          id: res.detail.state.id,
          number: res.detail.state.github.issue.number,
        });
      } else {
        ui.showToastKey("toast.created", { id: res.detail.state.id });
      }
    }
    await invalidateAllWorkbenchQueries();
    if (dispatchAgent) {
      await triggerActiveRun(res.detail.state.id, isBugStart ? "implement" : "design");
    }
  }
}

export async function submitImportGitHubIssue(issueRefRaw: string, dispatchAgent: boolean): Promise<void> {
  const issueRef = issueRefRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!issueRef) {
    ui.showToastKey("toast.needIssueRef", undefined, true);
    return;
  }
  const res = await runBusy(() =>
    api.importGitHubIssue({
      provider: "github",
      issueRef,
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    ui.setSelectedId(res.detail.state.id);
    ui.setWorkspaceTab("spec");
    await invalidateAllWorkbenchQueries();
    const issueNumber =
      "number" in res.issue ? res.issue.number : (res.detail.state.github?.issue?.number ?? "");
    if (res.alreadyExisted) {
      ui.showToastKey("toast.issueLinkedExisting", {
        number: issueNumber,
        id: res.detail.state.id,
      });
      return;
    }
    if (dispatchAgent) {
      await triggerActiveRun(res.detail.state.id, "design");
    } else {
      ui.showToastKey("toast.createdFromIssue", {
        number: issueNumber,
        id: res.detail.state.id,
      });
    }
  }
}

export async function submitImportGiteeIssue(opts: {
  issue?: GiteeIssueItem | null;
  issueRef?: string;
  dispatchAgent: boolean;
}): Promise<void> {
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  const issueRef = opts.issueRef?.trim() ?? "";
  if (!opts.issue && !issueRef) {
    ui.showToastKey("gitee.toastNeedRef", undefined, true);
    return;
  }
  const res = await runBusy(() =>
    api.importGitHubIssue({
      provider: "gitee",
      ...(opts.issue ? { giteeIssue: opts.issue } : { issueRef }),
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    ui.setSelectedId(res.detail.state.id);
    ui.setWorkspaceTab("spec");
    await invalidateAllWorkbenchQueries();
    const ident = String(res.detail.state.github?.issue?.number ?? opts.issue?.ident ?? issueRef);
    if (res.alreadyExisted) {
      ui.showToastKey("gitee.toastLinkedExisting", { ident, id: res.detail.state.id });
      return;
    }
    if (opts.dispatchAgent) {
      await triggerActiveRun(res.detail.state.id, "design");
    } else {
      ui.showToastKey("gitee.toastCreated", { ident, id: res.detail.state.id });
    }
  }
}

export async function submitRevisePlan(
  detail: RequirementDetail,
  reasonRaw: string,
  dispatchAgent: boolean,
): Promise<void> {
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!reason) {
    ui.showToastKey("toast.needReason", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const res = await runBusy(() =>
    api.revisePlan(detail.state.id, {
      reason,
      expectedRevision: detail.state.revision,
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    await invalidateAllWorkbenchQueries();
    if (dispatchAgent) {
      await triggerActiveRun(detail.state.id, "design", { message: reason });
    } else {
      ui.showToastKey("toast.planRevised");
    }
  }
}

export async function submitFeedback(
  detail: RequirementDetail,
  feedbackRaw: string,
  dispatchAgent: boolean,
  opts?: { rememberLesson?: boolean },
): Promise<void> {
  const feedback = feedbackRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!feedback) {
    ui.showToastKey("toast.needFeedback", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const targetAction: AgentAction = detail.state.stage === "planning" ? "design" : "fix";
  const res = await runBusy(() =>
    api.requestChanges(detail.state.id, {
      feedback,
      expectedRevision: detail.state.revision,
      ...(opts?.rememberLesson ? { rememberLesson: true, lessonText: feedback } : {}),
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    await invalidateAllWorkbenchQueries();
    if (dispatchAgent) {
      await triggerActiveRun(detail.state.id, targetAction, { message: feedback });
    } else {
      ui.showToastKey("toast.changesRecordedFix");
    }
  }
}

export async function submitAcceptance(
  detail: RequirementDetail,
  draft: { reason: string; rememberLesson?: boolean; openDeliverAfter?: boolean },
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const ui = useUiStore.getState();
  const instance = ui.modalInstanceId;
  const note = draft.reason.trim();
  const res = await runBusy(() => api.accept(id, {
    expectedRevision: detail.state.revision,
    ...(note ? { note } : {}),
    ...(draft.rememberLesson ? { rememberLesson: true, lessonText: note } : {}),
  }));
  if (!res) return;
  ui.closeModal(instance);
  await invalidateAllWorkbenchQueries();
  ui.showToastKey("toast.accepted", { id });
  if (draft.openDeliverAfter) await openDeliverModal(id, { preferredMode: "local_merge" });
}

export async function submitAcceptOverride(
  detail: RequirementDetail,
  verdict: "pass" | "concern" | "block" | "stale" | "missing",
  reasonRaw: string,
  acceptedRisks: string[],
  opts?: { rememberLesson?: boolean; openDeliverAfter?: boolean },
): Promise<void> {
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  const requiresReason = verdict === "block" || verdict === "stale";
  if (requiresReason && !reason) {
    ui.showToastKey("toast.acceptOverrideReasonRequired", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const res = await runBusy(() =>
    api.accept(detail.state.id, {
      expectedRevision: detail.state.revision,
      overrideReason: reason || "已人工确认并接受当前审查风险",
      ...(acceptedRisks.length > 0 ? { acceptedRisks } : {}),
      ...(opts?.rememberLesson ? { rememberLesson: true, lessonText: reason || acceptedRisks[0] } : {}),
    }),
  );
  if (res) {
    ui.closeModal(modalInstanceId);
    await invalidateAllWorkbenchQueries();
    ui.showToastKey("toast.acceptOverrideDone", { id: detail.state.id });
    if (opts?.openDeliverAfter) {
      await openDeliverModal(detail.state.id, { preferredMode: "local_merge" });
    }
  }
}

export async function submitLifecycle(
  detail: RequirementDetail,
  action: "cancel" | "reopen",
  reasonRaw: string,
  opts?: { preserveApproval?: boolean },
): Promise<void> {
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!reason) {
    ui.showToastKey("toast.needReason", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const res = await runBusy(async () => {
    if (action === "cancel") return api.cancel(detail.state.id, { reason, expectedRevision: detail.state.revision });
    return api.reopen(detail.state.id, {
      reason,
      ...(opts?.preserveApproval ? { preserveApproval: true } : {}),
      expectedRevision: detail.state.revision,
    });
  });
  if (res) {
    ui.closeModal(modalInstanceId);
    await invalidateAllWorkbenchQueries();
    ui.showToastKey("toast.lifecycleUpdated");
  }
}

export async function submitAnnotation(
  reqId: string,
  anchor: string,
  messageRaw: string,
  mode: "ask" | "refine",
): Promise<void> {
  const msg = messageRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!msg) {
    ui.showToastKey("toast.needAnnotation", undefined, true);
    return;
  }
  if (mode === "ask") {
    const started = await sendProjectThreadMessage({
      message: msg,
      focusedReqId: reqId,
      anchor,
    });
    if (started) {
      ui.closeModal(modalInstanceId);
      ui.setDrawerOpen(true);
      ui.setDrawerTab("discuss");
    }
  } else {
    const out = await runBusy(() =>
      api.addDiscussion(reqId, { mode: "refine", kind: "annotation", anchor, message: msg }),
    );
    if (out) {
      ui.closeModal(modalInstanceId);
      ui.setDrawerOpen(true);
      ui.setDrawerTab("discuss");
      ui.showToastKey("toast.annotationQueued");
      await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    }
  }
}

export async function resolveAnnotationAction(reqId: string, ids: string[], resolved = true): Promise<void> {
  if (ids.length === 0) return;
  const out = await runBusy(() => api.resolveDiscussions(reqId, { ids, resolved }));
  if (out) {
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    useUiStore.getState().showToastKey("toast.annotationResolved");
  }
}

export async function deleteAnnotationAction(reqId: string, discId: string): Promise<void> {
  const out = await runBusy(() => api.deleteDiscussion(reqId, discId));
  if (out) {
    await queryClient.invalidateQueries({ queryKey: ["requirement"] });
    useUiStore.getState().showToastKey("toast.annotationDeleted");
  }
}

function resolveCurrentThreadIdForProject(projectId: string | null): string | null {
  const ui = useUiStore.getState();
  const projectKey = projectId || "__local__";
  const explicit = ui.activeThreadIdByProject[projectKey];
  if (explicit === null) return null;
  if (typeof explicit === "string") return explicit;
  const cached = queryClient.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId));
  return cached?.threads?.[0]?.id ?? null;
}

export function startNewProjectThread(): void {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  ui.setActiveThreadId(scope.projectId, null);
  ui.setDrawerOpen(true);
  ui.setDrawerTab("discuss");
}

function mergeThreadCache(projectId: string | null, nextThread: ProjectThread): void {
  queryClient.setQueryData<{ thread: ProjectThread }>(
    queryKeys.thread(projectId, nextThread.id),
    (prev) => {
      if (prev?.thread && prev.thread.id === nextThread.id && prev.thread.revision > nextThread.revision) {
        return prev;
      }
      return { thread: nextThread };
    },
  );
}

export async function cancelThreadRunAction(threadId: string, runId: string): Promise<void> {
  const ui = useUiStore.getState();
  try {
    await api.cancelThreadRun(threadId, runId);
    ui.showToastKey("toast.cancelled");
  } catch (err) {
    ui.showToastError(err);
  }
}

export async function renameProjectThread(
  threadId: string,
  title: string,
  expectedRevision?: number,
): Promise<boolean> {
  const clean = title.trim();
  if (!clean) return false;
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const res = await runBusy(() => api.updateThread(threadId, { title: clean, expectedRevision }));
  if (!res) return false;
  mergeThreadCache(scope.projectId, res.thread);
  await queryClient.invalidateQueries({ queryKey: ["threads"] });
  await queryClient.invalidateQueries({ queryKey: ["thread"] });
  ui.showToastKey("drawer.threadRenamed");
  return true;
}

export async function deleteProjectThreadAction(threadId: string): Promise<boolean> {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const res = await runBusy(() => api.deleteThread(threadId));
  if (!res) return false;
  const cached = queryClient.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(scope.projectId));
  const nextId = cached?.threads.find((t) => t.id !== threadId)?.id ?? null;
  ui.setActiveThreadId(scope.projectId, nextId);
  queryClient.removeQueries({ queryKey: queryKeys.thread(scope.projectId, threadId) });
  await queryClient.invalidateQueries({ queryKey: ["threads"] });
  ui.showToastKey("drawer.threadDeleted");
  return true;
}

export async function sendProjectThreadMessage(opts?: {
  message?: string;
  focusedReqId?: string | null;
  anchor?: string;
  forceFreshSession?: boolean;
  threadId?: string | null;
}): Promise<boolean> {
  const draft = useDraftStore.getState();
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const projectKey = scope.projectId || "__local__";
  const focusedReqId = (opts?.focusedReqId !== undefined ? opts.focusedReqId : ui.selectedId) || undefined;

  const rawDraft =
    opts?.message ??
    ((draft.threadDraftByProject[projectKey] ?? "").trim()
      ? draft.threadDraftByProject[projectKey]
      : focusedReqId
        ? draft.discussDraftByReq[focusedReqId] ?? ""
        : "");
  const msg = (rawDraft ?? "").trim();
  if (!msg) {
    ui.showToastKey("toast.needQuestion", undefined, true);
    return false;
  }

  let targetThreadId =
    opts?.threadId !== undefined ? opts.threadId : resolveCurrentThreadIdForProject(scope.projectId);

  if (targetThreadId && findActiveProjectThreadRun(targetThreadId)) {
    ui.showToastKey("toast.askRunning", undefined, true);
    return false;
  }

  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const override = draft.runnerOverrides.ask;
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const cachedReq = focusedReqId
    ? queryClient.getQueryData<{ detail?: RequirementDetail }>(queryKeys.requirement(scope.projectId, focusedReqId))
    : undefined;
  const reqTier: RequirementTier = cachedReq?.detail?.state.tier ?? "standard";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    "ask",
    selectedEffort,
    reqTier,
  );
  const effortCap = getModelEffortCapability(hub?.harnesses ?? [], choice.harness, choice.model);
  const effectiveEffort =
    effortCap.mode === "configurable"
      ? choice.effort && effortCap.efforts.includes(choice.effort)
        ? choice.effort
        : undefined
      : undefined;

  const anchorObj = draft.threadAnchorByProject[projectKey];
  const anchor =
    opts?.anchor ??
    (anchorObj && (!anchorObj.reqId || anchorObj.reqId === focusedReqId) ? anchorObj.anchor : undefined) ??
    (focusedReqId ? draft.discussAnchorByReq[focusedReqId] ?? undefined : undefined);

  let requestStartedAt = 0;
  const res = await runBusy(async () => {
    if (!targetThreadId) {
      const created = await api.createThread({});
      targetThreadId = created.thread.id;
      ui.setActiveThreadId(scope.projectId, targetThreadId);
    }
    if (findActiveProjectThreadRun(targetThreadId)) {
      ui.showToastKey("toast.askRunning", undefined, true);
      return null;
    }
    requestStartedAt = Date.now();
    return api.sendThreadMessage(targetThreadId, {
      message: msg,
      focusedReqId,
      anchor,
      harness: selectedRunnerKey ? choice.harness : undefined,
      model: selectedRunnerKey ? choice.model : undefined,
      reasoningEffort: effectiveEffort,
      ...(opts?.forceFreshSession ? { forceFreshSession: true } : {}),
    });
  });

  if (!res || !targetThreadId) return false;
  const resolvedThreadId = targetThreadId;
  const stream = useStreamStore.getState();
  stream.setRunStarted(
    {
      ...res.run,
      requirementId: "",
      threadId: resolvedThreadId,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
    },
    requestStartedAt,
  );
  stream.recordAskPrompt(res.run.id, {
    reqId: focusedReqId ?? "",
    threadId: resolvedThreadId,
    message: msg,
    anchor,
    forceFreshSession: opts?.forceFreshSession,
    ...(scope.projectId ? { projectId: scope.projectId } : {}),
    ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
  });

  if (!opts?.message) {
    draft.setThreadDraft(scope.projectId, "");
    draft.setThreadAnchor(scope.projectId, null);
    if (focusedReqId) {
      draft.setDiscussDraft(focusedReqId, "");
      draft.setDiscussAnchor(focusedReqId, null);
    }
  }
  ui.setDrawerOpen(true);
  ui.setDrawerTab("discuss");
  mergeThreadCache(scope.projectId, res.thread);
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["threads"] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.thread(scope.projectId, resolvedThreadId) }),
  ]);
  void queryClient.invalidateQueries({ queryKey: queryKeys.hubState }).catch(() => undefined);
  return true;
}

export async function applyThreadActionAction(
  threadId: string,
  actionId: string,
  input: {
    messageId: string;
    payload?: ThreadActionPayload;
    startDesign?: boolean;
    confirmInvalidateApproval?: boolean;
  },
): Promise<{
  ok: boolean;
  confirmInvalidateApprovalRequired?: boolean;
  requirementId?: string;
  action?: ThreadActionProposal;
}> {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  if (ui.busy) return { ok: false };
  ui.setBusy(true);
  try {
    const requestStartedAt = Date.now();
    const res = await api.applyThreadAction(threadId, actionId, input);
    mergeThreadCache(scope.projectId, res.thread);
    if (res.designRun && res.action.result?.requirementId) {
      useStreamStore.getState().setRunStarted(
        {
          ...res.designRun,
          requirementId: res.action.result.requirementId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
        },
        requestStartedAt,
      );
    }
    if (res.designStartError) {
      ui.showToast(res.designStartError, true);
    } else if (res.action.result?.warning) {
      ui.showToast(res.action.result.warning);
    } else {
      ui.showToastKey("threadAction.appliedToast");
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["threads"] }),
      queryClient.invalidateQueries({ queryKey: ["thread"] }),
      queryClient.invalidateQueries({ queryKey: ["requirements"] }),
      queryClient.invalidateQueries({ queryKey: ["requirement"] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.hubState }),
    ]);
    return { ok: true, requirementId: res.action.result?.requirementId, action: res.action };
  } catch (err) {
    if (err instanceof ApiClientError && err.details?.confirmInvalidateApprovalRequired) {
      return {
        ok: false,
        confirmInvalidateApprovalRequired: true,
        requirementId:
          typeof err.details.requirementId === "string" ? err.details.requirementId : undefined,
      };
    }
    if (err instanceof ApiClientError && err.code === "revision_conflict") {
      ui.showToastKey("toast.revisionConflict", undefined, true);
      await invalidateAllWorkbenchQueries();
      return { ok: false };
    }
    ui.showToastError(err);
    return { ok: false };
  } finally {
    useUiStore.getState().setBusy(false);
  }
}

export async function applyThreadActionsBatchAction(
  threadId: string,
  input: {
    messageId: string;
    items: Array<{
      actionId: string;
      payload?: ThreadActionPayload;
      startDesign?: boolean;
      confirmInvalidateApproval?: boolean;
    }>;
  },
): Promise<boolean> {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const requestStartedAt = Date.now();
  const res = await runBusy(() => api.applyThreadActionsBatch(threadId, input));
  if (!res) return false;
  mergeThreadCache(scope.projectId, res.thread);
  const stream = useStreamStore.getState();
  for (const item of res.results) {
    if (item.ok && item.designRun && item.action?.result?.requirementId) {
      stream.setRunStarted(
        {
          ...item.designRun,
          requirementId: item.action.result.requirementId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
        },
        requestStartedAt,
      );
    }
  }
  const okCount = res.results.filter((r) => r.ok).length;
  const failCount = res.results.length - okCount;
  if (failCount > 0) {
    const firstErr = res.results.find((r) => !r.ok)?.error?.message ?? "";
    ui.showToastKey("threadAction.batchPartialToast", { ok: okCount, fail: failCount, error: firstErr }, true);
  } else {
    ui.showToastKey("threadAction.batchAppliedToast", { count: okCount });
  }
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["threads"] }),
    queryClient.invalidateQueries({ queryKey: ["thread"] }),
    queryClient.invalidateQueries({ queryKey: ["requirements"] }),
    queryClient.invalidateQueries({ queryKey: ["requirement"] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.hubState }),
  ]);
  return okCount > 0;
}

export async function dismissThreadActionAction(
  threadId: string,
  actionId: string,
  messageId: string,
): Promise<boolean> {
  const scope = resolveRunScope();
  const res = await runBusy(() => api.dismissThreadAction(threadId, actionId, { messageId }));
  if (!res) return false;
  mergeThreadCache(scope.projectId, res.thread);
  await queryClient.invalidateQueries({ queryKey: ["threads"] });
  await queryClient.invalidateQueries({ queryKey: ["thread"] });
  return true;
}

export async function convertUpdateSpecToAnnotationAction(
  threadId: string,
  actionId: string,
  messageId: string,
  reqId: string,
  specText: string,
): Promise<boolean> {
  const ui = useUiStore.getState();
  const maxSpecSnippetChars = 28_000;
  const trimmedSpec = specText.trim();
  const boundedSpec =
    trimmedSpec.length > maxSpecSnippetChars
      ? `${trimmedSpec.slice(0, maxSpecSnippetChars)}\n\n…（规范内容已截断）`
      : trimmedSpec;
  const res = await runBusy(() =>
    api.addDiscussion(reqId, {
      mode: "refine",
      kind: "annotation",
      anchor: "spec.md",
      message: `建议更新需求规范：\n${boundedSpec}`,
    }),
  );
  if (!res) return false;
  await dismissThreadActionAction(threadId, actionId, messageId);
  await queryClient.invalidateQueries({ queryKey: ["requirement"] });
  ui.showToastKey("toast.annotationQueued");
  return true;
}

export async function runAskFromDrawer(
  reqId: string,
  override?: { message?: string; anchor?: string; forceFreshSession?: boolean },
): Promise<void> {
  await sendProjectThreadMessage({
    ...(override?.message !== undefined ? { message: override.message } : {}),
    focusedReqId: reqId || null,
    ...(override?.anchor !== undefined ? { anchor: override.anchor } : {}),
    ...(override?.forceFreshSession !== undefined ? { forceFreshSession: override.forceFreshSession } : {}),
  });
}

function resolveRefineActionForStage(stage?: Stage): "design" | "fix" | "readonly" {
  if (stage === "done" || stage === "cancelled") {
    return "readonly";
  }
  if (stage === "coding") {
    return "fix";
  }
  return "design";
}

function readCachedRequirementDetail(reqId: string): RequirementDetail | undefined {
  const ui = useUiStore.getState();
  const cached = queryClient.getQueryData<{ detail?: RequirementDetail }>(
    queryKeys.requirement(ui.activeProjectId, reqId),
  );
  return cached?.detail;
}

export async function runRefineFromDrawer(reqId: string, opts?: { annotationsOnly?: boolean }): Promise<void> {
  const draft = useDraftStore.getState();
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const projectKey = scope.projectId || "__local__";
  const detail = readCachedRequirementDetail(reqId);
  const stage = detail?.state.stage;
  const targetAction = resolveRefineActionForStage(stage);
  if (targetAction === "readonly") {
    ui.showToastKey("drawer.stageReadonly", undefined, true);
    return;
  }
  const pendingAnnotations = getPendingRefineAnnotations(detail?.state.discussions);
  const rawDraft =
    (draft.threadDraftByProject[projectKey] ?? "").trim()
      ? draft.threadDraftByProject[projectKey] ?? ""
      : draft.discussDraftByReq[reqId] ?? "";
  const msg = opts?.annotationsOnly ? "" : rawDraft.trim();
  const anchorIds = pendingAnnotations.map((a) => a.id);
  const annotationLines =
    pendingAnnotations.length > 0
      ? pendingAnnotations.map((a) => `- ${a.anchor ? `[${a.anchor}] ` : ""}${a.message}`).join("\n")
      : "";
  const summary = msg
    ? annotationLines
      ? `${msg}\n\n附待处理批注（${pendingAnnotations.length} 条）：\n${annotationLines}`
      : msg
    : pendingAnnotations.length > 0
      ? `请结合以下 ${pendingAnnotations.length} 条批注${targetAction === "fix" ? "修改代码并验证" : "修订技术方案"}：\n${annotationLines}`
      : "";
  if (!summary) {
    ui.showToastKey("toast.needRefine", undefined, true);
    return;
  }
  // 先复查主任务运行状态，避免拦截时清空讨论草稿。
  if (guardRequirementRunLock(reqId)) return;
  const started = await triggerActiveRun(reqId, targetAction, {
    message: summary,
    anchorIds,
    mode: "refine",
    runnerActionKey: "ask",
  });
  if (started && !opts?.annotationsOnly) {
    draft.setThreadDraft(scope.projectId, "");
    draft.setThreadAnchor(scope.projectId, null);
    draft.setDiscussDraft(reqId, "");
    draft.setDiscussAnchor(reqId, null);
  }
}

export async function adoptDiscussion(reqId: string, discId: string, message: string): Promise<void> {
  const ui = useUiStore.getState();
  const detail = readCachedRequirementDetail(reqId);
  const stage = detail?.state.stage;
  const targetAction = resolveRefineActionForStage(stage);
  if (targetAction === "readonly") {
    ui.showToastKey("drawer.stageReadonly", undefined, true);
    return;
  }
  if (guardRequirementRunLock(reqId)) return;
  const isReqDiscussion = Boolean(detail?.state.discussions?.some((d) => d.id === discId));
  await triggerActiveRun(reqId, targetAction, {
    message:
      targetAction === "fix"
        ? `请采纳此研讨结论并修改代码、运行验证：\n${message}`
        : `请采纳并落实此研讨结论：\n${message}`,
    ...(isReqDiscussion ? { adoptDiscussionId: discId } : {}),
    mode: "refine",
    runnerActionKey: "ask",
  });
}
