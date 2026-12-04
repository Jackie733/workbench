import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, MoreHorizontal, Star, X } from "lucide-react";
import { api, type HubProjectSummary, type HubStateResponse } from "../api.ts";
import { t } from "../i18n.ts";
import { useCollapsePhase } from "../lib/utils.ts";
import {
  openAddProjectModal,
  openEditProjectModal,
  queryClient,
  queryKeys,
  resetActiveProjectWorkspaceState,
  resolveEffectiveRouting,
  switchProject,
  useHubStateQuery,
  useProjectQuery,
} from "../queries.ts";
import { groupHubProjects, type ProjectGroupMode, type ProjectSortMode } from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, useUiStore } from "../stores/uiStore.ts";
import { BrandMark } from "./BrandMark.tsx";
import { HomeView } from "./HomeView.tsx";
import { Icon } from "./Icon.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";

function computeMaxSidebarWidth(layoutEl: HTMLElement | null): number {
  const viewportW = layoutEl?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 1280);
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.floor(viewportW * 0.42)));
}

function clampSidebarWidth(width: number, maxWidth: number): number {
  return Math.min(Math.max(Math.round(width), MIN_SIDEBAR_WIDTH), Math.max(MIN_SIDEBAR_WIDTH, maxWidth));
}


export function HubSidebar({ layoutRef }: { layoutRef?: RefObject<HTMLDivElement | null> }) {
  const language = useUiStore((s) => s.language);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const desktopSidebarOpen = useUiStore((s) => s.desktopSidebarOpen);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const projectSort = useUiStore((s) => s.projectSort);
  const projectGroup = useUiStore((s) => s.projectGroup);
  const projectsCollapsed = useUiStore((s) => s.projectsCollapsed);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const setProjectSort = useUiStore((s) => s.setProjectSort);
  const setProjectGroup = useUiStore((s) => s.setProjectGroup);
  const setProjectsCollapsed = useUiStore((s) => s.setProjectsCollapsed);
  const setModal = useUiStore((s) => s.setModal);

  const [pendingPins, setPendingPins] = useState(() => new Map<string, boolean>());
  const [deleteTarget, setDeleteTarget] = useState<HubProjectSummary | null>(null);
  const resizerRef = useRef<HTMLDivElement | null>(null);
  const [maxWidth, setMaxWidth] = useState<number>(MAX_SIDEBAR_WIDTH);
  const recentSnapshotRef = useRef<Map<string, number>>(new Map());
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingApprovalsByRun = useStreamStore((s) => s.pendingApprovalsByRun);
  const lastApprovalsSnapshotStartedAt = useStreamStore((s) => s.lastApprovalsSnapshotStartedAt);

  const getProjectApprovalCount = (p: HubProjectSummary): number => {
    let liveCount = 0;
    for (const list of Object.values(pendingApprovalsByRun)) {
      for (const item of list) {
        if (item.projectId === p.id || item.root === p.root) {
          liveCount += 1;
        }
      }
    }
    if (liveCount > 0) return liveCount;
    return lastApprovalsSnapshotStartedAt === 0 ? (p.waitingApprovalCount ?? 0) : 0;
  };

  const syncSidebarCssWidth = useCallback(
    (preferredWidth: number) => {
      const layoutEl = layoutRef?.current ?? null;
      const nextMax = computeMaxSidebarWidth(layoutEl);
      const effective = clampSidebarWidth(preferredWidth, nextMax);
      setMaxWidth(nextMax);
      if (layoutEl) {
        layoutEl.style.setProperty("--sidebar-w", `${effective}px`);
      }
      return { nextMax, effective };
    },
    [layoutRef],
  );

  useLayoutEffect(() => {
    syncSidebarCssWidth(sidebarWidth);
  }, [sidebarWidth, syncSidebarCssWidth]);

  useEffect(() => {
    const layoutEl = layoutRef?.current ?? null;
    if (!layoutEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncSidebarCssWidth(useUiStore.getState().sidebarWidth);
    });
    observer.observe(layoutEl);
    return () => observer.disconnect();
  }, [layoutRef, syncSidebarCssWidth]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const layoutEl = layoutRef?.current ?? null;
    const resizerEl = resizerRef.current;
    if (!layoutEl || !resizerEl || !desktopSidebarOpen) return;
    e.preventDefault();

    const startX = e.clientX;
    const startMax = computeMaxSidebarWidth(layoutEl);
    const startWidth = clampSidebarWidth(useUiStore.getState().sidebarWidth, startMax);
    let latestWidth = startWidth;
    let rafId = 0;

    resizerEl.setPointerCapture(e.pointerId);
    layoutEl.setAttribute("data-resizing", "true");
    resizerEl.setAttribute("data-dragging", "true");

    const applyWidth = (w: number) => {
      layoutEl.style.setProperty("--sidebar-w", `${w}px`);
    };

    const onMove = (ev: PointerEvent) => {
      const delta = ev.clientX - startX;
      const currentMax = computeMaxSidebarWidth(layoutEl);
      latestWidth = clampSidebarWidth(startWidth + delta, currentMax);
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          applyWidth(latestWidth);
        });
      }
    };

    const finish = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      resizerEl.removeEventListener("pointermove", onMove);
      resizerEl.removeEventListener("pointerup", finish);
      resizerEl.removeEventListener("pointercancel", finish);
      layoutEl.removeAttribute("data-resizing");
      resizerEl.removeAttribute("data-dragging");
      applyWidth(latestWidth);
      setSidebarWidth(latestWidth);
    };

    resizerEl.addEventListener("pointermove", onMove);
    resizerEl.addEventListener("pointerup", finish);
    resizerEl.addEventListener("pointercancel", finish);
  };

  const handleResizeDoubleClick = () => {
    const layoutEl = layoutRef?.current ?? null;
    const currentMax = computeMaxSidebarWidth(layoutEl);
    setSidebarWidth(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, currentMax));
  };

  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const layoutEl = layoutRef?.current ?? null;
    const currentMax = computeMaxSidebarWidth(layoutEl);
    const effective = clampSidebarWidth(sidebarWidth, currentMax);
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setSidebarWidth(clampSidebarWidth(effective + step, currentMax));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSidebarWidth(clampSidebarWidth(effective - step, currentMax));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSidebarWidth(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, currentMax));
    }
  };

  const { data: hub } = useHubStateQuery();
  const { data: project, isLoading: projectLoading } = useProjectQuery(activeProjectId);

  const isHub = Boolean(hub?.hubMode);
  const projects = hub?.projects ?? [];

  const activeSummary =
    projects.find((p) => p.id === activeProjectId || (activeProjectId === null && p.root === project?.root)) ??
    projects[0] ??
    null;
  const noHubProject = Boolean(isHub && projects.length === 0);
  const projectPending = projectLoading && !project;
  const showReqNav = Boolean((project?.initialized || projectPending) && !noHubProject);


  const updateProjectMeta = useMutation({
    mutationFn: api.updateHubProjectMeta,
    onSuccess: async (_, { projectId, pinned }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.hubState });
      queryClient.setQueryData<HubStateResponse>(queryKeys.hubState, (hub) => hub && ({
        ...hub,
        projects: hub.projects.map((item) => item.id === projectId ? { ...item, pinned } : item),
      }));
    },
    onError: (_, { pinned }) => {
      useUiStore.getState().showToastKey(pinned ? "sidebar.pinFailed" : "sidebar.unpinFailed", undefined, true);
    },
    onSettled: (_, __, { projectId }) => {
      setPendingPins((previous) => {
        const next = new Map(previous);
        next.delete(projectId);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
    },
  });

  const deleteProject = useMutation({
    mutationFn: (target: { id: string; name: string }) => api.removeHubProject(target.id),
    onSuccess: (res, removed) => {
      setDeleteTarget(null);
      recentSnapshotRef.current.delete(removed.id);
      const ui = useUiStore.getState();
      const wasActive =
        ui.activeProjectId === removed.id ||
        (ui.activeProjectId === null && hub?.activeProjectId === removed.id);
      if (wasActive) {
        resetActiveProjectWorkspaceState(res.activeProjectId);
      }
      ui.showToastKey("removeProject.removed", { name: removed.name });
    },
    onError: (err) => {
      useUiStore.getState().showToastError(err);
    },
  });

  const targetRunning = Boolean(
    deleteTarget &&
      ((projects.find((item) => item.id === deleteTarget.id)?.runningCount ?? deleteTarget.runningCount) > 0 ||
        Object.values(activeRuns).some((r) => r.projectId === deleteTarget.id || r.root === deleteTarget.root)),
  );


  const harnesses = hub?.harnesses ?? [];
  const installedHarnesses = harnesses.filter((h) => h.installed);
  const routing = resolveEffectiveRouting(project);
  const desktopPhase = useCollapsePhase(desktopSidebarOpen, 245, 195);
  const desktopCls =
    desktopPhase === "open"
      ? "desktop-open"
      : desktopPhase === "opening"
        ? "desktop-opening"
        : desktopPhase === "entering"
          ? "desktop-collapsed entering"
          : desktopPhase === "closing"
            ? "desktop-collapsed closing"
            : "desktop-collapsed settled";

  const leadLabel = routing?.defaultLead?.primary
    ? `${routing.defaultLead.primary.harness}/${routing.defaultLead.primary.model}`
    : t(language, "sidebar.routing");

  // 仅在首次见到项目时记录会话快照；点击切换项目不会重排项目队列。
  for (const p of projects) {
    if (!recentSnapshotRef.current.has(p.id)) {
      recentSnapshotRef.current.set(p.id, p.lastOpenedAt);
    }
  }
  const projectSections = groupHubProjects(
    projects,
    projectGroup,
    projectSort,
    language,
    recentSnapshotRef.current,
  );

  const renderProjectRow = (p: HubProjectSummary) => {
    const active = p.id === activeProjectId || (activeProjectId === null && p.root === project?.root);
    const pendingPin = pendingPins.get(p.id);
    const pinned = pendingPin ?? Boolean(p.pinned);
    const approvalCount = getProjectApprovalCount(p);
    return (
      <div key={p.id}>
        <div
          className={`sb-item ${active ? "active" : ""}`}
          data-action="switch-project"
          data-id={p.id}
          data-testid={`hub-project-${p.id}`}
          title={p.root}
          onClick={() => void switchProject(p.id)}
        >
          <div className="sb-item-main">
            <span
              className={`sb-dot ${
                approvalCount > 0
                  ? "approval-pending"
                  : p.runningCount > 0
                    ? "running"
                    : p.statsPending
                      ? ""
                      : p.initialized
                        ? "ready"
                        : "uninit"
              }`}
            />
            <span className="sb-item-name">{p.name}</span>
          </div>
          <div className="sb-item-badges">
            {approvalCount > 0 && (
              <Badge
                size="sm"
                variant="error"
                className="sb-badge approval"
                data-testid={`hub-project-approval-badge-${p.id}`}
                title={t(language, "approval.sidebarTitle", { count: approvalCount })}
              >
                {approvalCount}
              </Badge>
            )}
            {!p.statsPending && p.decisionCount > 0 && (
              <Badge size="sm" variant="warning" className="sb-badge warn" title={t(language, "sidebar.decisionTitle")}>
                {p.decisionCount}
              </Badge>
            )}
            {p.statsPending ? null : !p.initialized ? (
              <Badge size="sm" variant="outline" className="sb-badge text-muted-foreground">{t(language, "sidebar.uninitialized")}</Badge>
            ) : p.activeCount > 0 ? (
              <Badge size="sm" variant="secondary" className="sb-badge">{p.activeCount}</Badge>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="sb-meta-btn sb-pin-btn aria-busy:cursor-progress"
              data-testid={`pin-project-${p.id}`}
              title={t(language, pinned ? "sidebar.unpin" : "sidebar.pin")}
              aria-label={t(language, "sidebar.pin")}
              aria-pressed={pinned}
              aria-busy={pendingPin !== undefined || undefined}
              aria-disabled={pendingPin !== undefined || undefined}
              onClick={(e) => {
                e.stopPropagation();
                if (pendingPin !== undefined) return;
                setPendingPins((previous) => new Map(previous).set(p.id, !pinned));
                updateProjectMeta.mutate({ projectId: p.id, pinned: !pinned });
              }}
            >
              <Icon icon={Star} size={14} />
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="sb-meta-btn sb-more-btn"
                    data-testid={`project-menu-${p.id}`}
                    title={t(language, "sidebar.projectActions")}
                    aria-label={t(language, "sidebar.projectActionsName", { name: p.name })}
                    onClick={(e) => e.stopPropagation()}
                  />
                }
              >
                <Icon icon={MoreHorizontal} size={14} />
              </MenuTrigger>
              <MenuPopup align="end" onClick={(e) => e.stopPropagation()}>
                <MenuItem
                  nativeButton
                  render={<button type="button" data-testid={`edit-project-${p.id}`} />}
                  onClick={(e) => {
                    e.stopPropagation();
                    void openEditProjectModal(p);
                  }}
                >
                  {t(language, "sidebar.editProject")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  nativeButton
                  variant="destructive"
                  render={<button type="button" data-testid={`delete-project-${p.id}`} />}
                  onClick={(e) => {
                    e.stopPropagation();
                    setDeleteTarget(p);
                  }}
                >
                  {t(language, "sidebar.removeProject")}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>
      </div>
    );
  };

  return (
    <>
      {sidebarOpen && (
        <div
          className="sidebar-backdrop mobile-only"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside
        className={`sidebar ${sidebarOpen ? "open" : ""} ${desktopCls}`}
        data-testid="hub-sidebar"
      >
        <div className="sidebar-inner">
          <div className="sb-brand mobile-only">
            <div className="sb-brand-title">
              <BrandMark />
              <span>Workbench</span>
            </div>
            <Button
              className="sb-close-btn"
              size="icon-xs"
              type="button"
              variant="ghost"
              title={t(language, "sidebar.collapse")}
              aria-label={t(language, "sidebar.collapse")}
              onClick={() => setSidebarOpen(false)}
            >
              <Icon icon={X} />
            </Button>
          </div>

          {isHub && (
            <div className="sb-section sb-projects-section">
              <div className="sb-head">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="toggle-projects-collapse-btn"
                  aria-expanded={!projectsCollapsed}
                  title={projectsCollapsed ? t(language, "sidebar.expandProjects") : t(language, "sidebar.collapseProjects")}
                  className="px-1 py-0.5 min-w-0"
                  onClick={() => setProjectsCollapsed(!projectsCollapsed)}
                >
                  <Icon icon={projectsCollapsed ? ChevronRight : ChevronDown} size={14} />
                  <span>
                    {t(language, "sidebar.localProjects", {
                      count: projects.length,
                    })}
                  </span>
                </Button>
                <Button
                  size="xs"
                  type="button"
                  variant="ghost"
                  data-action="open-add-project"
                  data-testid="add-project-btn"
                  title={t(language, "sidebar.addTitle")}
                  onClick={() => void openAddProjectModal()}
                >
                  {t(language, "sidebar.add")}
                </Button>
              </div>

              {projectsCollapsed ? (
                activeSummary && (() => {
                  const activeApprovalCount = getProjectApprovalCount(activeSummary);
                  return (
                    <div
                      className="sb-item active sb-project-collapsed-pill"
                      onClick={() => setProjectsCollapsed(false)}
                      title={t(language, "sidebar.expandProjects")}
                    >
                      <div className="sb-item-main">
                        <span
                          className={`sb-dot ${
                            activeApprovalCount > 0
                              ? "approval-pending"
                              : activeSummary.runningCount > 0
                                ? "running"
                                : activeSummary.statsPending
                                  ? ""
                                  : activeSummary.initialized
                                    ? "ready"
                                    : "uninit"
                          }`}
                        />
                        <span className="sb-item-name">{activeSummary.name}</span>
                      </div>
                      <div className="sb-item-badges">
                        {activeApprovalCount > 0 && (
                          <Badge
                            size="sm"
                            variant="error"
                            className="sb-badge approval"
                            data-testid={`hub-project-approval-badge-${activeSummary.id}`}
                            title={t(language, "approval.sidebarTitle", { count: activeApprovalCount })}
                          >
                            {activeApprovalCount}
                          </Badge>
                        )}
                        {!activeSummary.statsPending && activeSummary.decisionCount > 0 && (
                          <Badge size="sm" variant="warning" className="sb-badge warn">{activeSummary.decisionCount}</Badge>
                        )}
                        {!activeSummary.statsPending && activeSummary.activeCount > 0 && (
                          <Badge size="sm" variant="secondary" className="sb-badge">{activeSummary.activeCount}</Badge>
                        )}
                      </div>
                    </div>
                  );
                })()
              ) : (
                <>
                  {projects.length > 0 && (
                    <div className="sb-project-controls">
                      <SimpleSelect
                        aria-label={t(language, "sidebar.sort.label")}
                        className="w-full min-w-0 text-xs"
                        data-testid="project-sort-select"
                        options={[
                          { value: "attention", label: t(language, "sidebar.sort.attention") },
                          { value: "recent", label: t(language, "sidebar.sort.recent") },
                          { value: "name", label: t(language, "sidebar.sort.name") },
                          { value: "added", label: t(language, "sidebar.sort.added") },
                        ]}
                        size="sm"
                        value={projectSort}
                        onValueChange={(next) => {
                          const nextSort = next as ProjectSortMode;
                          if (nextSort === "recent") {
                            const refreshed = new Map<string, number>();
                            for (const proj of projects) refreshed.set(proj.id, proj.lastOpenedAt);
                            recentSnapshotRef.current = refreshed;
                          }
                          setProjectSort(nextSort);
                        }}
                      />
                      <SimpleSelect
                        aria-label={t(language, "sidebar.group.label")}
                        className="w-full min-w-0 text-xs"
                        data-testid="project-group-select"
                        options={[
                          { value: "none", label: t(language, "sidebar.group.none") },
                          { value: "status", label: t(language, "sidebar.group.status") },
                        ]}
                        size="sm"
                        value={projectGroup}
                        onValueChange={(next) => setProjectGroup(next as ProjectGroupMode)}
                      />
                    </div>
                  )}

                  <ScrollArea className="sb-project-scroll h-auto" overscrollContain scrollbarGutter>
                    <div className="sb-list" data-testid="hub-project-list">
                    {projects.length === 0 ? (
                      <div className="muted xs" style={{ padding: "6px 8px" }}>
                        {t(language, "sidebar.empty")}
                      </div>
                    ) : (
                      projectSections.map((section) => (
                        <div key={section.key}>
                          {section.label && (
                            <div className="sb-group-head" data-testid={`project-group-${section.key}`}>
                              {section.label} ({section.projects.length})
                            </div>
                          )}
                          {section.projects.map(renderProjectRow)}
                        </div>
                      ))
                    )}
                    </div>
                  </ScrollArea>
                </>
              )}
            </div>
          )}

          {showReqNav && (
            <div className="sb-section sb-req-container">
              <HomeView />
            </div>
          )}

          {isHub && (
            <div className="sb-section sb-section-bottom sb-footer-compact">

              <div className="sb-head">
                <span>
                  {t(language, "sidebar.routing")}
                </span>
                <Button
                  size="xs"
                  type="button"
                  variant="ghost"
                  data-action="open-routing"
                  data-testid="sidebar-routing-btn"
                  onClick={() =>
                    setModal({
                      kind: "routing",
                      tab: "routing",
                      draft: null,
                    })
                  }
                >
                  {t(language, "sidebar.configure")}
                </Button>
              </div>
              <div className="sb-preset-pill">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="status-dot info" aria-hidden="true" />
                  <span className="truncate font-mono text-xs font-medium text-foreground max-w-[145px]">
                    {leadLabel}
                  </span>
                </div>
                <span className="muted text-xs tabular-nums shrink-0">
                  {t(language, "sidebar.harnessesReady", {
                    ready: installedHarnesses.length,
                    total: harnesses.length,
                  })}
                </span>
              </div>
            </div>
          )}
        </div>
        {desktopSidebarOpen && (
          <div
            ref={resizerRef}
            className="sidebar-resizer"
            data-testid="sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t(language, "sidebar.resizeAria")}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={maxWidth}
            aria-valuenow={clampSidebarWidth(sidebarWidth, maxWidth)}
            title={t(language, "sidebar.resizeTitle")}
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onDoubleClick={handleResizeDoubleClick}
            onKeyDown={handleResizeKeyDown}
          />
        )}
      </aside>
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open, event) => {
          if (deleteProject.isPending) {
            event.cancel();
          } else if (!open) {
            setDeleteTarget(null);
          }
        }}
      >
        <AlertDialogPopup data-testid="remove-project-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget ? t(language, "removeProject.title", { name: deleteTarget.name }) : ""}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(language, "removeProject.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteTarget && (
            <div className="space-y-2.5 px-6 pb-5 text-sm">
              <div className="rounded-lg border bg-muted/45 px-3 py-2 font-mono text-xs break-all text-muted-foreground">
                {deleteTarget.root}
              </div>
              {targetRunning && (
                <p className="text-xs text-destructive-foreground" data-testid="remove-project-running-warn" role="alert">
                  {t(language, "removeProject.runningWarn")}
                </p>
              )}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={deleteProject.isPending}
              render={<Button type="button" variant="ghost" data-testid="remove-project-cancel-btn" />}
            >
              {t(language, "common.cancel")}
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              data-testid="remove-project-confirm-btn"
              loading={deleteProject.isPending}
              disabled={!deleteTarget || deleteProject.isPending || targetRunning}
              onClick={() => {
                if (deleteTarget && !targetRunning) {
                  deleteProject.mutate({ id: deleteTarget.id, name: deleteTarget.name });
                }
              }}
            >
              {t(language, "removeProject.confirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
