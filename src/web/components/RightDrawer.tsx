import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { FileDiff, MessageSquare, Terminal, X } from "lucide-react";
import { t } from "../i18n.ts";
import { useCollapsePhase } from "../lib/utils.ts";
import { useActiveThreadId, useHubStateQuery, useProjectQuery, useRequirementQuery } from "../queries.ts";
import { getPendingRefineAnnotations } from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { DEFAULT_DRAWER_WIDTH, MIN_DRAWER_WIDTH, useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { DrawerConsolePane } from "./right-drawer/DrawerConsolePane.tsx";
import { DrawerDiscussionPane } from "./right-drawer/DrawerDiscussionPane.tsx";
import { useDrawerRunIds } from "./right-drawer/streamHooks.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { Tabs, TabsList, TabsTab } from "./ui/tabs.tsx";
import { DiffViewerPanel } from "./WorkspaceView.tsx";


function computeMaxDrawerWidth(workspaceEl: HTMLElement | null): number {
  if (!workspaceEl) return DEFAULT_DRAWER_WIDTH;
  const available = workspaceEl.clientWidth;
  if (available <= 0) return DEFAULT_DRAWER_WIDTH;
  return Math.max(MIN_DRAWER_WIDTH, Math.floor(available * 0.5));
}

function clampDrawerWidth(width: number, maxWidth: number): number {
  return Math.min(Math.max(Math.round(width), MIN_DRAWER_WIDTH), Math.max(MIN_DRAWER_WIDTH, maxWidth));
}

export const RightDrawer = memo(function RightDrawer({ workspaceRef }: { workspaceRef?: RefObject<HTMLDivElement | null> }) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const drawerOpen = useUiStore((s) => s.drawerOpen);
  const drawerWidth = useUiStore((s) => s.drawerWidth);
  const drawerTab = useUiStore((s) => s.drawerTab);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setDrawerWidth = useUiStore((s) => s.setDrawerWidth);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);

  const { data: hub } = useHubStateQuery();
  const effectiveProjectId = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(effectiveProjectId);
  const projectReady = Boolean(project?.initialized);
  const { activeThreadId } = useActiveThreadId(effectiveProjectId, projectReady);
  const { data: reqData } = useRequirementQuery(effectiveProjectId, selectedId);
  const d = selectedId ? (reqData?.detail ?? null) : null;
  const { taskRunId, askRunId, threadRunId } = useDrawerRunIds(
    d?.state.id ?? null,
    activeThreadId,
    effectiveProjectId,
  );
  const activeDiscussRunId = threadRunId ?? askRunId;
  const pendingApprovalsByRun = useStreamStore((s) => s.pendingApprovalsByRun);
  const consoleApprovalCount = useMemo(() => {
    if (!d) return 0;
    let total = 0;
    for (const list of Object.values(pendingApprovalsByRun)) {
      for (const item of list) {
        if (item.requirementId !== d.state.id) continue;
        if (effectiveProjectId && item.projectId && item.projectId !== effectiveProjectId) continue;
        if (project?.root && item.root && item.root !== project.root) continue;
        total += 1;
      }
    }
    return total;
  }, [d, effectiveProjectId, pendingApprovalsByRun, project?.root]);
  const discussApprovalCount = activeDiscussRunId ? (pendingApprovalsByRun[activeDiscussRunId]?.length ?? 0) : 0;
  const effectiveDrawerTab = d ? drawerTab : "discuss";
  const discussions = d?.state.discussions;
  const pendingAnnotations = useMemo(() => getPendingRefineAnnotations(discussions), [discussions]);

  const phase = useCollapsePhase(drawerOpen, 245, 195);
  const openCls =
    phase === "open"
      ? "open"
      : phase === "opening"
        ? "opening"
        : phase === "entering"
          ? "collapsed entering"
          : phase === "closing"
            ? "collapsed closing"
            : "collapsed settled";

  const resizerRef = useRef<HTMLDivElement | null>(null);
  const [maxWidth, setMaxWidth] = useState<number>(DEFAULT_DRAWER_WIDTH);
  const syncDrawerCssWidth = useCallback(
    (preferredWidth: number) => {
      const wsEl = workspaceRef?.current ?? null;
      const nextMax = computeMaxDrawerWidth(wsEl);
      const effective = clampDrawerWidth(preferredWidth, nextMax);
      setMaxWidth(nextMax);
      if (wsEl) {
        wsEl.style.setProperty("--drawer-w", `${effective}px`);
      }
      return { nextMax, effective };
    },
    [workspaceRef],
  );

  useLayoutEffect(() => {
    syncDrawerCssWidth(drawerWidth);
  }, [drawerWidth, syncDrawerCssWidth]);

  useEffect(() => {
    const wsEl = workspaceRef?.current ?? null;
    if (!wsEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncDrawerCssWidth(useUiStore.getState().drawerWidth);
    });
    observer.observe(wsEl);
    return () => observer.disconnect();
  }, [workspaceRef, syncDrawerCssWidth]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const wsEl = workspaceRef?.current ?? null;
    const resizerEl = resizerRef.current;
    if (!wsEl || !resizerEl || !drawerOpen) return;
    e.preventDefault();

    const startX = e.clientX;
    const startMax = computeMaxDrawerWidth(wsEl);
    const startWidth = clampDrawerWidth(useUiStore.getState().drawerWidth, startMax);
    let latestWidth = startWidth;
    let rafId = 0;

    resizerEl.setPointerCapture(e.pointerId);
    wsEl.setAttribute("data-resizing", "true");
    resizerEl.setAttribute("data-dragging", "true");

    const applyWidth = (w: number) => {
      wsEl.style.setProperty("--drawer-w", `${w}px`);
    };

    const onMove = (ev: PointerEvent) => {
      const delta = startX - ev.clientX;
      const currentMax = computeMaxDrawerWidth(wsEl);
      latestWidth = clampDrawerWidth(startWidth + delta, currentMax);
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
      wsEl.removeAttribute("data-resizing");
      resizerEl.removeAttribute("data-dragging");
      applyWidth(latestWidth);
      setDrawerWidth(latestWidth);
    };

    resizerEl.addEventListener("pointermove", onMove);
    resizerEl.addEventListener("pointerup", finish);
    resizerEl.addEventListener("pointercancel", finish);
  };

  const handleResizeDoubleClick = () => {
    const wsEl = workspaceRef?.current ?? null;
    const currentMax = computeMaxDrawerWidth(wsEl);
    const effective = clampDrawerWidth(drawerWidth, currentMax);
    if (Math.abs(effective - currentMax) <= 12) {
      const compactTarget =
        DEFAULT_DRAWER_WIDTH < currentMax - 24
          ? DEFAULT_DRAWER_WIDTH
          : Math.max(MIN_DRAWER_WIDTH, Math.min(440, Math.round(currentMax * 0.72)));
      setDrawerWidth(compactTarget);
    } else {
      setDrawerWidth(currentMax);
    }
  };

  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const wsEl = workspaceRef?.current ?? null;
    const currentMax = computeMaxDrawerWidth(wsEl);
    const effective = clampDrawerWidth(drawerWidth, currentMax);
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setDrawerWidth(clampDrawerWidth(effective + step, currentMax));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setDrawerWidth(clampDrawerWidth(effective - step, currentMax));
    } else if (e.key === "Home") {
      e.preventDefault();
      setDrawerWidth(MIN_DRAWER_WIDTH);
    } else if (e.key === "End") {
      e.preventDefault();
      setDrawerWidth(currentMax);
    }
  };

  const effectiveWidth = clampDrawerWidth(drawerWidth, maxWidth);

  return (
    <>
      <div
        className={`drawer-backdrop ${drawerOpen ? "open" : ""}`}
        aria-hidden="true"
        onClick={() => setDrawerOpen(false)}
      />
      <aside
        className={`drawer ${openCls}`}
        data-testid="right-drawer"
        aria-hidden={!drawerOpen}
      >
        {drawerOpen && (
          <div
            ref={resizerRef}
            className="drawer-resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t(language, "drawer.resizeAria")}
            aria-valuemin={MIN_DRAWER_WIDTH}
            aria-valuemax={maxWidth}
            aria-valuenow={effectiveWidth}
            title={t(language, "drawer.resizeTitle")}
            data-testid="drawer-resizer"
            onPointerDown={handleResizePointerDown}
            onDoubleClick={handleResizeDoubleClick}
            onKeyDown={handleResizeKeyDown}
          />
        )}
        <div className="drawer-inner">
          <div className="drawer-head">
            <Tabs
              className="w-full min-w-0 gap-0"
              value={effectiveDrawerTab}
              onValueChange={(next) => setDrawerTab(next as "discuss" | "console" | "diff")}
            >
              <ScrollArea className="h-auto" scrollbarGutter contentProps={{ className: "pb-px" }}>
              <TabsList size="sm" variant="underline" className="w-max min-w-full justify-start">
                <TabsTab
                  value="discuss"
                  className="grow-0"
                  data-action="set-drawer-tab"
                  data-tab="discuss"
                  data-testid="drawer-tab-discuss"
                >
                  <Icon icon={MessageSquare} size={14} /> {t(language, "drawer.tab.discuss")}
                  {pendingAnnotations.length > 0 ? ` (${pendingAnnotations.length})` : ""}
                  {activeDiscussRunId && (
                    <span className="pulse-dot" role="img" aria-label={t(language, "drawer.askRunning")} />
                  )}
                  {discussApprovalCount > 0 && (
                    <Badge size="sm" variant="error" data-testid="drawer-discuss-approval-badge">
                      {discussApprovalCount}
                    </Badge>
                  )}
                </TabsTab>
                {d && (
                  <>
                    <TabsTab
                      value="console"
                      className="grow-0"
                      data-action="set-drawer-tab"
                      data-tab="console"
                      data-testid="drawer-tab-console"
                    >
                      <Icon icon={Terminal} size={14} /> {t(language, "drawer.tab.console")}
                      {taskRunId && (
                        <span className="pulse-dot" role="img" aria-label={t(language, "drawer.running")} />
                      )}
                      {consoleApprovalCount > 0 && (
                        <Badge size="sm" variant="error" data-testid="drawer-console-approval-badge">
                          {consoleApprovalCount}
                        </Badge>
                      )}
                    </TabsTab>
                    <TabsTab
                      value="diff"
                      className="grow-0"
                      data-action="set-drawer-tab"
                      data-tab="diff"
                      data-testid="drawer-tab-diff"
                    >
                      <Icon icon={FileDiff} size={14} /> {t(language, "drawer.tab.diff")}
                    </TabsTab>
                  </>
                )}
              </TabsList>
              </ScrollArea>
            </Tabs>
            <Button
              size="icon-xs"
              type="button"
              variant="ghost"
              className="drawer-close-btn"
              data-testid="drawer-close-btn"
              aria-label={t(language, "drawer.closeAria")}
              title={t(language, "drawer.closeAria")}
              onClick={() => setDrawerOpen(false)}
            >
              <Icon icon={X} size={14} />
            </Button>
          </div>

          {d && effectiveDrawerTab === "diff" && (
            <ScrollArea className="min-h-0 flex-1" overscrollContain fill>
              <div className="drawer-body drawer-diff-body" data-testid="drawer-diff-pane">
                <DiffViewerPanel d={d} inDrawer />
              </div>
            </ScrollArea>
          )}
          {d && effectiveDrawerTab === "console" && (
            <DrawerConsolePane
              reqId={d.state.id}
              agentRuns={d.state.agentRuns}
              language={language}
              open={drawerOpen}
              focusReady={phase === "opening" || phase === "open"}
              taskRunId={taskRunId}
              askRunId={askRunId}
              threadRunId={null}
            />
          )}
          {/* Keep discussion controls and scroll state across tab switches. */}
          <DrawerDiscussionPane
            d={d}
            activeProjectId={effectiveProjectId}
            projectReady={projectReady}
            language={language}
            open={drawerOpen}
            selected={effectiveDrawerTab === "discuss"}
            pendingAnnotations={pendingAnnotations}
            taskRunId={taskRunId}
            askRunId={askRunId}
            threadRunId={threadRunId}
          />
        </div>
      </aside>
    </>
  );
});

