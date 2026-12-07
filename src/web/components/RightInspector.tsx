import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ArrowUpRight,
  BarChart3,
  Check,
  ChevronRight,
  ExternalLink,
  FileDiff,
  FileText,
  GitBranch,
  History,
  Link2,
  MessageSquare,
  PanelRightClose,
  Trash2,
  Zap,
} from "lucide-react";
import { formatPrStateLabel, t } from "../i18n.ts";
import { useCollapsePhase } from "../lib/utils.ts";
import {
  deleteAnnotationAction,
  openRequirement,
  resolveAnnotationAction,
  runRefineFromDrawer,
  setRequirementTierAction,
  useHubStateQuery,
  useProjectQuery,
  useRequirementQuery,
} from "../queries.ts";
import { findLockingRequirementRun, getPendingRefineAnnotations } from "../state.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { DEFAULT_DRAWER_WIDTH, MIN_DRAWER_WIDTH, useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { Spinner } from "./ui/spinner.tsx";
import { Tabs, TabsList, TabsTab } from "./ui/tabs.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip.tsx";
import { AcceptanceSummaryPanel } from "./workspace/AcceptanceSummaryPanel.tsx";
import { ChangesVerifyTab } from "./workspace/ChangesVerifyTab.tsx";
import { SpecDesignTab } from "./workspace/SpecDesignTab.tsx";
import type { ConfirmApproval } from "./workspace/shared.tsx";

const ExecutionAuditTab = lazy(() =>
  import("./ExecutionAuditTab.tsx").then((m) => ({ default: m.ExecutionAuditTab })),
);
const TimelineRunsTab = lazy(() =>
  import("./ExecutionAuditTab.tsx").then((m) => ({ default: m.TimelineRunsTab })),
);
const DiffViewerPanel = lazy(() =>
  import("./workspace/DiffViewerPanel.tsx").then((m) => ({ default: m.DiffViewerPanel })),
);

function computeInspectorBounds(workspaceEl: HTMLElement | null): {
  defaultWidth: number;
  maxWidth: number;
} {
  const available = workspaceEl?.clientWidth || 0;
  if (available <= 0) {
    return { defaultWidth: DEFAULT_DRAWER_WIDTH, maxWidth: Math.max(DEFAULT_DRAWER_WIDTH, 760) };
  }
  const defaultWidth = Math.max(MIN_DRAWER_WIDTH, Math.floor(available * 0.5));
  const maxWidth = Math.max(defaultWidth, Math.floor(available * 0.72));
  return { defaultWidth, maxWidth };
}

function resolveEffectiveWidth(
  preferredWidth: number,
  bounds: { defaultWidth: number; maxWidth: number },
): number {
  const target = preferredWidth <= 0 ? bounds.defaultWidth : preferredWidth;
  return Math.min(Math.max(Math.round(target), MIN_DRAWER_WIDTH), bounds.maxWidth);
}

export const RightInspector = memo(function RightInspector({
  workspaceRef,
}: {
  workspaceRef?: RefObject<HTMLDivElement | null>;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const busy = useUiStore((s) => s.busy);
  const drawerOpen = useUiStore((s) => s.drawerOpen);
  const drawerWidth = useUiStore((s) => s.drawerWidth);
  const workspaceTab = useUiStore((s) => s.workspaceTab);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setDrawerWidth = useUiStore((s) => s.setDrawerWidth);
  const resetDrawerWidth = useUiStore((s) => s.resetDrawerWidth);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const setThreadAnchor = useDraftStore((s) => s.setThreadAnchor);
  const setDiscussAnchor = useDraftStore((s) => s.setDiscussAnchor);
  const activeRuns = useStreamStore((s) => s.activeRuns);

  const { data: hub } = useHubStateQuery();
  const effectiveProjectId = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(effectiveProjectId);
  const { data: reqData } = useRequirementQuery(effectiveProjectId, selectedId);
  const d = selectedId ? (reqData?.detail ?? null) : null;

  const [annotationsExpanded, setAnnotationsExpanded] = useState(true);
  const resizerRef = useRef<HTMLDivElement | null>(null);
  const [maxWidth, setMaxWidth] = useState<number>(DEFAULT_DRAWER_WIDTH);

  const syncInspectorCssWidth = useCallback(
    (preferredWidth: number) => {
      const wsEl = workspaceRef?.current ?? null;
      const bounds = computeInspectorBounds(wsEl);
      const effective = resolveEffectiveWidth(preferredWidth, bounds);
      setMaxWidth(bounds.maxWidth);
      if (wsEl) {
        wsEl.style.setProperty("--drawer-w", `${effective}px`);
      }
      return { ...bounds, effective };
    },
    [workspaceRef],
  );

  useLayoutEffect(() => {
    syncInspectorCssWidth(drawerWidth);
  }, [drawerWidth, syncInspectorCssWidth]);

  useEffect(() => {
    const wsEl = workspaceRef?.current ?? null;
    if (!wsEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncInspectorCssWidth(useUiStore.getState().drawerWidth);
    });
    observer.observe(wsEl);
    return () => observer.disconnect();
  }, [workspaceRef, syncInspectorCssWidth]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const wsEl = workspaceRef?.current ?? null;
    const resizerEl = resizerRef.current;
    if (!wsEl || !resizerEl || !drawerOpen) return;
    e.preventDefault();

    const startX = e.clientX;
    const startBounds = computeInspectorBounds(wsEl);
    const startWidth = resolveEffectiveWidth(useUiStore.getState().drawerWidth, startBounds);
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
      const currentBounds = computeInspectorBounds(wsEl);
      latestWidth = Math.min(Math.max(Math.round(startWidth + delta), MIN_DRAWER_WIDTH), currentBounds.maxWidth);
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
    resetDrawerWidth();
  };

  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const wsEl = workspaceRef?.current ?? null;
    const bounds = computeInspectorBounds(wsEl);
    const effective = resolveEffectiveWidth(drawerWidth, bounds);
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setDrawerWidth(Math.min(effective + step, bounds.maxWidth));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setDrawerWidth(Math.max(effective - step, MIN_DRAWER_WIDTH));
    } else if (e.key === "Home") {
      e.preventDefault();
      resetDrawerWidth();
    }
  };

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

  const runScope = useMemo(
    () => ({
      projectId: effectiveProjectId,
      projectRoot: project?.root ?? null,
      projects: hub?.projects ?? [],
    }),
    [effectiveProjectId, hub?.projects, project?.root],
  );
  const activeRun = d ? (findLockingRequirementRun(Object.values(activeRuns), d.state.id, runScope) ?? null) : null;
  const runningThis = Boolean(activeRun);
  const pendingAnnotations = useMemo(() => getPendingRefineAnnotations(d?.state.discussions), [d?.state.discussions]);
  const showAcceptancePanel = Boolean(
    d &&
      d.state.stage === "coding" &&
      (d.validity.acceptanceGate.ok ||
        Boolean(d.validity.baselineOnlyWarning && d.validity.coverage.requiredPassed > 0) ||
        Boolean(d.validity.manualCheckPending)),
  );
  const verifyDotTone = useMemo(() => {
    if (!d || d.state.stage !== "coding") return null;
    const hasFailedVerify = d.validity.coverage.items.some((item) => item.state === "failed");
    const rev = d.state.reviewReport;
    const revState = d.validity.reviewValidity.effectiveState;
    if (hasFailedVerify || (rev?.verdict === "block" && (revState === "current" || revState === "stale"))) {
      return "error";
    }
    if (d.validity.manualCheckPending || revState === "stale" || (revState === "current" && rev?.verdict === "concern")) {
      return "warning";
    }
    if (d.validity.acceptanceGate.ok) return "success";
    return null;
  }, [d]);
  const runCount = d?.state.agentRuns?.length ?? 0;
  const isReadonlyStage = d ? d.state.stage === "done" || d.state.stage === "cancelled" || Boolean(d.state.archivedAt) : true;
  const hasMetaStrip = Boolean(
    d &&
      (d.state.parentId ||
        d.state.github?.issue ||
        d.state.github?.pr ||
        d.state.tier === "sota" ||
        (d.state.stage !== "done" && d.state.lastFeedback)),
  );
  const confirmApproval: ConfirmApproval = (_label, run) => run(false);

  const bounds = computeInspectorBounds(workspaceRef?.current ?? null);
  const effectiveWidth = resolveEffectiveWidth(drawerWidth, bounds);
  const wideTargetWidth = Math.max(bounds.defaultWidth + 80, Math.floor(bounds.maxWidth * 0.94));
  const isInspectorWide = effectiveWidth >= Math.min(bounds.maxWidth, bounds.defaultWidth + 64);
  const handleToggleInspectorWidth = () => {
    if (isInspectorWide) {
      resetDrawerWidth();
    } else {
      setDrawerWidth(Math.min(wideTargetWidth, bounds.maxWidth));
    }
  };

  const handleLocateAnnotationInChat = (anchor: string) => {
    if (!d) return;
    setThreadAnchor(effectiveProjectId, { reqId: d.state.id, anchor });
    setDiscussAnchor(d.state.id, anchor);
    requestAnimationFrame(() => {
      const input = document.getElementById("discuss-input") as HTMLTextAreaElement | null;
      input?.focus();
    });
  };

  return (
    <>
      <div
        className={`drawer-backdrop ${drawerOpen ? "open" : ""}`}
        aria-hidden="true"
        onClick={() => setDrawerOpen(false)}
      />
      <aside
        className={`drawer right-inspector ${openCls}`}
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
        <div className="drawer-inner right-inspector-inner">
          <div className="drawer-head right-inspector-head">
            <Tabs
              className="flex-1 min-w-0 gap-0 h-full"
              value={workspaceTab}
              onValueChange={(next) => setWorkspaceTab(next as typeof workspaceTab)}
            >
              <ScrollArea className="h-full min-w-0" contentProps={{ className: "h-full flex items-stretch" }}>
                <TabsList
                  size="sm"
                  variant="underline"
                  data-testid="workspace-tabs"
                  className="right-inspector-tabs-list h-full w-max min-w-full justify-start py-0"
                >
                  <TabsTab value="spec" className="grow-0" data-testid="tab-spec">
                    <Icon icon={FileText} size={14} />
                    <span>{t(language, "ws.tab.spec")}</span>
                    {pendingAnnotations.length > 0 && (
                      <Badge size="sm" variant="warning" className="ml-0.5">
                        {pendingAnnotations.length}
                      </Badge>
                    )}
                  </TabsTab>
                  <TabsTab value="diff" className="grow-0" data-testid="tab-diff">
                    <Icon icon={FileDiff} size={14} />
                    <span>{t(language, "ws.tab.diff")}</span>
                  </TabsTab>
                  <TabsTab value="changes" className="grow-0" data-testid="tab-changes">
                    <Icon icon={GitBranch} size={14} />
                    <span>{t(language, "ws.tab.changes")}</span>
                    {verifyDotTone && (
                      <span
                        className={`status-dot ${verifyDotTone}`}
                        aria-hidden="true"
                        data-testid="tab-changes-status-dot"
                      />
                    )}
                  </TabsTab>
                  <TabsTab value="audit" className="grow-0" data-testid="tab-audit">
                    <Icon icon={BarChart3} size={14} />
                    <span>{t(language, "ws.tab.audit")}</span>
                    {runCount > 0 && (
                      <span className="ml-0.5 text-xs text-muted-foreground tabular-nums">
                        {runCount}
                      </span>
                    )}
                  </TabsTab>
                  <TabsTab value="timeline" className="grow-0" data-testid="tab-timeline">
                    <Icon icon={History} size={14} />
                    <span>{t(language, "ws.tab.timeline")}</span>
                  </TabsTab>
                </TabsList>
              </ScrollArea>
            </Tabs>
            <Button
              size="icon-sm"
              type="button"
              variant="ghost"
              className="drawer-close-btn shrink-0 text-muted-foreground hover:text-foreground"
              data-testid="drawer-close-btn"
              aria-label={t(language, "center.inspectorClose")}
              title={t(language, "center.inspectorClose")}
              onClick={() => setDrawerOpen(false)}
            >
              <Icon icon={PanelRightClose} size={14} />
            </Button>
          </div>

          {d && hasMetaStrip && (
            <div className="right-inspector-meta-strip" data-testid="inspector-meta-strip">
              <div className="flex flex-wrap items-center gap-1.5">
                {d.state.tier === "sota" && (
                  <Badge
                    size="sm"
                    variant="warning"
                    render={
                      !isReadonlyStage ? (
                        <button
                          type="button"
                          disabled={busy || runningThis}
                          data-testid="ws-tier-badge"
                          title={t(language, "tier.toggleTitle")}
                          onClick={() => void setRequirementTierAction(d, "standard")}
                        />
                      ) : undefined
                    }
                  >
                    <Icon icon={Zap} size={14} />
                    <span>{t(language, "tier.sota")}</span>
                  </Badge>
                )}
                {d.state.parentId && (
                  <button
                    type="button"
                    className="inspector-meta-link"
                    data-testid="ws-parent-link"
                    onClick={() => void openRequirement(d.state.parentId!)}
                  >
                    <Icon icon={Link2} size={14} />
                    <span>{t(language, "ws.parentLink", { id: d.state.parentId })}</span>
                  </button>
                )}
                {d.state.github?.issue && (
                  <a
                    href={d.state.github.issue.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inspector-meta-link"
                    data-testid="ws-github-issue-link"
                    title={d.state.github.issue.title}
                  >
                    <Icon icon={ExternalLink} size={14} />
                    <span>Issue #{d.state.github.issue.number}</span>
                  </a>
                )}
                {d.state.github?.pr && (
                  <a
                    href={d.state.github.pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inspector-meta-link"
                    data-testid="ws-github-pr-link"
                    title={d.state.github.pr.title}
                  >
                    <Icon icon={ExternalLink} size={14} />
                    <span>
                      PR #{d.state.github.pr.number} · {formatPrStateLabel(language, d.state.github.pr.state)}
                    </span>
                  </a>
                )}
              </div>
              {d.state.stage !== "done" && d.state.lastFeedback && (
                <div className="text-xs text-muted-foreground mt-1 line-clamp-2" data-testid="inspector-last-feedback">
                  <strong className="text-foreground/80">{t(language, "ws.lastFeedback")}</strong>{" "}
                  <span>{d.state.lastFeedback}</span>
                </div>
              )}
            </div>
          )}

          {d && (
            <ScrollArea
              className="workspace-tab-area right-inspector-scroll-area"
              overscrollContain
              scrollbarGutter
              fill={workspaceTab === "diff"}
              viewportProps={{
                className: `workspace-tab-scroll right-inspector-scroll ${workspaceTab === "diff" ? "is-diff" : ""}`,
                "data-testid": "workspace-tab-scroll",
              }}
              contentProps={{
                className: workspaceTab === "diff" ? "workspace-diff-content" : "right-inspector-scroll-content",
              }}
            >
              {workspaceTab === "spec" ? (
                <div className="doc-flow right-inspector-doc">
                  {pendingAnnotations.length > 0 && (
                    <section className="inspector-annotations-bar" data-testid="pending-annotations-queue">
                      <Collapsible open={annotationsExpanded} onOpenChange={setAnnotationsExpanded}>
                        <div className="inspector-annotations-head">
                          <CollapsibleTrigger className="doc-collapsible-trigger text-xs font-medium text-foreground">
                            <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
                            <Icon icon={MessageSquare} size={14} className="text-warning-foreground" />
                            <span>{t(language, "drawer.pending", { count: pendingAnnotations.length })}</span>
                          </CollapsibleTrigger>
                          {!isReadonlyStage && (
                            <AsyncButton
                              size="xs"
                              type="button"
                              variant="outline"
                              disabled={busy || runningThis}
                              data-testid="inspector-refine-annotations-btn"
                              onAction={() => runRefineFromDrawer(d.state.id)}
                            >
                              {t(language, d.state.stage === "coding" ? "drawer.refineCodeShort" : "drawer.refineShort")}
                            </AsyncButton>
                          )}
                        </div>
                        <CollapsiblePanel>
                          <div className="inspector-annotations-list">
                            {pendingAnnotations.map((annot) => {
                              const annotDisabled = busy || runningThis;
                              return (
                                <div key={annot.id} className="inspector-annotation-item" data-testid={`pending-annotation-${annot.id}`}>
                                  <div className="min-w-0 flex-1">
                                    {annot.anchor && (
                                      <div className="font-mono text-xs text-warning-foreground truncate">{annot.anchor}</div>
                                    )}
                                    <div className="text-xs text-foreground whitespace-pre-wrap break-words">{annot.message}</div>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-0.5">
                                    {annot.anchor && (
                                      <Tooltip>
                                        <TooltipTrigger
                                          render={
                                            <Button
                                              size="icon-xs"
                                              type="button"
                                              variant="ghost"
                                              className="text-muted-foreground hover:text-foreground"
                                              data-testid={`locate-annotation-${annot.id}`}
                                              aria-label={t(language, "center.pendingAnnotationsJump")}
                                              onClick={() => handleLocateAnnotationInChat(annot.anchor!)}
                                            />
                                          }
                                        >
                                          <Icon icon={ArrowUpRight} size={14} />
                                        </TooltipTrigger>
                                        <TooltipPopup>{t(language, "center.pendingAnnotationsJump")}</TooltipPopup>
                                      </Tooltip>
                                    )}
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={<span className="inline-flex" tabIndex={annotDisabled ? 0 : undefined} />}
                                      >
                                        <AsyncButton
                                          size="icon-xs"
                                          type="button"
                                          variant="ghost"
                                          className="text-muted-foreground hover:text-foreground"
                                          aria-label={t(language, "drawer.resolveAnnotation")}
                                          disabled={annotDisabled}
                                          onAction={() => resolveAnnotationAction(d.state.id, [annot.id])}
                                        >
                                          <Icon icon={Check} size={14} />
                                        </AsyncButton>
                                      </TooltipTrigger>
                                      <TooltipPopup>{t(language, "drawer.resolveAnnotation")}</TooltipPopup>
                                    </Tooltip>
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={<span className="inline-flex" tabIndex={annotDisabled ? 0 : undefined} />}
                                      >
                                        <AsyncButton
                                          size="icon-xs"
                                          type="button"
                                          variant="ghost"
                                          className="text-muted-foreground hover:text-destructive-foreground"
                                          aria-label={t(language, "common.delete")}
                                          disabled={annotDisabled}
                                          onAction={() => deleteAnnotationAction(d.state.id, annot.id)}
                                        >
                                          <Icon icon={Trash2} size={14} />
                                        </AsyncButton>
                                      </TooltipTrigger>
                                      <TooltipPopup>{t(language, "common.delete")}</TooltipPopup>
                                    </Tooltip>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </CollapsiblePanel>
                      </Collapsible>
                    </section>
                  )}

                  <SpecDesignTab
                    activeProjectId={effectiveProjectId}
                    d={d}
                    runLocked={runningThis}
                    confirmApproval={confirmApproval}
                    hideDecisionCard
                  />
                </div>
              ) : workspaceTab === "diff" ? (
                <div className="right-inspector-diff" data-testid="drawer-diff-pane">
                  <Suspense fallback={<div className="p-4 flex items-center justify-center"><Spinner /></div>}>
                    <DiffViewerPanel
                      d={d}
                      inInspector
                      isInspectorWide={isInspectorWide}
                      onToggleInspectorWidth={handleToggleInspectorWidth}
                    />
                  </Suspense>
                </div>
              ) : workspaceTab === "changes" ? (
                <div className="doc-flow right-inspector-doc">
                  {showAcceptancePanel && (
                    <AcceptanceSummaryPanel
                      key={`${d.state.id}:changes`}
                      d={d}
                      runLocked={runningThis}
                      onOpenDiff={() => setWorkspaceTab("diff")}
                    />
                  )}
                  <ChangesVerifyTab d={d} runLocked={runningThis} hideManualChecks={showAcceptancePanel} />
                </div>
              ) : workspaceTab === "audit" ? (
                <div className="doc-flow right-inspector-doc">
                  <Suspense fallback={<div className="p-4 flex items-center justify-center"><Spinner /></div>}>
                    <ExecutionAuditTab d={d} />
                  </Suspense>
                </div>
              ) : (
                <div className="doc-flow right-inspector-doc">
                  <Suspense fallback={<div className="p-4 flex items-center justify-center"><Spinner /></div>}>
                    <TimelineRunsTab d={d} />
                  </Suspense>
                </div>
              )}
            </ScrollArea>
          )}
        </div>
      </aside>
    </>
  );
});
