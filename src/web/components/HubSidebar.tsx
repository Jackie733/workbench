import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useMutation } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, FolderPlus, ListFilter, MessageCirclePlus, MessageSquarePlus, MoreHorizontal, Pencil, Pin, PinOff, Search, SlidersHorizontal, Star, Trash2, X, Zap } from "lucide-react";
import { api, type HubProjectSummary, type HubStateResponse } from "../api.ts";
import { t, translateRef } from "../i18n.ts";
import { useCollapsePhase } from "../lib/utils.ts";
import {
  openAddProjectModal,
  openEditProjectModal,
  openRequirement,
  queryClient,
  queryKeys,
  resetActiveProjectWorkspaceState,
  resolveEffectiveRouting,
  startNewProjectThread,
  switchProject,
  useHubStateQuery,
  useProjectQuery,
  useRequirementsQuery,
} from "../queries.ts";
import {
  filterRequirementsByScope,
  groupHubProjects,
  isBlockingDecisionRequirement,
  partitionPendingDecisions,
  type ProjectGroupMode,
  type ProjectSortMode,
  type Scope,
} from "../state.ts";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover.tsx";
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
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const scope = useUiStore((s) => s.scope);
  const query = useUiStore((s) => s.query);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const setProjectSort = useUiStore((s) => s.setProjectSort);
  const setProjectGroup = useUiStore((s) => s.setProjectGroup);
  const setScope = useUiStore((s) => s.setScope);
  const setQuery = useUiStore((s) => s.setQuery);
  const setModal = useUiStore((s) => s.setModal);

  const [pendingPins, setPendingPins] = useState(() => new Map<string, boolean>());
  const [deleteTarget, setDeleteTarget] = useState<HubProjectSummary | null>(null);
  const [inboxCollapsed, setInboxCollapsed] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<string>>(() => new Set());
  const [localTreeExpanded, setLocalTreeExpanded] = useState(true);
  const prevEffectiveProjectIdRef = useRef<string | null>(null);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const treeScrollTopRef = useRef(0);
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
  const { data: allReqList } = useRequirementsQuery(activeProjectId, "all", Boolean(project?.initialized));

  const isHub = Boolean(hub?.hubMode);
  const projects = hub?.projects ?? [];

  const activeSummary =
    projects.find((p) => p.id === activeProjectId || (activeProjectId === null && p.root === project?.root)) ??
    projects[0] ??
    null;
  const effectiveProjectId = activeProjectId ?? activeSummary?.id ?? null;
  const noHubProject = Boolean(isHub && projects.length === 0);
  const projectPending = projectLoading && !project;
  const showReqNav = Boolean((project?.initialized || projectPending) && !noHubProject);

  useEffect(() => {
    if (effectiveProjectId && effectiveProjectId !== prevEffectiveProjectIdRef.current) {
      prevEffectiveProjectIdRef.current = effectiveProjectId;
      setExpandedProjectIds((prev) => {
        if (prev.has(effectiveProjectId)) return prev;
        const next = new Set(prev);
        next.add(effectiveProjectId);
        return next;
      });
    } else if (!effectiveProjectId) {
      prevEffectiveProjectIdRef.current = null;
    }
  }, [effectiveProjectId]);

  useLayoutEffect(() => {
    if (treeScrollRef.current && treeScrollTopRef.current > 0 && Math.abs(treeScrollRef.current.scrollTop - treeScrollTopRef.current) > 2) {
      treeScrollRef.current.scrollTop = treeScrollTopRef.current;
    }
  }, [projects.length, scope, expandedProjectIds.size]);

  const ensureProjectExpanded = useCallback((projectId: string) => {
    setExpandedProjectIds((prev) => {
      if (prev.has(projectId)) return prev;
      const next = new Set(prev);
      next.add(projectId);
      return next;
    });
  }, []);

  const toggleProjectExpanded = useCallback((projectId: string) => {
    setExpandedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      return next;
    });
  }, []);

  const handleProjectRowClick = useCallback((p: HubProjectSummary) => {
    ensureProjectExpanded(p.id);
    void switchProject(p.id);
  }, [ensureProjectExpanded]);

  const handleNewReqInProject = useCallback(async (p: HubProjectSummary) => {
    ensureProjectExpanded(p.id);
    if (p.id !== effectiveProjectId) {
      await switchProject(p.id);
    }
    useUiStore.getState().setModal({ kind: "new_req", goal: "" });
  }, [effectiveProjectId, ensureProjectExpanded]);

  const handleNewThreadInProject = useCallback(async (p: HubProjectSummary) => {
    ensureProjectExpanded(p.id);
    if (p.id !== effectiveProjectId) {
      await switchProject(p.id);
    }
    startNewProjectThread();
  }, [effectiveProjectId, ensureProjectExpanded]);

  const scopeLabel = (sc: Scope) =>
    sc === "active"
      ? t(language, "home.scope.active")
      : sc === "decisions"
        ? t(language, "home.scope.decisions")
        : sc === "done"
          ? t(language, "home.scope.done")
          : t(language, "home.scope.all");

  const inboxItems = useMemo(() => {
    interface SidebarInboxEntry {
      key: string;
      title: string;
      sub: string;
      badgeLabel: string;
      badgeVariant: "error" | "warning";
      onSelect: () => Promise<void>;
    }

    const entries: SidebarInboxEntry[] = [];
    const seenApprovalReqKeys = new Set<string>();
    const seenProjectApprovalIds = new Set<string>();

    const approvalGroups = new Map<
      string,
      {
        proj: HubProjectSummary | null;
        requirementId: string;
        count: number;
        hasHigh: boolean;
      }
    >();

    for (const list of Object.values(pendingApprovalsByRun)) {
      for (const item of list) {
        const proj =
          projects.find(
            (p) => (item.projectId && p.id === item.projectId) || (item.root && p.root === item.root),
          ) ??
          (item.root && project?.root && item.root === project.root ? activeSummary : null) ??
          (!item.projectId && !item.root ? activeSummary : null);
        const projKey = proj?.id ?? item.projectId ?? item.root ?? "local";
        const reqId = item.requirementId || "";
        const groupKey = `${projKey}::${reqId}`;
        const existing = approvalGroups.get(groupKey);
        if (existing) {
          existing.count += 1;
          if (item.riskLevel === "high") existing.hasHigh = true;
        } else {
          approvalGroups.set(groupKey, {
            proj,
            requirementId: reqId,
            count: 1,
            hasHigh: item.riskLevel === "high",
          });
        }
      }
    }

    for (const [groupKey, group] of approvalGroups.entries()) {
      seenApprovalReqKeys.add(`${group.proj?.id ?? effectiveProjectId ?? ""}::${group.requirementId}`);
      if (group.proj?.id) seenProjectApprovalIds.add(group.proj.id);
      const isOtherProject = Boolean(group.proj && group.proj.id !== effectiveProjectId);
      const title = group.requirementId
        ? isOtherProject && group.proj
          ? `${group.proj.name} · ${group.requirementId}`
          : group.requirementId
        : group.proj?.name ?? t(language, "sidebar.inboxTitle");

      entries.push({
        key: `apr-${groupKey}`,
        title,
        sub: t(language, "sidebar.inboxApprovalSub", { count: group.count }),
        badgeLabel: t(language, "sidebar.inboxApprovalBadge"),
        badgeVariant: group.hasHigh ? "error" : "warning",
        onSelect: async () => {
          if (group.proj && group.proj.id !== useUiStore.getState().activeProjectId) {
            await switchProject(group.proj.id);
          }
          if (group.requirementId) {
            await openRequirement(group.requirementId);
          }
          const ui = useUiStore.getState();
          ui.setDrawerTab("console");
          ui.setDrawerOpen(true);
        },
      });
    }

    if (project?.initialized && allReqList?.items) {
      const activeBase = filterRequirementsByScope(allReqList.items, "active");
      const { humanPending } = partitionPendingDecisions(
        activeBase,
        Object.values(activeRuns),
        activeProjectId,
      );
      for (const item of humanPending) {
        if (seenApprovalReqKeys.has(`${effectiveProjectId ?? ""}::${item.id}`)) continue;
        const isBlocking = isBlockingDecisionRequirement(item);
        entries.push({
          key: `dec-${effectiveProjectId ?? "local"}-${item.id}`,
          title: `${item.id} · ${item.title}`,
          sub: translateRef(
            language,
            item.decisionReasonKey,
            item.decisionReason ?? t(language, "home.decisionFallback"),
            item.decisionReasonParams,
          ),
          badgeLabel: t(language, "sidebar.inboxDecisionBadge"),
          badgeVariant: isBlocking ? "error" : "warning",
          onSelect: async () => {
            await openRequirement(item.id);
          },
        });
      }
    }

    for (const p of projects) {
      if (p.id === activeSummary?.id || p.statsPending || p.decisionCount <= 0) continue;
      if (seenProjectApprovalIds.has(p.id)) continue;
      entries.push({
        key: `proj-${p.id}`,
        title: p.name,
        sub: t(language, "sidebar.inboxProjectPendingSub", { count: p.decisionCount }),
        badgeLabel: t(language, "sidebar.inboxDecisionBadge"),
        badgeVariant: "warning",
        onSelect: async () => {
          await switchProject(p.id);
          useUiStore.getState().setScope("decisions");
        },
      });
    }

    return entries.slice(0, 6);
  }, [
    activeProjectId,
    activeRuns,
    activeSummary,
    allReqList?.items,
    effectiveProjectId,
    language,
    pendingApprovalsByRun,
    project?.initialized,
    project?.root,
    projects,
  ]);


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

  const renderProjectNode = (p: HubProjectSummary) => {
    const active = p.id === activeProjectId || (activeProjectId === null && p.root === project?.root);
    const pendingPin = pendingPins.get(p.id);
    const pinned = pendingPin ?? Boolean(p.pinned);
    const approvalCount = getProjectApprovalCount(p);
    const isExpanded = expandedProjectIds.has(p.id);
    const isInitialized = p.initialized || (active && Boolean(project?.initialized));
    const canShowChildren = isExpanded && (isInitialized || (active && projectPending));
    const totalPendingBadge = !p.statsPending && p.decisionCount > 0;
    return (
      <div className="sb-tree-node" key={p.id}>
        <div
          className={`sb-item sb-tree-project ${active ? "active" : ""}`}
          data-action="switch-project"
          data-id={p.id}
          data-testid={`hub-project-${p.id}`}
          title={p.root}
          onClick={() => handleProjectRowClick(p)}
        >
          <div className="sb-item-main">
            <button
              type="button"
              className="sb-tree-chevron"
              data-testid={`toggle-project-tree-${p.id}`}
              aria-expanded={isExpanded}
              aria-label={t(language, isExpanded ? "sidebar.collapseProject" : "sidebar.expandProject", { name: p.name })}
              title={t(language, isExpanded ? "sidebar.collapseProject" : "sidebar.expandProject", { name: p.name })}
              onClick={(e) => {
                e.stopPropagation();
                toggleProjectExpanded(p.id);
              }}
            >
              <Icon icon={isExpanded ? ChevronDown : ChevronRight} size={14} />
            </button>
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

          <div className="sb-item-badges sb-tree-counts">
            {pinned && (
              <Icon icon={Star} size={14} className="sb-pinned-indicator" aria-hidden="true" />
            )}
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
            {totalPendingBadge && (
              <Badge size="sm" variant="warning" className="sb-badge warn" title={t(language, "sidebar.decisionTitle")}>
                {p.decisionCount}
              </Badge>
            )}
            {p.statsPending ? null : !p.initialized ? (
              <Badge size="sm" variant="outline" className="sb-badge text-muted-foreground">{t(language, "sidebar.uninitialized")}</Badge>
            ) : p.activeCount > 0 ? (
              <Badge size="sm" variant="secondary" className="sb-badge">{p.activeCount}</Badge>
            ) : null}
          </div>

          <div className="sb-tree-actions">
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
                {isInitialized && (
                  <MenuItem
                    nativeButton
                    render={<button type="button" data-testid={`new-thread-project-${p.id}`} />}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleNewThreadInProject(p);
                    }}
                  >
                    <Icon icon={MessageSquarePlus} size={14} />
                    <span>{t(language, "sidebar.newThreadInProject")}</span>
                  </MenuItem>
                )}
                <MenuItem
                  nativeButton
                  render={<button type="button" data-testid={`edit-project-${p.id}`} />}
                  onClick={(e) => {
                    e.stopPropagation();
                    void openEditProjectModal(p);
                  }}
                >
                  <Icon icon={Pencil} size={14} />
                  <span>{t(language, "sidebar.editProject")}</span>
                </MenuItem>
                <MenuItem
                  nativeButton
                  render={<button type="button" />}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (pendingPin !== undefined) return;
                    setPendingPins((previous) => new Map(previous).set(p.id, !pinned));
                    updateProjectMeta.mutate({ projectId: p.id, pinned: !pinned });
                  }}
                >
                  <Icon icon={pinned ? PinOff : Pin} size={14} />
                  <span>{t(language, pinned ? "sidebar.unpin" : "sidebar.pin")}</span>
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
                  <Icon icon={Trash2} size={14} />
                  <span>{t(language, "sidebar.removeProject")}</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
            {isInitialized && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="sb-meta-btn sb-new-req-icon-btn"
                data-action={active ? "open-new-req" : undefined}
                data-testid={active ? "new-req-btn" : `new-req-btn-${p.id}`}
                title={t(language, "sidebar.newReqInProject", { name: p.name })}
                aria-label={t(language, "sidebar.newReqInProject", { name: p.name })}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleNewReqInProject(p);
                }}
              >
                <Icon icon={MessageCirclePlus} size={14} />
              </Button>
            )}
          </div>
        </div>
        {canShowChildren && (
          <div className="sb-tree-children" data-testid={`project-tree-children-${p.id}`}>
            <HomeView
              projectId={p.id}
              projectRoot={p.root}
              initialized={isInitialized}
              isActiveProject={active}
            />
          </div>
        )}
      </div>
    );
  };

  const singleProjectName = project?.project?.name || project?.root?.split("/").pop() || "Workbench";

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

          {showReqNav && (
            <div className="sb-section sb-top-section">
              <div className="sb-top-actions">
                <InputGroup className="sb-search-group flex-1 min-w-0">
                  <InputGroupInput
                    id="search-input"
                    data-testid="search-input"
                    size="sm"
                    type="search"
                    value={query}
                    placeholder={t(language, "home.searchPlaceholder")}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <InputGroupAddon align="inline-start">
                    <Icon icon={Search} size={14} />
                  </InputGroupAddon>
                  {query.length > 0 && (
                    <InputGroupAddon align="inline-end">
                      <Button
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                        aria-label={t(language, "common.clear")}
                        title={t(language, "common.clear")}
                        onClick={() => setQuery("")}
                      >
                        <Icon icon={X} size={14} />
                      </Button>
                    </InputGroupAddon>
                  )}
                </InputGroup>
                {isHub && projects.length > 1 && (
                  <Popover>
                    <PopoverTrigger
                      render={
                        <Button
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                          className="sb-top-icon-btn shrink-0"
                          data-testid="project-filter-btn"
                          title={t(language, "sidebar.filterSort")}
                          aria-label={t(language, "sidebar.filterSort")}
                        />
                      }
                    >
                      <Icon icon={SlidersHorizontal} size={14} />
                    </PopoverTrigger>
                    <PopoverPopup align="end" sideOffset={6} className="w-40" viewportClassName="py-1.5 [--viewport-inline-padding:--spacing(1.5)]">
                      <div className="exec-popover-section">
                        <div className="exec-popover-label">{t(language, "sidebar.sort.label")}</div>
                        {(
                          [
                            { value: "attention", label: t(language, "sidebar.sort.attention") },
                            { value: "recent", label: t(language, "sidebar.sort.recent") },
                            { value: "name", label: t(language, "sidebar.sort.name") },
                            { value: "added", label: t(language, "sidebar.sort.added") },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className="exec-popover-item"
                            data-testid={`project-sort-option-${opt.value}`}
                            aria-pressed={projectSort === opt.value}
                            onClick={() => {
                              const nextSort = opt.value as ProjectSortMode;
                              if (nextSort === "recent") {
                                const refreshed = new Map<string, number>();
                                for (const proj of projects) refreshed.set(proj.id, proj.lastOpenedAt);
                                recentSnapshotRef.current = refreshed;
                              }
                              setProjectSort(nextSort);
                            }}
                          >
                            <span className="exec-popover-item-left">{opt.label}</span>
                            {projectSort === opt.value && <Icon icon={Check} size={14} className="text-primary shrink-0" />}
                          </button>
                        ))}
                      </div>
                      <div className="exec-popover-sep" />
                      <div className="exec-popover-section">
                        <div className="exec-popover-label">{t(language, "sidebar.group.label")}</div>
                        {(
                          [
                            { value: "none", label: t(language, "sidebar.group.none") },
                            { value: "status", label: t(language, "sidebar.group.status") },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className="exec-popover-item"
                            data-testid={`project-group-option-${opt.value}`}
                            aria-pressed={projectGroup === opt.value}
                            onClick={() => setProjectGroup(opt.value as ProjectGroupMode)}
                          >
                            <span className="exec-popover-item-left">{opt.label}</span>
                            {projectGroup === opt.value && <Icon icon={Check} size={14} className="text-primary shrink-0" />}
                          </button>
                        ))}
                      </div>
                    </PopoverPopup>
                  </Popover>
                )}
                {isHub && (
                  <Button
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                    className="sb-top-icon-btn sb-add-project-icon-btn shrink-0"
                    data-action="open-add-project"
                    data-testid="add-project-btn"
                    title={t(language, "sidebar.addTitle")}
                    aria-label={t(language, "sidebar.addTitle")}
                    onClick={() => void openAddProjectModal()}
                  >
                    <Icon icon={FolderPlus} size={14} />
                  </Button>
                )}
              </div>
            </div>
          )}

          {inboxItems.length > 0 && (
            <div className="sb-section sb-inbox-section" data-testid="sidebar-inbox">
              <div className="sb-head">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="sidebar-inbox-toggle"
                  aria-expanded={!inboxCollapsed}
                  title={inboxCollapsed ? t(language, "sidebar.inboxExpand") : t(language, "sidebar.inboxCollapse")}
                  className="px-1 py-0.5 min-w-0"
                  onClick={() => setInboxCollapsed(!inboxCollapsed)}
                >
                  <Icon icon={Zap} size={14} />
                  <span>{t(language, "sidebar.inboxTitle")}</span>
                  <Badge size="sm" variant="secondary" className="sb-badge">
                    {inboxItems.length}
                  </Badge>
                  <Icon icon={inboxCollapsed ? ChevronRight : ChevronDown} size={14} />
                </Button>
              </div>
              {!inboxCollapsed && (
                <ScrollArea className="sb-inbox-scroll h-auto" overscrollContain scrollbarGutter>
                  <div className="sb-inbox-list">
                    {inboxItems.map((entry) => (
                      <button
                        key={entry.key}
                        type="button"
                        className="sb-inbox-item"
                        data-testid={`sidebar-inbox-item-${entry.key}`}
                        onClick={() => void entry.onSelect()}
                      >
                        <span
                          className={`status-dot mt-0.5 ${entry.badgeVariant === "error" ? "error" : "warning"}`}
                          aria-hidden="true"
                        />
                        <div className="sb-inbox-item-text">
                          <div className="sb-inbox-item-title">{entry.title}</div>
                          <div className="sb-inbox-item-sub">{entry.sub}</div>
                        </div>
                        <Badge size="sm" variant={entry.badgeVariant} className="sb-badge shrink-0">
                          {entry.badgeLabel}
                        </Badge>
                      </button>
                    ))}
                  </div>
                </ScrollArea>
              )}
            </div>
          )}

          {(isHub || showReqNav) && (
            <div className="sb-section sb-tree-section sb-req-panel">
              <div className="sb-head sb-tree-head">
                <span>
                  {isHub
                    ? t(language, "sidebar.localProjects", {
                        count: projects.length,
                      })
                    : t(language, "sidebar.requirementsTitle")}
                </span>
                <div className="sb-scope-controls">
                  {showReqNav && (
                    <>
                      <Popover open={scopeMenuOpen} onOpenChange={setScopeMenuOpen}>
                        <PopoverTrigger
                          render={
                            <button
                              type="button"
                              className={`sb-scope-trigger ${scope !== "active" ? "is-filtered" : ""}`}
                              data-testid="scope-filter-btn"
                              data-scope={scope}
                              aria-label={t(language, "sidebar.scopeFilterAria", { scope: scopeLabel(scope) })}
                              title={t(language, "sidebar.scopeFilterAria", { scope: scopeLabel(scope) })}
                            />
                          }
                        >
                          <Icon icon={ListFilter} size={14} />
                          <span>{scopeLabel(scope)}</span>
                          <Icon icon={ChevronDown} size={14} className="opacity-70" />
                        </PopoverTrigger>
                        <PopoverPopup
                          align="end"
                          sideOffset={6}
                          className="w-38"
                          viewportClassName="py-1.5 [--viewport-inline-padding:--spacing(1.5)]"
                          data-testid="scope-filter-popover"
                        >
                          <div className="exec-popover-section" role="menu" aria-label={t(language, "sidebar.scopeFilterLabel")}>
                            <div className="exec-popover-label">{t(language, "sidebar.scopeFilterLabel")}</div>
                            {(["active", "decisions", "done", "all"] as const).map((sc) => (
                              <button
                                key={sc}
                                type="button"
                                role="menuitemradio"
                                aria-checked={scope === sc}
                                className="exec-popover-item"
                                data-action="set-scope"
                                data-value={sc}
                                data-testid={`scope-option-${sc}`}
                                onClick={() => {
                                  setScope(sc);
                                  setScopeMenuOpen(false);
                                }}
                              >
                                <span className="exec-popover-item-left">{scopeLabel(sc)}</span>
                                {scope === sc && <Icon icon={Check} size={14} className="text-primary shrink-0" />}
                              </button>
                            ))}
                          </div>
                        </PopoverPopup>
                      </Popover>
                      {scope !== "active" && (
                        <button
                          type="button"
                          className="sb-scope-reset-btn"
                          data-testid="scope-filter-reset-btn"
                          aria-label={t(language, "sidebar.scopeReset")}
                          title={t(language, "sidebar.scopeReset")}
                          onClick={() => setScope("active")}
                        >
                          <Icon icon={X} size={14} />
                        </button>
                      )}
                    </>
                  )}
                  {isHub && !showReqNav && (
                    <Button
                      size="xs"
                      type="button"
                      variant="ghost"
                      data-action="open-add-project"
                      data-testid="add-project-btn"
                      title={t(language, "sidebar.addTitle")}
                      onClick={() => void openAddProjectModal()}
                    >
                      <Icon icon={FolderPlus} size={14} />
                      <span>{t(language, "sidebar.add")}</span>
                    </Button>
                  )}
                </div>
              </div>

              <ScrollArea
                className="sb-req-scroll-area"
                overscrollContain
                scrollbarGutter
                viewportProps={{
                  id: "home-content",
                  ref: treeScrollRef,
                  className: "sb-req-scroll",
                  onScroll: (e) => {
                    treeScrollTopRef.current = e.currentTarget.scrollTop;
                  },
                }}
              >
                {isHub ? (
                  <div className="sb-tree-list" data-testid="hub-project-list">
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
                          {section.projects.map(renderProjectNode)}
                        </div>
                      ))
                    )}
                  </div>
                ) : (
                  <div className="sb-tree-node">
                    <div className="sb-item sb-tree-project active" title={project?.root ?? ""}>
                      <div className="sb-item-main">
                        <button
                          type="button"
                          className="sb-tree-chevron"
                          aria-expanded={localTreeExpanded}
                          aria-label={t(language, localTreeExpanded ? "sidebar.collapseProject" : "sidebar.expandProject", { name: singleProjectName })}
                          onClick={() => setLocalTreeExpanded((prev) => !prev)}
                        >
                          <Icon icon={localTreeExpanded ? ChevronDown : ChevronRight} size={14} />
                        </button>
                        <span className={`sb-dot ${project?.initialized ? "ready" : "uninit"}`} />
                        <span className="sb-item-name">{singleProjectName}</span>
                      </div>
                      {project?.initialized && (
                        <div className="sb-tree-actions sb-tree-actions-visible">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            className="sb-meta-btn sb-new-req-icon-btn"
                            data-action="open-new-req"
                            data-testid="new-req-btn"
                            title={t(language, "sidebar.newReqInProject", { name: singleProjectName })}
                            aria-label={t(language, "sidebar.newReqInProject", { name: singleProjectName })}
                            onClick={() => setModal({ kind: "new_req", goal: "" })}
                          >
                            <Icon icon={MessageCirclePlus} size={14} />
                          </Button>
                        </div>
                      )}
                    </div>
                    {localTreeExpanded && (project?.initialized || projectPending) && (
                      <div className="sb-tree-children">
                        <HomeView
                          projectId={null}
                          projectRoot={project?.root ?? null}
                          initialized={Boolean(project?.initialized)}
                          isActiveProject={true}
                        />
                      </div>
                    )}
                  </div>
                )}
              </ScrollArea>
            </div>
          )}

          {isHub && (
            <div className="sb-section sb-section-bottom sb-footer-minimal">
              <button
                type="button"
                className="sb-footer-trigger"
                data-action="open-routing"
                data-testid="sidebar-routing-btn"
                title={`${t(language, "sidebar.routing")} · ${leadLabel}`}
                onClick={() =>
                  setModal({
                    kind: "routing",
                    tab: "routing",
                    draft: null,
                  })
                }
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="status-dot info" aria-hidden="true" />
                  <span className="truncate font-mono text-xs text-foreground/85">
                    {leadLabel}
                  </span>
                </span>
                <span className="muted text-xs tabular-nums shrink-0">
                  {t(language, "sidebar.harnessesReady", {
                    ready: installedHarnesses.length,
                    total: harnesses.length,
                  })}
                </span>
              </button>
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
