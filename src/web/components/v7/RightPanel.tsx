import { useState } from "react";
import {
  Activity,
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
  Loader2,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../../api.ts";
import { invalidateProjectTasks, useProjectQuery, useTaskDetailQuery, useTaskDiffQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore, type RightPanelTab } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";

function renderDiffLines(diffText: string) {
  if (!diffText.trim()) {
    return <div className="py-8 text-center text-xs text-muted-foreground">当前 Worktree 相对基线无代码改动</div>;
  }
  const lines = diffText.split("\n");
  return (
    <pre className="overflow-x-auto rounded-xl border border-border/70 bg-muted/30 p-3 font-mono text-[11.5px] leading-5">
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
  );
}

export function RightPanel() {
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const rightPanelWidth = useUiStore((s) => s.rightPanelWidth);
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

  if (!rightPanelOpen || !selectedTaskId || !taskData) return null;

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
      showToast(res.snapshot.allPassed ? "所有 Checks 已通过" : "存在失败的 Check", res.snapshot.allPassed ? "success" : "error");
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
    <aside
      data-testid="v7-right-panel"
      style={{ width: rightPanelWidth }}
      className="flex h-full shrink-0 flex-col border-l border-border bg-background"
    >
      {/* Tabs Header */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 px-3">
        <div className="flex items-center gap-1">
          {(
            [
              { id: "diff", label: "Diff", icon: FileDiff },
              { id: "checks", label: "Checks", icon: CheckCircle2 },
              ...(hasPlan || editingPlan ? [{ id: "plan", label: "Plan", icon: FileText }] : []),
              { id: "runs", label: "Runs", icon: Activity },
            ] as Array<{ id: RightPanelTab; label: string; icon: typeof FileDiff }>
          ).map((tab) => {
            const IconComp = tab.icon;
            const active = effectiveTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`right-tab-${tab.id}`}
                onClick={() => setRightTab(tab.id)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors ${
                  active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                }`}
              >
                <IconComp className="size-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <Button size="icon-xs" variant="ghost" title="收起面板" onClick={() => setRightPanelOpen(false)}>
          <X className="size-4" />
        </Button>
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-4">
        {effectiveTab === "diff" && (
          <div className="flex flex-col gap-4">
            {/* Delivery Header Card */}
            <div className="rounded-xl border border-border/80 bg-muted/25 p-3">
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
                                if (!window.confirm("沙箱中有未合并改动，确认强制丢弃并清理 Worktree？")) return;
                                await api.cleanupWorktree(selectedTaskId, true, activeProjectId);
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
              {(state.latestChecks && !state.latestChecks.allPassed) || detail.checksStale || state.latestReview?.verdict === "block" ? (
                <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                  {state.latestChecks && !state.latestChecks.allPassed && (
                    <Badge size="sm" variant="error">Checks 有失败项（不阻断合并，请核对 Diff）</Badge>
                  )}
                  {detail.checksStale && (
                    <Badge size="sm" variant="warning">代码有新改动，Checks 已过期</Badge>
                  )}
                  {state.latestReview?.verdict === "block" && !detail.reviewStale && (
                    <Badge size="sm" variant="warning">异构审查标记了阻塞建议</Badge>
                  )}
                </div>
              ) : null}

              {/* Existing PR Link */}
              {state.delivery?.pr && (
                <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-background/80 px-2.5 py-1.5 text-xs">
                  <a
                    href={state.delivery.pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 font-medium text-blue-600 hover:underline dark:text-blue-400"
                  >
                    <GitPullRequest className="size-3.5" />
                    <span>PR #{state.delivery.pr.number} · {state.delivery.pr.state}</span>
                    <ExternalLink className="size-3" />
                  </a>
                  <Button size="xs" variant="ghost" disabled={busyAction !== null} onClick={() => void handleSyncPr()}>
                    同步状态
                  </Button>
                </div>
              )}

              {/* Delivery Commit Input Drawer */}
              {showMergeForm && (
                <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
                  <label className="text-[11px] font-medium text-muted-foreground">
                    {showMergeForm === "merge" ? "Squash 提交信息（合入后自动清理 Worktree）" : "PR 标题与提交信息"}
                  </label>
                  <input
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:border-ring"
                  />
                  {showMergeForm === "pr" && (
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={releaseAfterPr}
                        onChange={(e) => setReleaseAfterPr(e.target.checked)}
                      />
                      <span>推送创建 PR 后立即释放本地 Worktree 磁盘空间</span>
                    </label>
                  )}
                  <div className="flex gap-1.5">
                    <Button
                      size="xs"
                      disabled={busyAction !== null}
                      data-testid="deliver-confirm-btn"
                      onClick={() => void (showMergeForm === "merge" ? handleMerge() : handleCreatePr())}
                    >
                      {busyAction ? <Loader2 className="size-3 animate-spin" /> : null}
                      <span>{showMergeForm === "merge" ? "确认合入主干" : "确认推送并创建 PR"}</span>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setShowMergeForm(null)}>
                      取消
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Changed Files List */}
            {diffData && diffData.observation.files.length > 0 && (
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                  <span>变更文件 ({diffData.observation.files.length})</span>
                  <button type="button" onClick={() => void refetchDiff()} className="hover:text-foreground">
                    <RefreshCw className="size-3" />
                  </button>
                </div>
                <div className="flex flex-col gap-0.5 rounded-xl border border-border/70 bg-muted/20 p-1.5">
                  {diffData.observation.files.map((f) => (
                    <div
                      key={f.path}
                      className="group flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs hover:bg-accent/60"
                    >
                      <div className="flex min-w-0 items-center gap-2 font-mono">
                        <span className="w-4 shrink-0 text-center text-[11px] font-semibold text-muted-foreground">
                          {f.status}
                        </span>
                        <span className="truncate">{f.path}</span>
                      </div>
                      <button
                        type="button"
                        title="引用该文件到输入框"
                        onClick={() => {
                          addMention(selectedTaskId, { path: f.path });
                          document.getElementById("v7-composer-input")?.focus();
                        }}
                        className="hidden shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-background hover:text-foreground group-hover:inline-flex"
                      >
                        <AtSign className="size-3" />
                        <span>引用</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* WIP Checkpoints Rollback Strip */}
            {diffData && diffData.wipCheckpoints.length > 0 && !isClosed && (
              <details className="rounded-xl border border-border/70 bg-muted/15 px-3 py-2 text-xs">
                <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-muted-foreground">
                  <History className="size-3.5" />
                  <span>WIP 检查点 ({diffData.wipCheckpoints.length}) · 可一键回滚</span>
                </summary>
                <div className="mt-2 flex flex-col gap-1.5">
                  {diffData.wipCheckpoints.map((cp) => (
                    <div key={cp.hash} className="flex items-center justify-between gap-2 rounded-lg bg-background px-2 py-1">
                      <div className="min-w-0 flex-1 truncate font-mono text-[11px]">
                        <span className="text-muted-foreground">{cp.shortHash}</span> {cp.subject}
                      </div>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction(`rb-${cp.hash}`, async () => {
                            if (!window.confirm(`确认回滚沙箱到检查点 ${cp.shortHash}？之后的改动将被丢弃。`)) return;
                            await api.rollbackWorktree(selectedTaskId, cp.hash, activeProjectId);
                            invalidateProjectTasks(activeProjectId, selectedTaskId);
                            showToast(`已回滚到 ${cp.shortHash}`, "success");
                          })
                        }
                      >
                        <RotateCcw className="size-3" />
                        <span>回滚</span>
                      </Button>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* Diff Patch Viewer */}
            {diffLoading ? (
              <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                <Loader2 className="mr-2 size-4 animate-spin" />
                <span>加载 Diff...</span>
              </div>
            ) : (
              renderDiffLines(diffData?.observation.diff ?? "")
            )}
          </div>
        )}

        {effectiveTab === "checks" && (
          <div className="flex flex-col gap-4">
            {/* Project Checks Section */}
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-foreground">项目检查（透明信号）</div>
              <Button size="xs" variant="outline" disabled={busyAction !== null} onClick={() => void handleRunChecks()}>
                {busyAction === "checks" ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                <span>运行 Checks</span>
              </Button>
            </div>

            {state.latestChecks && state.latestChecks.results.length > 0 ? (
              <div className="flex flex-col gap-2">
                {detail.checksStale && (
                  <div className="rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                    上次检查后代码已有新变更，可点击上方按钮重跑。
                  </div>
                )}
                {state.latestChecks.results.map((r) => (
                  <div key={r.id} className="rounded-xl border border-border/70 bg-muted/20 p-2.5 text-xs">
                    <button
                      type="button"
                      onClick={() => void toggleCheckLog(r.id)}
                      className="flex w-full items-center justify-between gap-2 text-left"
                    >
                      <div className="flex items-center gap-2 font-medium">
                        {r.passed ? (
                          <CheckCircle2 className="size-3.5 text-emerald-500" />
                        ) : (
                          <XCircle className="size-3.5 text-red-500" />
                        )}
                        <span>{r.name}</span>
                        <span className="font-mono text-[11px] text-muted-foreground">{r.command}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <span className="tabular-nums">{(r.durationMs / 1000).toFixed(1)}s</span>
                        <ChevronDown className="size-3.5" />
                      </div>
                    </button>
                    {openCheckLogId === r.id && (
                      <pre className="mt-2 max-h-60 overflow-auto rounded-lg bg-background p-2 font-mono text-[11px] whitespace-pre-wrap">
                        {checkLogs[r.id] ?? r.outputPreview ?? "(无输出)"}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                暂无检查记录。可在「项目设置 → Checks」配置 `typecheck` / `test` 命令。
              </div>
            )}

            {/* Sandbox Preview */}
            <div className="rounded-xl border border-border/70 bg-muted/20 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-foreground">一键沙箱预览</div>
                  <div className="text-[11px] text-muted-foreground">
                    {projectData?.project?.worktree?.previewCommand || "尚未配置 worktree.previewCommand"}
                  </div>
                </div>
                {preview.state === "running" ? (
                  <div className="flex items-center gap-1.5">
                    {preview.url && (
                      <a
                        href={preview.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2.5 text-xs text-primary-foreground"
                      >
                        <span>打开预览</span>
                        <ExternalLink className="size-3" />
                      </a>
                    )}
                    <Button
                      size="xs"
                      variant="destructive"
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
              </div>
            </div>
          </div>
        )}

        {effectiveTab === "plan" && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-foreground">任务方案（plan.md · 按需自由编辑）</div>
              <div className="flex gap-1.5">
                {editingPlan ? (
                  <>
                    <Button size="xs" disabled={busyAction !== null} onClick={() => void handleSavePlan()}>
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
              <textarea
                rows={18}
                value={planDraft}
                onChange={(e) => setPlanDraft(e.target.value)}
                className="w-full rounded-xl border border-border bg-muted/20 p-3 font-mono text-xs leading-relaxed outline-none focus:border-ring"
              />
            ) : (
              <div className="prose prose-sm dark:prose-invert max-w-none text-[13.5px]">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{detail.planMarkdown ?? ""}</ReactMarkdown>
              </div>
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
                <div key={run.id} className="rounded-xl border border-border/70 bg-muted/20 p-2.5 text-xs">
                  <button
                    type="button"
                    onClick={() => void toggleRunLog(run.id)}
                    className="flex w-full items-center justify-between gap-2 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge
                        size="sm"
                        variant={run.status === "succeeded" ? "success" : run.status === "failed" ? "error" : "secondary"}
                      >
                        {run.action}
                      </Badge>
                      <span className="truncate font-mono text-[11px]">{run.harness}/{run.effectiveModel || run.model}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                      <span>{(run.durationMs / 1000).toFixed(1)}s</span>
                      {run.usage?.totalTokens ? <span>{Math.round(run.usage.totalTokens / 1000)}k tok</span> : null}
                    </div>
                  </button>
                  {openRunLogId === run.id && (
                    <pre className="mt-2 max-h-60 overflow-auto rounded-lg bg-background p-2 font-mono text-[11px] whitespace-pre-wrap">
                      {runLogs[run.id] ?? "加载日志..."}
                    </pre>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
