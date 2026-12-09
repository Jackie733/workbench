import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  FileDiff,
  FileText,
  GitBranch,
  PanelLeft,
  PanelRight,
  XCircle,
} from "lucide-react";
import type { ReviewFinding } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { formatReviewFixPrompt } from "../../lib/reviewFixPrompt.ts";
import { invalidateProjectTasks, useTaskDetailQuery } from "../../queries.ts";
import { pipelinePhaseKey, useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Composer } from "./Composer.tsx";
import { MessageFeed } from "./MessageFeed.tsx";

export function CenterStage() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const sidebarToggleFocus = useUiStore((s) => s.sidebarToggleFocus);
  const consumeSidebarToggleFocus = useUiStore((s) => s.consumeSidebarToggleFocus);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const openRightPanelTab = useUiStore((s) => s.openRightPanelTab);
  const showToast = useUiStore((s) => s.showToast);

  const { data: taskData, dataUpdatedAt } = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskData?.detail ?? null;

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const clearEndedRuns = useStreamStore((s) => s.clearEndedRuns);

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const pipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];

  const streamRun = Object.values(activeRuns).find(
    (r) =>
      r.taskId === selectedTaskId &&
      r.status === "running" &&
      (!r.projectId || !activeProjectId || r.projectId === activeProjectId),
  );
  const detailActiveRun = taskData?.activeRun;
  const detailRun =
    detailActiveRun?.status === "running" && !endedRuns.some((e) => e.runId === detailActiveRun.id)
      ? detailActiveRun
      : null;
  const liveRun = streamRun ?? detailRun;
  const backgroundBusy = !liveRun && Boolean(pipelinePhase || detail?.isRunning);

  // Drop ended-run guards once a detail fetched after the run ended confirms it is gone.
  useEffect(() => {
    if (!phaseKey || !taskData || endedRuns.length === 0) return;
    const confirmed = endedRuns
      .filter((e) => dataUpdatedAt >= e.at && taskData.activeRun?.id !== e.runId)
      .map((e) => e.runId);
    if (confirmed.length > 0) clearEndedRuns(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, dataUpdatedAt, taskData?.activeRun?.id]);

  const taskElicitations = selectedTaskId ? pendingElicitations.filter((e) => e.taskId === selectedTaskId) : [];

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const expandButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (sidebarToggleFocus !== "expand") return;
    expandButtonRef.current?.focus();
    consumeSidebarToggleFocus();
  }, [sidebarToggleFocus, consumeSidebarToggleFocus]);

  const commitTitle = async () => {
    setEditingTitle(false);
    const clean = titleDraft.trim();
    if (!selectedTaskId || !clean || clean === detail?.state.title) return;
    try {
      await api.updateTask(selectedTaskId, { title: clean }, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新标题失败", "error");
    }
  };

  const handleAskFixFindings = async (findings: ReviewFinding[]) => {
    if (!selectedTaskId || findings.length === 0) return;
    const text = formatReviewFixPrompt(findings);
    if (!text) return;
    try {
      const res = await api.dispatchTurn(
        selectedTaskId,
        { text, mode: "auto", dispatch: "send" },
        activeProjectId,
      );
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      if (res.result.kind === "queued") {
        showToast("修复指令已加入待发队列，本轮结束后自动执行", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const diffStats = detail?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const hasDiff = diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0;
  const latestChecks = detail?.state.latestChecks ?? null;
  const hasPlan = Boolean(detail?.planMarkdown);

  return (
    <main data-testid="wb-center-stage" className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Ultra-minimal coss Top Header Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!sidebarOpen && (
            <Button
              ref={expandButtonRef}
              size="icon-xs"
              variant="ghost"
              title="展开侧边栏"
              aria-label="展开侧边栏"
              aria-controls="wb-sidebar"
              aria-expanded={sidebarOpen}
              data-testid="sidebar-expand-btn"
              onClick={() => setSidebarOpen(true)}
            >
              <PanelLeft className="size-4" />
            </Button>
          )}
          {detail ? (
            editingTitle ? (
              <Input
                size="sm"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="w-64 text-sm font-semibold"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(detail.state.title);
                  setEditingTitle(true);
                }}
                className="truncate text-sm font-semibold text-foreground underline-offset-4 hover:underline"
                title="点击重命名"
              >
                {detail.state.title}
              </button>
            )
          ) : (
            <span className="text-sm font-medium text-muted-foreground">新任务</span>
          )}

          {detail?.state.worktree.branch && (
            <Badge variant="secondary" size="sm" className="hidden font-mono sm:inline-flex">
              <GitBranch className="size-3" />
              <span>{detail.state.worktree.branch}</span>
            </Badge>
          )}
        </div>

        {/* Right Header Pills (trigger the default-collapsed RightPanel) */}
        <div className="flex shrink-0 items-center gap-1.5">
          {detail && (
            <>
              <Button
                type="button"
                size="xs"
                variant={hasDiff ? "outline" : "ghost"}
                data-testid="header-diff-pill"
                onClick={() => openRightPanelTab("diff")}
              >
                <FileDiff className="size-3.5" />
                {hasDiff ? (
                  <span className="font-mono text-[11px] tabular-nums">
                    <span className="text-emerald-600 dark:text-emerald-400">+{diffStats.additions}</span>
                    {diffStats.deletions > 0 && (
                      <span className="ml-1 text-red-500 dark:text-red-400">-{diffStats.deletions}</span>
                    )}
                  </span>
                ) : (
                  <span>Diff</span>
                )}
              </Button>

              {latestChecks && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="header-checks-pill"
                  onClick={() => openRightPanelTab("checks")}
                >
                  {latestChecks.allPassed ? (
                    <CheckCircle2 className="size-3.5 text-emerald-500" />
                  ) : (
                    <XCircle className="size-3.5 text-red-500" />
                  )}
                  <span className={detail.checksStale ? "text-amber-600 dark:text-amber-400" : ""}>
                    Checks{detail.checksStale ? " · 已过期" : ""}
                  </span>
                </Button>
              )}

              {hasPlan && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="header-plan-pill"
                  onClick={() => openRightPanelTab("plan")}
                >
                  <FileText className="size-3.5" />
                  <span>Plan</span>
                </Button>
              )}

              <Button
                size="icon-xs"
                variant={rightPanelOpen ? "secondary" : "ghost"}
                id="wb-right-panel-toggle"
                data-testid="toggle-right-panel-btn"
                title={rightPanelOpen ? "收起右侧工程面板" : "展开右侧工程面板"}
                aria-controls="wb-right-panel"
                aria-expanded={rightPanelOpen}
                onClick={() => setRightPanelOpen(!rightPanelOpen)}
              >
                <PanelRight className="size-4" />
              </Button>
            </>
          )}
        </div>
      </header>

      {/* Main Conversational Document Feed */}
      <MessageFeed
        projectId={activeProjectId}
        taskId={selectedTaskId}
        messages={detail?.state.messages ?? []}
        activeRun={liveRun}
        pipelinePhase={liveRun ? null : pipelinePhase}
        backgroundBusy={backgroundBusy}
        taskClosed={detail?.state.status === "closed"}
        onAskFixFindings={handleAskFixFindings}
      />

      {/* Unified 3-Layer Minimal coss Composer */}
      <Composer
        projectId={activeProjectId}
        taskId={selectedTaskId}
        taskMode={detail?.state.mode ?? "auto"}
        taskRuns={detail?.state.runs ?? []}
        taskClosed={detail?.state.status === "closed"}
        activeRun={liveRun}
        taskBusy={Boolean(pipelinePhase || detail?.isRunning)}
        queuedTurns={detail?.state.queuedTurns ?? []}
        pendingElicitations={taskElicitations}
      />
    </main>
  );
}
