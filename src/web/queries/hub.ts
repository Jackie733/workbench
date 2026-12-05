import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { GiteeIssueFilter } from "../../core/gitee.ts";
import type { RoutingConfig } from "../../hub/types.ts";
import {
  api,
  setApiProjectScope,
  type HubProjectSummary,
  type HubStateResponse,
  type InsightsQueryFilter,
  type ProjectInfoResponse,
} from "../api.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys, runBusy } from "./client.ts";
import { hydratePendingApprovals } from "./runs.ts";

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
    queryFn: ({ signal, queryKey: [, , projectId] }) => api.getGitHubStatus(projectId, signal),
    enabled,
  });
}

export function useGiteeStatusQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.giteeStatus(activeProjectId),
    queryFn: ({ signal, queryKey: [, , projectId] }) => api.getGiteeStatus(projectId, signal),
    enabled,
  });
}

export function useGiteeImportOptionsQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.giteeImportOptions(activeProjectId),
    queryFn: ({ signal }) => api.getGiteeImportOptions(activeProjectId, signal),
    enabled,
    staleTime: 5 * 60_000,
  });
}

export function useGiteeIssuesQuery(
  activeProjectId: string | null,
  params: {
    filter: GiteeIssueFilter;
    q: string;
    statuses?: string[];
    projects?: string[];
    stateIds?: number[];
    programIds?: number[];
  },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.giteeIssues(
      activeProjectId, params.filter, "all", params.q,
      params.statuses, params.projects, params.stateIds, params.programIds,
    ),
    queryFn: ({ signal, pageParam }) => api.listGiteeIssues(activeProjectId, {
      filter: params.filter, state: "all", q: params.q,
      stateIds: params.stateIds, programIds: params.programIds, page: pageParam, perPage: 50,
    }, signal),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => lastPage.hasMore ? lastPage.page + 1 : undefined,
    enabled,
  });
}

export function useRequirementRunsQuery(activeProjectId: string | null, id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.requirementRuns(activeProjectId, id),
    queryFn: async ({ signal, queryKey: [, , projectId, requirementId] }) => {
      if (!requirementId) return [];
      const res = await api.listRequirementRuns(projectId, requirementId, signal);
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
    queryFn: ({ signal, queryKey: [, , projectId, requirementId, contextRunId] }) =>
      requirementId && contextRunId
        ? api.getAgentRunContext(projectId, requirementId, contextRunId, signal)
        : Promise.resolve({ runId: "", hasContext: false, context: null }),
    enabled: Boolean(id && runId) && enabled,
    staleTime: 15_000,
  });
}

export function useHubInsightsQuery(filter: InsightsQueryFilter, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.hubInsights(filter),
    queryFn: ({ signal }) => api.getHubInsights(filter, signal),
    enabled,
    staleTime: 10_000,
  });
}

export function useHubPricingQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.hubPricing,
    queryFn: ({ signal }) => api.getHubPricing(signal),
    enabled,
    staleTime: 15_000,
  });
}

export function resolveEffectiveRouting(
  project?: ProjectInfoResponse | null,
): RoutingConfig | null {
  return project?.project?.routing ?? project?.routing ?? null;
}

export function resetActiveProjectWorkspaceState(nextId: string | null): void {
  const ui = useUiStore.getState();
  setApiProjectScope(nextId);
  ui.setActiveProjectId(nextId);
  useDraftStore.getState().setProjectScope(nextId);
  ui.setSelectedId(null);
  ui.setInspectedRunId(null);
  ui.setSelectedDiffFile(null);
  ui.setQuery("");
  ui.setHomeScrollY(0);
  ui.setInitName("");
  useDraftStore.getState().cancelEditSpec();
  useDraftStore.getState().cancelEditDesign();
}

function applyHubState(hub: HubStateResponse, snapshotStartedAt: number): void {
  useStreamStore.getState().syncActiveRuns(hub.activeRuns, snapshotStartedAt);
  const ui = useUiStore.getState();
  if (hub.hubMode) {
    const currentValid = Boolean(ui.activeProjectId && hub.projects.some((p) => p.id === ui.activeProjectId));
    if (!currentValid) {
      const nextId = hub.activeProjectId ?? hub.projects[0]?.id ?? null;
      if (ui.activeProjectId !== nextId) {
        if (ui.activeProjectId !== null) {
          resetActiveProjectWorkspaceState(nextId);
        } else {
          setApiProjectScope(nextId);
          ui.setActiveProjectId(nextId);
          useDraftStore.getState().setProjectScope(nextId);
        }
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
  const hub = await api.getHubState({ stats: false });
  applyHubState(hub, snapshotStartedAt);
  queryClient.setQueryData(queryKeys.hubState, hub);
  void hydratePendingApprovals();
}

export function useHubStateQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.hubState,
    queryFn: async ({ signal }) => {
      // 记录请求发出时间：比它更晚到达的运行事件不能被这份快照回滚。
      const snapshotStartedAt = Date.now();
      // 项目计数由 Hub 在后台刷新，不阻塞首屏与项目切换。
      const hub = await api.getHubState({ signal, stats: false });
      applyHubState(hub, snapshotStartedAt);
      void hydratePendingApprovals();
      return hub;
    },
    enabled,
  });
}

export function useProjectQuery(activeProjectId: string | null) {
  const { data: hub } = useHubStateQuery();
  const projectId = activeProjectId ?? (hub?.hubMode ? hub.activeProjectId ?? hub.projects[0]?.id ?? null : null);
  const enabled = hub !== undefined && (!hub.hubMode || hub.projects.length > 0);
  return useQuery({
    queryKey: queryKeys.project(projectId),
    queryFn: async ({ signal, queryKey: [, requestProjectId] }) => {
      const proj = await api.getProject(requestProjectId, signal);
      const ui = useUiStore.getState();
      if (ui.activeProjectId === requestProjectId && !proj.initialized && !ui.initName) {
        const hubProjectName = hub?.projects.find((p) => p.id === requestProjectId)?.name?.trim();
        ui.setInitName(hubProjectName || proj.root.split("/").pop() || "workbench");
      }
      return proj;
    },
    enabled,
  });
}

export function useProjectSandboxesQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectSandboxes(activeProjectId),
    queryFn: ({ signal, queryKey: [, , projectId] }) => api.getProjectSandboxes(projectId, undefined, signal),
    enabled,
  });
}

export async function openRequirement(id: string): Promise<void> {
  const ui = useUiStore.getState();
  const scrollEl = typeof document !== "undefined" ? document.querySelector(".sb-req-scroll") : null;
  if (scrollEl) {
    ui.setHomeScrollY(scrollEl.scrollTop);
  }
  ui.setMainView("workspace");
  ui.setThreadFocusMode(false);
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
  ui.setSuppressDefaultSelection(true);
  ui.setSelectedId(null);
  ui.setMainView("workspace");
  const savedY = ui.homeScrollY;
  const isMobile = typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
  if (isMobile) {
    ui.setSidebarOpen(true);
  } else {
    ui.setDesktopSidebarOpen(true);
  }
  void queryClient.invalidateQueries({ queryKey: ["requirements", ui.activeProjectId] });
  requestAnimationFrame(() => {
    const scrollEl = typeof document !== "undefined" ? document.querySelector(".sb-req-scroll") : null;
    if (scrollEl && savedY > 0) scrollEl.scrollTop = savedY;
  });
}

export function cacheProjectActivation(pid: string, lastOpenedAt: number): void {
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
    await queryClient.cancelQueries({ queryKey: ["requirements", ui.activeProjectId] });
    setApiProjectScope(pid);
    ui.setActiveProjectId(pid);
    useDraftStore.getState().setProjectScope(pid);
    ui.setSelectedId(null);
    ui.setInspectedRunId(null);
    ui.setSelectedDiffFile(null);
    ui.setQuery("");
    ui.setHomeScrollY(0);
    ui.setInitName("");
    cacheProjectActivation(pid, project.lastOpenedAt);
  });
}

export async function openAddProjectModal(): Promise<void> {
  const ui = useUiStore.getState();
  ui.setSidebarOpen(false);
  try {
    const browse = await api.browseFs();
    ui.setModal({
      kind: "add_project",
      browse,
      pathInput: browse.currentPath,
      nameInput: "",
      initPrivacy: "local",
    });
  } catch (err) {
    ui.setModal({ kind: "add_project", browse: null, pathInput: "", nameInput: "", initPrivacy: "local" });
    ui.showToastError(err);
  }
}

export async function openEditProjectModal(
  project: Pick<HubProjectSummary, "id" | "name" | "root">,
): Promise<void> {
  const ui = useUiStore.getState();
  ui.setSidebarOpen(false);
  try {
    const browse = await api.browseFs(project.root).catch(() => api.browseFs());
    ui.setModal({
      kind: "edit_project",
      projectId: project.id,
      originalName: project.name,
      originalRoot: project.root,
      nameInput: project.name,
      pathInput: project.root,
      browse,
    });
  } catch (err) {
    ui.setModal({
      kind: "edit_project",
      projectId: project.id,
      originalName: project.name,
      originalRoot: project.root,
      nameInput: project.name,
      pathInput: project.root,
      browse: null,
    });
    ui.showToastError(err);
  }
}

export async function logoutSession(): Promise<void> {
  const session = await api.logout();
  await queryClient.cancelQueries({ queryKey: queryKeys.authStatus });
  queryClient.setQueryData(queryKeys.authStatus, { required: true, ...session });
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth" });
}

export async function initProjectSubmit(): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const res = await runBusy(() =>
    api.initProject({
      name: ui.initName.trim() || undefined,
      privacyMode: ui.initPrivacy,
      ...(ui.initOutputLanguage !== "inherit" ? { outputLanguage: ui.initOutputLanguage } : {}),
    }, requestProjectId),
  );
  if (res) {
    ui.showToastKey("toast.initialized");
  }
}
