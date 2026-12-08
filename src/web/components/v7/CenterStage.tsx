import { useState } from "react";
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
import { invalidateProjectTasks, useTaskDetailQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Composer } from "./Composer.tsx";
import { MessageFeed } from "./MessageFeed.tsx";

export function CenterStage() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const openRightPanelTab = useUiStore((s) => s.openRightPanelTab);
  const showToast = useUiStore((s) => s.showToast);

  const patchDraft = useDraftStore((s) => s.patchDraft);

  const { data: taskData } = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskData?.detail ?? null;

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingApprovals = useStreamStore((s) => s.pendingApprovals);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);

  const liveRun =
    Object.values(activeRuns).find((r) => r.taskId === selectedTaskId && r.status === "running") ??
    (taskData?.activeRun?.status === "running" ? taskData.activeRun : null);

  const taskApprovals = selectedTaskId ? pendingApprovals.filter((a) => a.taskId === selectedTaskId) : [];
  const taskElicitations = selectedTaskId ? pendingElicitations.filter((e) => e.taskId === selectedTaskId) : [];

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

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

  const handleAskFixFinding = async (finding: ReviewFinding) => {
    if (!selectedTaskId) return;
    const filesHint = finding.files?.length ? `（涉及文件：${finding.files.join(", ")}）` : "";
    const text = `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}：${finding.suggestion || finding.detail || ""}`;
    try {
      await api.dispatchTurn(selectedTaskId, { text, dispatch: "send" }, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const diffStats = detail?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const hasDiff = diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0;
  const latestChecks = detail?.state.latestChecks ?? null;
  const hasPlan = Boolean(detail?.planMarkdown);

  return (
    <main data-testid="v7-center-stage" className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Ultra-minimal Top Header Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!sidebarOpen && (
            <Button size="icon-xs" variant="ghost" title="展开侧边栏" onClick={() => setSidebarOpen(true)}>
              <PanelLeft className="size-4" />
            </Button>
          )}
          {detail ? (
            editingTitle ? (
              <input
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="min-w-[200px] rounded bg-muted px-2 py-0.5 text-sm font-semibold outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(detail.state.title);
                  setEditingTitle(true);
                }}
                className="truncate text-sm font-semibold text-foreground hover:underline"
                title="点击重命名"
              >
                {detail.state.title}
              </button>
            )
          ) : (
            <span className="text-sm font-medium text-muted-foreground">新任务</span>
          )}

          {detail?.state.worktree.branch && (
            <span className="hidden items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-flex">
              <GitBranch className="size-3" />
              <span>{detail.state.worktree.branch}</span>
            </span>
          )}
        </div>

        {/* Right Header Pills (trigger the default-collapsed RightPanel!) */}
        <div className="flex shrink-0 items-center gap-1.5">
          {detail && (
            <>
              <button
                type="button"
                data-testid="header-diff-pill"
                onClick={() => openRightPanelTab("diff")}
                className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors ${
                  hasDiff
                    ? "border-border bg-muted/50 text-foreground hover:bg-accent"
                    : "border-transparent text-muted-foreground hover:bg-accent"
                }`}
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
              </button>

              {latestChecks && (
                <button
                  type="button"
                  data-testid="header-checks-pill"
                  onClick={() => openRightPanelTab("checks")}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/80 bg-muted/40 px-2 text-xs hover:bg-accent"
                >
                  {latestChecks.allPassed ? (
                    <CheckCircle2 className="size-3.5 text-emerald-500" />
                  ) : (
                    <XCircle className="size-3.5 text-red-500" />
                  )}
                  <span className={detail.checksStale ? "text-amber-600 dark:text-amber-400" : ""}>
                    Checks{detail.checksStale ? " · 已过期" : ""}
                  </span>
                </button>
              )}

              {hasPlan && (
                <button
                  type="button"
                  data-testid="header-plan-pill"
                  onClick={() => openRightPanelTab("plan")}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/80 bg-muted/40 px-2 text-xs hover:bg-accent"
                >
                  <FileText className="size-3.5" />
                  <span>Plan</span>
                </button>
              )}

              <Button
                size="icon-xs"
                variant={rightPanelOpen ? "secondary" : "ghost"}
                data-testid="toggle-right-panel-btn"
                title={rightPanelOpen ? "收起右侧工程面板" : "展开右侧工程面板"}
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
        onAskFixFinding={(f) => void handleAskFixFinding(f)}
        onQuickPrompt={(sample) => {
          const draftKey = selectedTaskId ?? `__new__:${activeProjectId ?? "__local__"}`;
          patchDraft(draftKey, { text: sample });
          document.getElementById("v7-composer-input")?.focus();
        }}
      />

      {/* Unified 3-Layer Minimal Composer */}
      <Composer
        projectId={activeProjectId}
        taskId={selectedTaskId}
        taskMode={detail?.state.mode ?? "auto"}
        taskPermissionMode={detail?.state.permissionMode ?? "sandbox_auto"}
        taskTier={detail?.state.tier ?? "standard"}
        taskClosed={detail?.state.status === "closed"}
        activeRun={liveRun}
        queuedTurns={detail?.state.queuedTurns ?? []}
        pendingApprovals={taskApprovals}
        pendingElicitations={taskElicitations}
      />
    </main>
  );
}
