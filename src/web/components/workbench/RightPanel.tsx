import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  GitPullRequest,
  History,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../../api.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import type { ModelTarget } from "../../../core/types.ts";
import { invalidateProjectTasks, useHubStateQuery, useProjectQuery, useTaskDetailQuery, useTaskDiffQuery } from "../../queries.ts";
import { resolveRememberedModelTarget } from "../../lib/models.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useLastModelStore } from "../../stores/lastModelStore.ts";
import { RIGHT_PANEL_MIN_WIDTH, useUiStore, type RightPanelTab } from "../../stores/uiStore.ts";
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
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogPrimitive, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuSub, MenuSubPopup, MenuSubTrigger, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Tabs, TabsList, TabsTab } from "../ui/tabs.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { PlanDocumentPreview } from "./PlanDocumentPreview.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";
import { TaskDiffView } from "./TaskDiffView.tsx";
import { WorkbenchPanel } from "./WorkbenchPanel.tsx";

function resizeLimit(panel: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(panel).maxWidth);
}

function RightPanelFrame({ open, children }: { open: boolean; children?: ReactNode }) {
  const width = useUiStore((s) => s.rightPanelWidth);
  const setWidth = useUiStore((s) => s.setRightPanelWidth);
  const handleRef = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState<number>();
  const drag = useRef<{ id: number; x: number; width: number; max: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const handle = handleRef.current!;
    const panel = handle.parentElement!;
    const workspace = handle.closest(".workbench-workspace")!;
    const updateLimit = () => setLimit(resizeLimit(panel));
    updateLimit();
    const observer = new ResizeObserver(updateLimit);
    observer.observe(workspace);
    observer.observe(workspace.parentElement!);
    return () => observer.disconnect();
  }, [open]);

  function resizeTo(nextWidth: number, max: number) {
    setWidth(nextWidth >= max ? null : nextWidth);
  }

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    const handle = event.currentTarget;
    const panel = handle.parentElement!;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      width: panel.getBoundingClientRect().width,
      max: resizeLimit(panel),
    };
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = "true";
    handle.focus({ preventScroll: true });
    event.preventDefault();
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    resizeTo(start.width + start.x - event.clientX, limit ?? start.max);
  }

  function stopResize(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    const panel = event.currentTarget.parentElement!;
    const width = panel.getBoundingClientRect().width;
    const max = resizeLimit(panel);
    switch (event.key) {
      case "ArrowLeft": resizeTo(width + 16, max); break;
      case "ArrowRight": resizeTo(width - 16, max); break;
      case "Home": resizeTo(RIGHT_PANEL_MIN_WIDTH, max); break;
      case "End": setWidth(null); break;
      default: return;
    }
    event.preventDefault();
  }

  return (
    <WorkbenchPanel side="right" open={open} width={width}>
      <div
        ref={handleRef}
        className="right-panel-resizer"
        role="separator"
        tabIndex={0}
        title="拖动调整右侧工程面板宽度"
        aria-label="调整右侧工程面板宽度"
        aria-controls="wb-right-panel"
        aria-orientation="vertical"
        aria-valuemin={Math.min(RIGHT_PANEL_MIN_WIDTH, limit ?? RIGHT_PANEL_MIN_WIDTH)}
        aria-valuemax={limit}
        aria-valuenow={limit === undefined ? undefined : Math.min(width ?? limit, limit)}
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
  const addPlanQuote = useDraftStore((s) => s.addPlanQuote);

  const enabled = rightPanelOpen && Boolean(selectedTaskId);
  const projectKey = activeProjectId ?? "__local__";
  const rememberedReviewer = useLastModelStore((s) => s.reviewerTargetsByProject[projectKey] ?? null);
  const rememberedSummarizer = useLastModelStore((s) => s.summarizerTargetsByProject[projectKey] ?? null);
  const rememberReviewerModel = useLastModelStore((s) => s.rememberReviewerModel);
  const rememberSummarizerModel = useLastModelStore((s) => s.rememberSummarizerModel);
  const { data: projectData } = useProjectQuery(activeProjectId, enabled);
  const { data: taskData } = useTaskDetailQuery(activeProjectId, selectedTaskId, enabled);
  const { data: diffData, isLoading: diffLoading, isFetching: diffFetching, isError: diffFailed, refetch: refetchDiff } =
    useTaskDiffQuery(activeProjectId, selectedTaskId, enabled);
  const { data: hubData } = useHubStateQuery(enabled);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [deliverySubject, setDeliverySubject] = useState("");
  const [deliveryBody, setDeliveryBody] = useState("");
  const [deliveryPrBody, setDeliveryPrBody] = useState("");
  const [summarizerTarget, setSummarizerTarget] = useState<ModelTarget | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestDone, setSuggestDone] = useState(false);
  const editedDeliveryFields = useRef<Set<"subject" | "body" | "prBody">>(new Set());
  const suggestAbortRef = useRef<AbortController | null>(null);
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
  const deliveryTrigger = useRef<HTMLButtonElement>(null);

  if (!selectedTaskId || !taskData) return <RightPanelFrame open={false} />;

  const { detail, preview, activeRun } = taskData;
  const state = detail.state;
  const harnesses = hubData?.harnesses ?? [];
  const reviewerTarget = hubData
    ? resolveRememberedModelTarget(harnesses, rememberedReviewer) ?? resolveConversationTarget(harnesses, state.runs)
    : null;
  const hasPlan = detail.planMarkdown !== null;
  const effectiveTab: RightPanelTab = rightTab === "plan" && !hasPlan && !editingPlan ? "diff" : rightTab;
  const hasChanges = (diffData?.diffStats.filesChanged ?? detail.diffStats.filesChanged) > 0;
  const isClosed = state.status === "closed";
  const canDeliver = !isClosed && Boolean(state.worktree.path);
  const pr = state.delivery?.pr;
  const checkpoints = !isClosed ? diffData?.wipCheckpoints : undefined;
  const branchLabel = `${state.worktree.branch || "主工作区"}${diffData?.baseBranch ? ` → ${diffData.baseBranch}` : ""}`;
  const failedChecks = state.latestChecks && !state.latestChecks.allPassed;
  const reviewWarning = state.latestReview?.verdict === "block" && !detail.reviewStale;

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

  const closeDeliveryForm = () => {
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    setSuggesting(false);
    setShowMergeForm(null);
  };

  const openDeliveryForm = (mode: "merge" | "pr") => {
    // Deterministic fallback only: opening the dialog never calls the model.
    const subject = diffData?.suggestedCommitMessage || state.title;
    const body = (diffData?.observation.files ?? [])
      .slice(0, 8)
      .map((file) =>
        typeof file.additions === "number" || typeof file.deletions === "number"
          ? `- \`${file.path}\`（+${file.additions ?? 0}/-${file.deletions ?? 0}）`
          : `- \`${file.path}\``,
      )
      .join("\n");
    const fingerprint = diffData?.observation.fingerprint ?? null;
    const verificationLines: string[] = [];
    if (fingerprint && state.latestChecks?.codeTreeHash === fingerprint) {
      for (const check of state.latestChecks.results) {
        verificationLines.push(`- ${check.name}：${check.passed ? "通过" : "失败"}`);
      }
    }
    if (fingerprint && state.latestReview?.reviewedCodeTreeHash === fingerprint) {
      verificationLines.push(
        `- 代码审查：${state.latestReview.verdict}${state.latestReview.summary ? `（${state.latestReview.summary}）` : ""}`,
      );
    }
    const prBody = `## 变更\n${body || "- 见 Diff"}${verificationLines.length ? `\n\n## 验证\n${verificationLines.join("\n")}` : ""}`;
    setDeliverySubject(subject);
    setDeliveryBody(body);
    setDeliveryPrBody(prBody);
    setSuggestDone(false);
    editedDeliveryFields.current = new Set();
    setSummarizerTarget(
      resolveRememberedModelTarget(harnesses, rememberedSummarizer) ?? resolveConversationTarget(harnesses, state.runs),
    );
    setShowMergeForm(mode);
  };

  const markDeliveryFieldEdited = (field: "subject" | "body" | "prBody") => {
    if (suggesting) editedDeliveryFields.current.add(field);
  };

  const handleSummarizerChange = (next: ModelTarget) => {
    setSummarizerTarget(next);
    rememberSummarizerModel(projectKey, next);
  };

  const handleRunReview = () =>
    runAction("review", async () => {
      if (!reviewerTarget) return;
      const res = await api.dispatchTurn(
        selectedTaskId,
        {
          text: "/review",
          runnerOverride: reviewerTarget,
          dispatch: activeRun?.status === "running" ? "queue" : "send",
        },
        activeProjectId,
      );
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(
        res.result.kind === "queued" ? "已加入队列，当前运行结束后执行代码审查" : "已开始代码审查",
        "info",
      );
    });

  const handleGenerateDeliveryText = async (force: boolean) => {
    if (!summarizerTarget || suggesting) return;
    suggestAbortRef.current?.abort();
    const controller = new AbortController();
    suggestAbortRef.current = controller;
    editedDeliveryFields.current = new Set();
    setSuggesting(true);
    try {
      const res = await api.suggestDeliveryText(
        selectedTaskId,
        { target: summarizerTarget, force },
        activeProjectId,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const edited = editedDeliveryFields.current;
      if (!edited.has("subject")) setDeliverySubject(res.subject);
      if (!edited.has("body")) setDeliveryBody(res.body);
      if (!edited.has("prBody")) setDeliveryPrBody(res.prBody);
      if (res.resolvedTarget) setSummarizerTarget(res.resolvedTarget);
      setSuggestDone(true);
      showToast(
        res.source === "model" ? "已基于最终 Diff 生成提交文本" : "模型不可用，已回填确定性模板",
        res.source === "model" ? "success" : "info",
      );
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      showToast(err instanceof Error ? `生成提交文本失败：${err.message}` : "生成提交文本失败", "error");
    } finally {
      if (suggestAbortRef.current === controller) {
        suggestAbortRef.current = null;
        setSuggesting(false);
      }
    }
  };

  const composedCommitMessage = () => {
    const subject = deliverySubject.trim() || diffData?.suggestedCommitMessage || state.title;
    const body = deliveryBody.trim();
    return body ? `${subject}\n\n${body}` : subject;
  };

  const resetDeliveryForm = () => {
    setDeliverySubject("");
    setDeliveryBody("");
    setDeliveryPrBody("");
    setSuggestDone(false);
  };

  const handleMerge = () =>
    runAction("merge", async () => {
      await api.mergeTask(selectedTaskId, composedCommitMessage(), activeProjectId);
      setShowMergeForm(null);
      resetDeliveryForm();
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已 Squash 合入本地主干并清理 Worktree", "success");
    });

  const handleCreatePr = () =>
    runAction("pr", async () => {
      const res = await api.createTaskPr(
        selectedTaskId,
        {
          commitMessage: composedCommitMessage(),
          prTitle: deliverySubject.trim() || diffData?.suggestedCommitMessage || state.title,
          prBody: deliveryPrBody.trim() || undefined,
          releaseLocalWorktree: releaseAfterPr,
        },
        activeProjectId,
      );
      setShowMergeForm(null);
      resetDeliveryForm();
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

      {effectiveTab === "diff" && (
        <TaskDiffView
          key={`${activeProjectId}/${selectedTaskId}`}
          observation={diffData?.observation}
          stats={diffData?.diffStats ?? detail.diffStats}
          request={{ loading: diffLoading, fetching: diffFetching, failed: diffFailed, refresh: () => void refetchDiff() }}
          panelOpen={rightPanelOpen}
          onMention={(path) => {
            addMention(selectedTaskId, { path });
            document.getElementById("wb-composer-input")?.focus();
          }}
          signals={(failedChecks || detail.checksStale || reviewWarning) && (
            <>
              {failedChecks && <Badge size="sm" variant="error">Checks 有失败项（不阻断合并）</Badge>}
              {detail.checksStale && <Badge size="sm" variant="warning">代码有新改动，Checks 已过期</Badge>}
              {reviewWarning && <Badge size="sm" variant="warning">异构审查标记了阻塞建议</Badge>}
            </>
          )}
          delivery={(canDeliver || pr || state.worktree.branch || Boolean(checkpoints?.length)) && (
            <Menu>
              <MenuTrigger render={<Button ref={deliveryTrigger} size="xs" variant="ghost" data-testid="task-diff-delivery" />}>
                交付 <ChevronDown className="size-3" />
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-48 max-w-72">
                <MenuGroup>
                  <MenuGroupLabel className="flex items-center gap-1.5 font-mono">
                    <GitBranch className="size-3.5 shrink-0" /><span className="truncate" title={branchLabel}>{branchLabel}</span>
                  </MenuGroupLabel>
                  {canDeliver && (
                    <>
                      <MenuItem data-testid="deliver-merge-open-btn" disabled={!hasChanges || busyAction !== null}
                        onClick={() => openDeliveryForm("merge")}>
                        <GitMerge className="size-3.5" /> 合入主干
                      </MenuItem>
                      {diffData?.remoteProvider && (
                        <MenuItem data-testid="deliver-pr-open-btn" disabled={!hasChanges || busyAction !== null}
                          onClick={() => openDeliveryForm("pr")}>
                          <GitPullRequest className="size-3.5" /> {pr ? "更新 PR" : "创建 PR"}
                        </MenuItem>
                      )}
                    </>
                  )}
                  {pr && (
                    <>
                      <MenuItem render={<a href={pr.url} target="_blank" rel="noreferrer" />}>
                        <ExternalLink className="size-3.5" /> PR #{pr.number} · {pr.state}
                      </MenuItem>
                      <MenuItem disabled={busyAction !== null} onClick={() => void handleSyncPr()}>
                        <RefreshCw className="size-3.5" /> 同步 PR 状态
                      </MenuItem>
                    </>
                  )}
                </MenuGroup>
                {canDeliver && (
                  <>
                    <MenuSeparator />
                    <MenuItem disabled={busyAction !== null} onClick={() =>
                      void runAction("sync-main", async () => {
                        const res = await api.syncWorktree(selectedTaskId, activeProjectId);
                        invalidateProjectTasks(activeProjectId, selectedTaskId);
                        showToast(res.message, res.conflict ? "error" : "success");
                      })
                    }>
                      <RefreshCw className="size-3.5" /> 同步最新主干
                    </MenuItem>
                    {!hasPlan && (
                      <MenuItem onClick={() => {
                        setPlanDraft(`# ${state.title}\n\n`);
                        setEditingPlan(true);
                        setRightTab("plan");
                      }}>
                        <FileText className="size-3.5" /> 新建 plan.md
                      </MenuItem>
                    )}
                  </>
                )}
                {checkpoints && checkpoints.length > 0 && (
                  <MenuSub>
                    <MenuSubTrigger><History className="size-3.5" /> WIP 检查点 ({checkpoints.length})</MenuSubTrigger>
                    <MenuSubPopup className="min-w-52 max-w-72">
                      {checkpoints.map((cp) => (
                        <MenuItem key={cp.hash} disabled={busyAction !== null} title={cp.subject}
                          onClick={() => setRollbackTarget({ hash: cp.hash, shortHash: cp.shortHash })}>
                          <RotateCcw className="size-3.5 shrink-0" />
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">{cp.shortHash}</span>
                          <span className="truncate">{cp.subject}</span>
                        </MenuItem>
                      ))}
                    </MenuSubPopup>
                  </MenuSub>
                )}
                {canDeliver && (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" disabled={busyAction !== null} onClick={() =>
                      void runAction("cleanup-wt", async () => {
                        const res = await api.cleanupWorktree(selectedTaskId, false, activeProjectId);
                        if (!res.cleaned && res.hadUnsavedWork) {
                          setForceCleanupConfirm(true);
                          return;
                        }
                        invalidateProjectTasks(activeProjectId, selectedTaskId);
                        showToast("已清理 Worktree", "success");
                      })
                    }>
                      <Trash2 className="size-3.5" /> 清理 Worktree
                    </MenuItem>
                  </>
                )}
              </MenuPopup>
            </Menu>
          )}
        />
      )}

      {effectiveTab !== "diff" && (
        <ScrollArea className="min-h-0 flex-1" contentProps={{ className: "p-4" }} scrollFade>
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

              {/* Manual Code Review */}
              <Card className="rounded-xl" data-testid="manual-review-card">
                <CardPanel className="space-y-3 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-foreground">代码审查（手动触发）</span>
                      {state.latestReview && (
                        <Badge
                          size="sm"
                          variant={
                            state.latestReview.verdict === "pass"
                              ? "success"
                              : state.latestReview.verdict === "concern"
                                ? "warning"
                                : "error"
                          }
                        >
                          {state.latestReview.verdict === "pass"
                            ? "通过"
                            : state.latestReview.verdict === "concern"
                              ? "存在关注点"
                              : "建议修复"}
                        </Badge>
                      )}
                      {state.latestReview && detail.reviewStale && (
                        <Badge size="sm" variant="secondary">已过期</Badge>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="manual-review-btn"
                      disabled={isClosed || !reviewerTarget || busyAction !== null}
                      loading={busyAction === "review"}
                      onClick={() => void handleRunReview()}
                    >
                      <ShieldCheck className="size-3" />
                      <span>执行审查</span>
                    </Button>
                  </div>
                  {reviewerTarget ? (
                    <ModelTargetSettings
                      value={reviewerTarget}
                      harnesses={harnesses}
                      onChange={(next) => rememberReviewerModel(projectKey, next)}
                      selectTestId="manual-review-select"
                      effortTestId="manual-review-effort"
                      ariaLabel="审查模型"
                      effortTitle="审查模型思考深度"
                      disabled={isClosed || busyAction === "review"}
                    />
                  ) : (
                    <p className="text-xs text-muted-foreground">正在加载模型列表…</p>
                  )}
                  {state.latestReview?.summary && (
                    <p className="line-clamp-2 text-[11px] text-muted-foreground">
                      最近审查：{state.latestReview.summary}
                    </p>
                  )}
                </CardPanel>
              </Card>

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
                <PlanDocumentPreview
                  content={detail.planMarkdown ?? ""}
                  identity={`${activeProjectId}/${selectedTaskId}/${detail.planMarkdown ?? ""}`}
                  disabled={isClosed}
                  onAddQuote={(text) => {
                    const res = addPlanQuote(selectedTaskId, text);
                    if (!res.ok) {
                      showToast(res.message, "error");
                      return false;
                    }
                    return true;
                  }}
                />
              )}
            </div>
          )}

          {effectiveTab === "runs" && (
            <div className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-foreground">执行记录与用量 ({state.runs.length})</div>
              {state.runs.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">暂无运行记录</div>
              ) : (
                <div className="run-tree" data-testid="run-tree">
                  {[...state.runs].reverse().map((run) => {
                    const expanded = openRunLogId === run.id;
                    return (
                      <div key={run.id} className="run-tree-item text-xs" data-testid={`run-tree-row-${run.id}`}>
                        <span className="run-tree-dot" data-status={run.status} aria-hidden="true" />
                        <button
                          type="button"
                          aria-expanded={expanded}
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
                            <ChevronDown
                              className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}
                              aria-hidden="true"
                            />
                          </div>
                        </button>
                        {expanded && (
                          <pre className="run-tree-log max-h-60 overflow-auto">
                            {runLogs[run.id] ?? "加载日志..."}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </ScrollArea>
      )}

      <Dialog open={showMergeForm !== null} onOpenChange={(open) => { if (!open) closeDeliveryForm(); }}>
        <DialogPopup finalFocus={deliveryTrigger}>
          <DialogHeader>
            <DialogTitle>{showMergeForm === "merge" ? "合入主干" : pr ? "更新 PR" : "创建 PR"}</DialogTitle>
            <DialogDescription>
              {showMergeForm === "merge"
                ? "Squash 合入后将自动清理 Worktree。可手动基于最终 Diff 生成提交文本。"
                : "提交信息、PR 标题与 PR 正文相互分离。可手动基于最终 Diff 生成提交文本。"}
            </DialogDescription>
          </DialogHeader>
          <form className="contents" onSubmit={(event) => {
            event.preventDefault();
            if (busyAction === null && !suggesting) void (showMergeForm === "merge" ? handleMerge() : handleCreatePr());
          }}>
            <DialogPanel className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wb-delivery-message">标题</Label>
                <Input
                  id="wb-delivery-message"
                  data-testid="delivery-subject-input"
                  value={deliverySubject}
                  onChange={(event) => { markDeliveryFieldEdited("subject"); setDeliverySubject(event.target.value); }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wb-delivery-body">提交信息正文</Label>
                <Textarea
                  id="wb-delivery-body"
                  data-testid="delivery-body-input"
                  rows={4}
                  value={deliveryBody}
                  onChange={(event) => { markDeliveryFieldEdited("body"); setDeliveryBody(event.target.value); }}
                />
              </div>
              {showMergeForm === "pr" && (
                <div className="space-y-1.5">
                  <Label htmlFor="wb-delivery-pr-body">PR 正文</Label>
                  <Textarea
                    id="wb-delivery-pr-body"
                    data-testid="delivery-pr-body-input"
                    rows={6}
                    value={deliveryPrBody}
                    onChange={(event) => { markDeliveryFieldEdited("prBody"); setDeliveryPrBody(event.target.value); }}
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <Label>交付总结模型</Label>
                {summarizerTarget ? (
                  <ModelTargetSettings
                    value={summarizerTarget}
                    harnesses={hubData?.harnesses ?? []}
                    onChange={handleSummarizerChange}
                    selectTestId="delivery-summarizer-select"
                    effortTestId="delivery-summarizer-effort"
                    ariaLabel="交付总结模型"
                    effortTitle="交付总结模型思考深度"
                    disabled={suggesting}
                  />
                ) : (
                  <p className="text-xs text-muted-foreground">正在加载模型列表…</p>
                )}
              </div>
              {showMergeForm === "pr" && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox checked={releaseAfterPr} onCheckedChange={(value) => setReleaseAfterPr(Boolean(value))} />
                  <span>推送创建 PR 后立即释放本地 Worktree 磁盘空间</span>
                </label>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={!summarizerTarget || busyAction !== null}
                loading={suggesting}
                data-testid="delivery-generate-btn"
                onClick={() => void handleGenerateDeliveryText(suggestDone)}
              >
                <Sparkles className="size-3.5" />
                <span>{suggestDone ? "重新生成" : "生成提交文本"}</span>
              </Button>
              <DialogPrimitive.Close render={<Button variant="ghost" />}>取消</DialogPrimitive.Close>
              <Button type="submit" disabled={busyAction !== null || suggesting} loading={busyAction === "merge" || busyAction === "pr"}
                data-testid="deliver-confirm-btn">
                {showMergeForm === "merge" ? "确认合入主干" : "确认推送并创建 PR"}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>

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
