import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  GitPullRequest,
  History,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../../api.ts";
import { invalidateProjectTasks, useProjectQuery, useTaskDetailQuery, useTaskDiffQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { RIGHT_PANEL_MAX_WIDTH, RIGHT_PANEL_MIN_WIDTH, useUiStore, type RightPanelTab } from "../../stores/uiStore.ts";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardPanel } from "../ui/card.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Tabs, TabsList, TabsTab } from "../ui/tabs.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { WorkbenchPanel } from "./WorkbenchPanel.tsx";

function renderDiffLines(diffText: string) {
  if (!diffText.trim()) {
    return <div className="py-8 text-center text-xs text-muted-foreground">当前 Worktree 相对基线无代码改动</div>;
  }
  const lines = diffText.split("\n");
  return (
    <ScrollArea className="h-auto rounded-xl border border-border/80 bg-muted/25" overscrollContain>
      <pre className="p-3 font-mono text-[11.5px] leading-5">
        {lines.map((line, i) => {
          let cls = "text-foreground/85";
          if (line.startsWith("+") && !line.startsWith("+++")) {
            cls = "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
          } else if (line.startsWith("-") && !line.startsWith("---")) {
            cls = "bg-red-500/12 text-red-700 dark:text-red-300";
          } else if (line.startsWith("@@") || line.startsWith("diff --git")) {
            cls = "font-semibold text-blue-600 dark:text-blue-400";
          }
          return (
            <div key={i} className={`px-1 ${cls}`}>
              {line || " "}
            </div>
          );
        })}
      </pre>
    </ScrollArea>
  );
}

function resizeBounds(handle: HTMLDivElement) {
  const panel = handle.parentElement!;
  return {
    width: panel.getBoundingClientRect().width,
    max: Math.floor(Number.parseFloat(getComputedStyle(panel).maxWidth)),
  };
}

function RightPanelFrame({ open, children }: { open: boolean; children?: ReactNode }) {
  const width = useUiStore((s) => s.rightPanelWidth);
  const setWidth = useUiStore((s) => s.setRightPanelWidth);
  const drag = useRef<{ id: number; x: number; width: number; max: number } | null>(null);

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    const handle = event.currentTarget;
    drag.current = { id: event.pointerId, x: event.clientX, ...resizeBounds(handle) };
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = "true";
    handle.focus({ preventScroll: true });
    event.preventDefault();
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    setWidth(Math.min(start.max, Math.round(start.width + start.x - event.clientX)));
  }

  function stopResize(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    const { width, max } = resizeBounds(event.currentTarget);
    switch (event.key) {
      case "ArrowLeft": setWidth(Math.min(max, Math.round(width) + 16)); break;
      case "ArrowRight": setWidth(Math.round(width) - 16); break;
      case "Home": setWidth(RIGHT_PANEL_MIN_WIDTH); break;
      case "End": setWidth(max); break;
      default: return;
    }
    event.preventDefault();
  }

  return (
    <WorkbenchPanel side="right" open={open} width={width}>
      <div
        className="right-panel-resizer"
        role="separator"
        tabIndex={0}
        title="拖动调整右侧工程面板宽度"
        aria-label="调整右侧工程面板宽度"
        aria-controls="wb-right-panel"
        aria-orientation="vertical"
        aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
        aria-valuemax={RIGHT_PANEL_MAX_WIDTH}
        aria-valuenow={width}
        onPointerDown={startResize}
        onPointerMove={resize}
        onPointerUp={(event) => {
          resize(event);
          stopResize(event);
        }}
        onPointerCancel={stopResize}
        onLostPointerCapture={stopResize}
        onKeyDown={resizeWithKeyboard}
      />
      {children}
    </WorkbenchPanel>
  );
}

export function RightPanel() {
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const rightTab = useUiStore((s) => s.rightTab);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const setRightTab = useUiStore((s) => s.setRightTab);
  const showToast = useUiStore((s) => s.showToast);

  const addMention = useDraftStore((s) => s.addMention);

  const enabled = rightPanelOpen && Boolean(selectedTaskId);
  const { data: projectData } = useProjectQuery(activeProjectId, enabled);
  const { data: taskData } = useTaskDetailQuery(activeProjectId, selectedTaskId, enabled);
  const { data: diffData, isLoading: diffLoading, refetch: refetchDiff } = useTaskDiffQuery(
    activeProjectId,
    selectedTaskId,
    enabled,
  );

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [showMergeForm, setShowMergeForm] = useState<"merge" | "pr" | null>(null);
  const [releaseAfterPr, setReleaseAfterPr] = useState(false);
  const [editingPlan, setEditingPlan] = useState(false);
  const [planDraft, setPlanDraft] = useState("");
  const [openCheckLogId, setOpenCheckLogId] = useState<string | null>(null);
  const [checkLogs, setCheckLogs] = useState<Record<string, string>>({});
  const [openRunLogId, setOpenRunLogId] = useState<string | null>(null);
  const [runLogs, setRunLogs] = useState<Record<string, string>>({});
  const [rollbackTarget, setRollbackTarget] = useState<{ hash: string; shortHash: string } | null>(null);
  const [forceCleanupConfirm, setForceCleanupConfirm] = useState(false);

  if (!selectedTaskId || !taskData) return <RightPanelFrame open={false} />;

  const { detail, preview } = taskData;
  const state = detail.state;
  const hasPlan = detail.planMarkdown !== null;
  const effectiveTab: RightPanelTab = rightTab === "plan" && !hasPlan && !editingPlan ? "diff" : rightTab;
  const hasChanges = (diffData?.diffStats.filesChanged ?? detail.diffStats.filesChanged) > 0;
  const isClosed = state.status === "closed";

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleMerge = () =>
    runAction("merge", async () => {
      const msg = commitMsg.trim() || diffData?.suggestedCommitMessage || state.title;
      await api.mergeTask(selectedTaskId, msg, activeProjectId);
      setShowMergeForm(null);
      setCommitMsg("");
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已 Squash 合入本地主干并清理 Worktree", "success");
    });

  const handleCreatePr = () =>
    runAction("pr", async () => {
      const msg = commitMsg.trim() || diffData?.suggestedCommitMessage || state.title;
      const res = await api.createTaskPr(
        selectedTaskId,
        { commitMessage: msg, prTitle: msg, releaseLocalWorktree: releaseAfterPr },
        activeProjectId,
      );
      setShowMergeForm(null);
      setCommitMsg("");
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(`已创建 PR #${res.pr.number}`, "success");
    });

  const handleSyncPr = () =>
    runAction("sync-pr", async () => {
      const res = await api.syncTaskPr(selectedTaskId, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(res.merged ? "PR 已合并，Worktree 已自动清理" : `PR 状态：${res.pr.state}`, "success");
    });

  const handleRunChecks = () =>
    runAction("checks", async () => {
      const res = await api.runTaskChecks(selectedTaskId, { postSystemMessage: false }, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(
        res.snapshot.allPassed ? "所有 Checks 已通过" : "存在失败的 Check",
        res.snapshot.allPassed ? "success" : "error",
      );
    });

  const handleSavePlan = () =>
    runAction("plan", async () => {
      await api.saveTaskPlan(selectedTaskId, planDraft, activeProjectId);
      setEditingPlan(false);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已保存 plan.md", "success");
    });

  const toggleCheckLog = async (resultId: string) => {
    if (openCheckLogId === resultId) {
      setOpenCheckLogId(null);
      return;
    }
    setOpenCheckLogId(resultId);
    if (!checkLogs[resultId]) {
      try {
        const res = await api.getCheckLog(selectedTaskId, resultId, activeProjectId);
        setCheckLogs((prev) => ({ ...prev, [resultId]: res.log }));
      } catch {
        setCheckLogs((prev) => ({ ...prev, [resultId]: "(无法读取日志)" }));
      }
    }
  };

  const toggleRunLog = async (runId: string) => {
    if (openRunLogId === runId) {
      setOpenRunLogId(null);
      return;
    }
    setOpenRunLogId(runId);
    if (!runLogs[runId]) {
      try {
        const res = await api.getRunLog(selectedTaskId, runId, activeProjectId);
        setRunLogs((prev) => ({ ...prev, [runId]: res.log }));
      } catch {
        setRunLogs((prev) => ({ ...prev, [runId]: "(无日志)" }));
      }
    }
  };

  return (
    <RightPanelFrame open={rightPanelOpen}>
      {/* coss Tabs Header */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
        <Tabs value={effectiveTab} onValueChange={(v) => setRightTab(v as RightPanelTab)}>
          <TabsList size="sm" variant="default">
            <TabsTab value="diff" data-testid="right-tab-diff" className="text-xs">
              <FileDiff className="size-3.5" />
              <span>Diff</span>
            </TabsTab>
            <TabsTab value="checks" data-testid="right-tab-checks" className="text-xs">
              <CheckCircle2 className="size-3.5" />
              <span>Checks</span>
            </TabsTab>
            {(hasPlan || editingPlan) && (
              <TabsTab value="plan" data-testid="right-tab-plan" className="text-xs">
                <FileText className="size-3.5" />
                <span>Plan</span>
              </TabsTab>
            )}
            <TabsTab value="runs" data-testid="right-tab-runs" className="text-xs">
              <Activity className="size-3.5" />
              <span>Runs</span>
            </TabsTab>
          </TabsList>
        </Tabs>

        <Button
          size="icon-xs"
          variant="ghost"
          title="收起面板"
          onClick={() => {
            setRightPanelOpen(false);
            document.getElementById("wb-right-panel-toggle")?.focus();
          }}
        >
          <X className="size-4" />
        </Button>
      </div>

      {/* Tab Body inside coss ScrollArea */}
      <ScrollArea className="min-h-0 flex-1" scrollFade>
        <div className="p-4">
          {effectiveTab === "diff" && (
            <div className="flex flex-col gap-4">
              {/* Delivery Header Card */}
              <Card className="rounded-xl">
                <CardPanel className="space-y-3 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <GitBranch className="size-3.5 text-muted-foreground" />
                      <span className="font-mono font-medium text-foreground">
                        {state.worktree.branch || "主工作区"}
                      </span>
                      {diffData?.baseBranch && (
                        <span className="text-muted-foreground">→ {diffData.baseBranch}</span>
                      )}
                    </div>

                    {!isClosed && state.worktree.path && (
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          disabled={!hasChanges || busyAction !== null}
                          data-testid="deliver-merge-open-btn"
                          onClick={() => {
                            setCommitMsg(diffData?.suggestedCommitMessage || state.title);
                            setShowMergeForm(showMergeForm === "merge" ? null : "merge");
                          }}
                        >
                          <GitMerge className="size-3.5" />
                          <span>合入主干</span>
                        </Button>

                        {diffData?.remoteProvider && (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!hasChanges || busyAction !== null}
                            data-testid="deliver-pr-open-btn"
                            onClick={() => {
                              setCommitMsg(diffData?.suggestedCommitMessage || state.title);
                              setShowMergeForm(showMergeForm === "pr" ? null : "pr");
                            }}
                          >
                            <GitPullRequest className="size-3.5" />
                            <span>{state.delivery?.pr ? "更新 PR" : "创建 PR"}</span>
                          </Button>
                        )}

                        <Menu>
                          <MenuTrigger
                            render={
                              <Button size="icon-xs" variant="ghost" title="更多沙箱操作">
                                <MoreHorizontal className="size-3.5" />
                              </Button>
                            }
                          />
                          <MenuPopup align="end" sideOffset={4} className="min-w-44">
                            <MenuItem
                              nativeButton
                              onClick={() =>
                                void runAction("sync-main", async () => {
                                  const res = await api.syncWorktree(selectedTaskId, activeProjectId);
                                  invalidateProjectTasks(activeProjectId, selectedTaskId);
                                  showToast(res.message, res.conflict ? "error" : "success");
                                })
                              }
                              render={<button type="button" />}
                            >
                              <RefreshCw className="size-3.5" />
                              <span>同步最新主干</span>
                            </MenuItem>
                            {!hasPlan && (
                              <MenuItem
                                nativeButton
                                onClick={() => {
                                  setPlanDraft(`# ${state.title}\n\n`);
                                  setEditingPlan(true);
                                  setRightTab("plan");
                                }}
                                render={<button type="button" />}
                              >
                                <FileText className="size-3.5" />
                                <span>新建 plan.md</span>
                              </MenuItem>
                            )}
                            <MenuSeparator />
                            <MenuItem
                              nativeButton
                              variant="destructive"
                              onClick={() =>
                                void runAction("cleanup-wt", async () => {
                                  const res = await api.cleanupWorktree(selectedTaskId, false, activeProjectId);
                                  if (!res.cleaned && res.hadUnsavedWork) {
                                    setForceCleanupConfirm(true);
                                    return;
                                  }
                                  invalidateProjectTasks(activeProjectId, selectedTaskId);
                                  showToast("已清理 Worktree", "success");
                                })
                              }
                              render={<button type="button" />}
                            >
                              <Trash2 className="size-3.5" />
                              <span>清理 Worktree</span>
                            </MenuItem>
                          </MenuPopup>
                        </Menu>
                      </div>
                    )}
                  </div>

                  {/* Transparent Non-Blocking Signal Banner */}
                  {(state.latestChecks && !state.latestChecks.allPassed) ||
                  detail.checksStale ||
                  state.latestReview?.verdict === "block" ? (
                    <div className="flex flex-wrap gap-1.5 text-[11px]">
                      {state.latestChecks && !state.latestChecks.allPassed && (
                        <Badge size="sm" variant="error">
                          Checks 有失败项（不阻断合并，请核对 Diff）
                        </Badge>
                      )}
                      {detail.checksStale && (
                        <Badge size="sm" variant="warning">
                          代码有新改动，Checks 已过期
                        </Badge>
                      )}
                      {state.latestReview?.verdict === "block" && !detail.reviewStale && (
                        <Badge size="sm" variant="warning">
                          异构审查标记了阻塞建议
                        </Badge>
                      )}
                    </div>
                  ) : null}

                  {/* Existing PR Link */}
                  {state.delivery?.pr && (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5 text-xs">
                      <a
                        href={state.delivery.pr.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 font-medium text-info-foreground hover:underline"
                      >
                        <GitPullRequest className="size-3.5" />
                        <span>
                          PR #{state.delivery.pr.number} · {state.delivery.pr.state}
                        </span>
                        <ExternalLink className="size-3" />
                      </a>
                      <Button size="xs" variant="ghost" disabled={busyAction !== null} onClick={() => void handleSyncPr()}>
                        同步状态
                      </Button>
                    </div>
                  )}

                  {/* Delivery Commit Form */}
                  {showMergeForm && (
                    <div className="space-y-2.5 border-t border-border/60 pt-3">
                      <Label className="text-xs text-muted-foreground">
                        {showMergeForm === "merge"
                          ? "Squash 提交信息（合入后自动清理 Worktree）"
                          : "PR 标题与提交信息"}
                      </Label>
                      <Input
                        size="sm"
                        value={commitMsg}
                        onChange={(e) => setCommitMsg(e.target.value)}
                      />
                      {showMergeForm === "pr" && (
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <Checkbox checked={releaseAfterPr} onCheckedChange={(v) => setReleaseAfterPr(Boolean(v))} />
                          <span>推送创建 PR 后立即释放本地 Worktree 磁盘空间</span>
                        </label>
                      )}
                      <div className="flex gap-1.5">
                        <Button
                          size="xs"
                          disabled={busyAction !== null}
                          loading={busyAction === "merge" || busyAction === "pr"}
                          data-testid="deliver-confirm-btn"
                          onClick={() => void (showMergeForm === "merge" ? handleMerge() : handleCreatePr())}
                        >
                          {showMergeForm === "merge" ? "确认合入主干" : "确认推送并创建 PR"}
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => setShowMergeForm(null)}>
                          取消
                        </Button>
                      </div>
                    </div>
                  )}
                </CardPanel>
              </Card>

              {/* Changed Files List */}
              {diffData && diffData.observation.files.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                    <span>变更文件 ({diffData.observation.files.length})</span>
                    <Button size="icon-xs" variant="ghost" title="刷新 Diff" onClick={() => void refetchDiff()}>
                      <RefreshCw className="size-3" />
                    </Button>
                  </div>
                  <div className="flex flex-col gap-0.5 rounded-xl border border-border/70 bg-muted/20 p-1.5">
                    {diffData.observation.files.map((f) => (
                      <div
                        key={f.path}
                        className="group flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs hover:bg-accent/60"
                      >
                        <div className="flex min-w-0 items-center gap-2 font-mono">
                          <Badge size="sm" variant="secondary" className="w-5 justify-center px-0 font-mono">
                            {f.status}
                          </Badge>
                          <span className="truncate">{f.path}</span>
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          title="引用该文件到输入框"
                          onClick={() => {
                            addMention(selectedTaskId, { path: f.path });
                            document.getElementById("wb-composer-input")?.focus();
                          }}
                          className="h-6 opacity-0 transition-opacity group-hover:opacity-100"
                        >
                          <AtSign className="size-3" />
                          <span>引用</span>
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* WIP Checkpoints Rollback Strip (coss Collapsible) */}
              {diffData && diffData.wipCheckpoints.length > 0 && !isClosed && (
                <Collapsible className="rounded-xl border border-border/70 bg-muted/15 px-3 py-2 text-xs">
                  <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 font-medium text-muted-foreground hover:text-foreground">
                    <span className="flex items-center gap-1.5">
                      <History className="size-3.5" />
                      <span>WIP 检查点 ({diffData.wipCheckpoints.length}) · 可一键回滚</span>
                    </span>
                    <ChevronDown className="size-3.5" />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="mt-2 flex flex-col gap-1.5">
                      {diffData.wipCheckpoints.map((cp) => (
                        <div
                          key={cp.hash}
                          className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background px-2 py-1"
                        >
                          <div className="min-w-0 flex-1 truncate font-mono text-[11px]">
                            <span className="text-muted-foreground">{cp.shortHash}</span> {cp.subject}
                          </div>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busyAction !== null}
                            onClick={() => setRollbackTarget({ hash: cp.hash, shortHash: cp.shortHash })}
                          >
                            <RotateCcw className="size-3" />
                            <span>回滚</span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              )}

              {/* Diff Patch Viewer */}
              {diffLoading ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <Spinner className="size-4" />
                  <span>加载 Diff...</span>
                </div>
              ) : (
                renderDiffLines(diffData?.observation.diff ?? "")
              )}
            </div>
          )}

          {effectiveTab === "checks" && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-foreground">项目检查（透明信号）</div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  loading={busyAction === "checks"}
                  onClick={() => void handleRunChecks()}
                >
                  <Play className="size-3" />
                  <span>运行 Checks</span>
                </Button>
              </div>

              {state.latestChecks && state.latestChecks.results.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {detail.checksStale && (
                    <Alert variant="warning" className="text-xs">
                      <AlertTriangle />
                      <AlertDescription>上次检查后代码已有新变更，可点击上方按钮重跑。</AlertDescription>
                    </Alert>
                  )}
                  {state.latestChecks.results.map((r) => (
                    <Card key={r.id} className="rounded-xl">
                      <CardPanel className="p-2.5 text-xs">
                        <button
                          type="button"
                          onClick={() => void toggleCheckLog(r.id)}
                          className="flex w-full items-center justify-between gap-2 text-left"
                        >
                          <div className="flex min-w-0 items-center gap-2 font-medium">
                            {r.passed ? (
                              <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                            ) : (
                              <XCircle className="size-3.5 shrink-0 text-red-500" />
                            )}
                            <span className="shrink-0">{r.name}</span>
                            <span className="truncate font-mono text-[11px] text-muted-foreground">{r.command}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                            <span className="tabular-nums">{(r.durationMs / 1000).toFixed(1)}s</span>
                            <ChevronDown className="size-3.5" />
                          </div>
                        </button>
                        {openCheckLogId === r.id && (
                          <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap">
                            {checkLogs[r.id] ?? r.outputPreview ?? "(无输出)"}
                          </pre>
                        )}
                      </CardPanel>
                    </Card>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
                  暂无检查记录。可在「项目设置 → Checks 命令」配置 <code>typecheck</code> / <code>test</code> 命令。
                </div>
              )}

              {/* Sandbox Preview */}
              <Card className="rounded-xl">
                <CardPanel className="flex items-center justify-between gap-2 p-3.5 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-foreground">一键沙箱预览</div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {projectData?.project?.worktree?.previewCommand || "尚未配置 worktree.previewCommand"}
                    </div>
                  </div>
                  {preview.state === "running" ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {preview.url && (
                        <Button
                          size="xs"
                          render={<a href={preview.url} target="_blank" rel="noreferrer" />}
                        >
                          <span>打开预览</span>
                          <ExternalLink className="size-3" />
                        </Button>
                      )}
                      <Button
                        size="icon-xs"
                        variant="destructive"
                        title="停止预览"
                        onClick={() =>
                          void runAction("stop-preview", async () => {
                            await api.stopPreview(selectedTaskId, activeProjectId);
                            invalidateProjectTasks(activeProjectId, selectedTaskId);
                          })
                        }
                      >
                        <Square className="size-3" />
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!projectData?.project?.worktree?.previewCommand || busyAction !== null}
                      loading={busyAction === "start-preview"}
                      onClick={() =>
                        void runAction("start-preview", async () => {
                          await api.startPreview(selectedTaskId, activeProjectId);
                          invalidateProjectTasks(activeProjectId, selectedTaskId);
                        })
                      }
                    >
                      <Play className="size-3" />
                      <span>启动预览</span>
                    </Button>
                  )}
                </CardPanel>
              </Card>
            </div>
          )}

          {effectiveTab === "plan" && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-foreground">任务方案（plan.md · 按需自由编辑）</div>
                <div className="flex gap-1.5">
                  {editingPlan ? (
                    <>
                      <Button
                        size="xs"
                        disabled={busyAction !== null}
                        loading={busyAction === "plan"}
                        onClick={() => void handleSavePlan()}
                      >
                        保存
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => setEditingPlan(false)}>
                        取消
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setPlanDraft(detail.planMarkdown ?? "");
                        setEditingPlan(true);
                      }}
                    >
                      编辑
                    </Button>
                  )}
                </div>
              </div>

              {editingPlan ? (
                <Textarea
                  rows={18}
                  value={planDraft}
                  onChange={(e) => setPlanDraft(e.target.value)}
                  className="font-mono text-xs leading-relaxed"
                />
              ) : (
                <MarkdownContent content={detail.planMarkdown ?? ""} />
              )}
            </div>
          )}

          {effectiveTab === "runs" && (
            <div className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-foreground">执行记录与用量 ({state.runs.length})</div>
              {state.runs.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">暂无运行记录</div>
              ) : (
                [...state.runs].reverse().map((run) => (
                  <Card key={run.id} className="rounded-xl">
                    <CardPanel className="p-2.5 text-xs">
                      <button
                        type="button"
                        onClick={() => void toggleRunLog(run.id)}
                        className="flex w-full items-center justify-between gap-2 text-left"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <Badge
                            size="sm"
                            variant={
                              run.status === "succeeded" ? "success" : run.status === "failed" ? "error" : "secondary"
                            }
                          >
                            {run.action}
                          </Badge>
                          <span className="truncate font-mono text-[11px]">
                            {run.harness}/{run.effectiveModel || run.model}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                          <span>{(run.durationMs / 1000).toFixed(1)}s</span>
                          {run.usage?.totalTokens ? <span>{Math.round(run.usage.totalTokens / 1000)}k tok</span> : null}
                        </div>
                      </button>
                      {openRunLogId === run.id && (
                        <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap">
                          {runLogs[run.id] ?? "加载日志..."}
                        </pre>
                      )}
                    </CardPanel>
                  </Card>
                ))
              )}
            </div>
          )}
        </div>
      </ScrollArea>

      {/* coss AlertDialog: WIP Checkpoint Rollback */}
      <AlertDialog open={Boolean(rollbackTarget)} onOpenChange={(next) => !next && setRollbackTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>回滚沙箱到检查点 {rollbackTarget?.shortHash}？</AlertDialogTitle>
            <AlertDialogDescription>
              回滚后，该检查点之后的 Worktree 代码改动将被丢弃，但对话历史会保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!rollbackTarget) return;
                const target = rollbackTarget;
                setRollbackTarget(null);
                void runAction(`rb-${target.hash}`, async () => {
                  await api.rollbackWorktree(selectedTaskId, target.hash, activeProjectId);
                  invalidateProjectTasks(activeProjectId, selectedTaskId);
                  showToast(`已回滚到 ${target.shortHash}`, "success");
                });
              }}
            >
              确认回滚
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Force Worktree Cleanup */}
      <AlertDialog open={forceCleanupConfirm} onOpenChange={setForceCleanupConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>强制丢弃并清理 Worktree？</AlertDialogTitle>
            <AlertDialogDescription>
              沙箱中存在未合入主干的代码改动，强制清理将永久删除这些改动并释放磁盘空间。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setForceCleanupConfirm(false);
                void runAction("cleanup-wt-force", async () => {
                  await api.cleanupWorktree(selectedTaskId, true, activeProjectId);
                  invalidateProjectTasks(activeProjectId, selectedTaskId);
                  showToast("已清理 Worktree", "success");
                });
              }}
            >
              确认强制清理
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </RightPanelFrame>
  );
}
