import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import type {
  AgentRunRecord,
  BannerAction,
  DiscussionEntry,
  PendingApprovalItem,
  PendingElicitationItem,
  ThreadMessage,
} from "../../core/types.ts";
import { api, threadAttachmentUrl } from "../api.ts";
import {
  describeClientError,
  formatAgentStatusLabel,
  formatPrStateLabel,
  prStateRef,
  resolveWarningParam,
  t,
  translateRef,
  type UiLanguage,
} from "../i18n.ts";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import {
  adoptDiscussion,
  deleteProjectThreadAction,
  guardRequirementRunLock,
  handleBannerAction,
  isRequirementNotFoundError,
  notifyCascadeSyncResults,
  openRequirement,
  renameProjectThread,
  runBusy,
  sendProjectThreadMessage,
  setRequirementTierAction,
  startNewProjectThread,
  startNewRequirementThread,
  useActiveThreadId,
  useDeliveryQuery,
  useHubStateQuery,
  useProjectQuery,
  useRequirementAskError,
  useRequirementQuery,
  useRequirementsQuery,
  useThreadQuery,
  useThreadRunError,
} from "../queries.ts";
import {
  collectModelOptions,
  completionLabel,
  defaultActionForRequirement,
  findActiveAskRun,
  findLockingRequirementRun,
  formatDateTime,
  formatDurationHuman,
  getPendingRefineAnnotations,
} from "../state.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { AttachmentGallery } from "./AttachmentGallery.tsx";
import { CenterComposer } from "./center-stage/CenterComposer.tsx";
import { CenterStageHeader, type TimelineFilterMode } from "./center-stage/CenterStageHeader.tsx";
import { RunTrackItem } from "./center-stage/RunTrackItem.tsx";
import { ThreadMessageSteps } from "./center-stage/ThreadMessageSteps.tsx";
import { ChatEmptyState, ChatMessage } from "./chat/index.ts";
import { ConsoleMarkdown } from "./ConsoleMarkdown.tsx";
import { DiscussStreamCard } from "./DiscussStreamCard.tsx";
import { Icon } from "./Icon.tsx";
import { useDrawerRunIds } from "./right-drawer/streamHooks.ts";
import { ThreadActionList } from "./ThreadActionCard.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip.tsx";
import { InlineDecisionCard } from "./workspace/InlineDecisionCard.tsx";
import { WorkspaceLoadingState } from "./WorkspaceLoadingState.tsx";
import type { ConfirmApproval } from "./workspace/shared.tsx";

type TimelineItem =
  | { kind: "thread_msg"; at: number; key: string; msg: ThreadMessage }
  | { kind: "discussion"; at: number; key: string; entry: DiscussionEntry }
  | { kind: "run"; at: number; key: string; run: AgentRunRecord; runIndex: number };

const LiveDiscussStreamSlot = memo(function LiveDiscussStreamSlot({
  runId,
  language,
}: {
  runId: string;
  language: UiLanguage;
}) {
  const run = useStreamStore((s) => s.activeRuns[runId]);
  const rawLog = useStreamStore((s) => s.liveRunLogs[runId] ?? "");
  const traceEvents = useStreamStore((s) => s.runTraces[runId]?.events);
  const liveDelta = useStreamStore((s) => s.liveStreamDeltas[runId]);

  if (!run || run.status !== "running") return null;
  return (
    <DiscussStreamCard
      run={run}
      traceEvents={traceEvents}
      liveDelta={liveDelta}
      rawLog={rawLog}
      language={language}
    />
  );
});

export function CenterStage() {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const busy = useUiStore((s) => s.busy);
  const workspaceTab = useUiStore((s) => s.workspaceTab);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setMoreMenuOpen = useUiStore((s) => s.setMoreMenuOpen);
  const setModal = useUiStore((s) => s.setModal);
  const showToast = useUiStore((s) => s.showToast);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const triggerAnchorHighlight = useUiStore((s) => s.triggerAnchorHighlight);
  const focusedRunTrack = useUiStore((s) => s.focusedRunTrack);
  const focusRunTrack = useUiStore((s) => s.focusRunTrack);
  const setComposerIntent = useDraftStore((s) => s.setComposerIntent);

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingApprovalsByRun = useStreamStore((s) => s.pendingApprovalsByRun);
  const pendingElicitationsByRun = useStreamStore((s) => s.pendingElicitationsByRun);
  const setLastThreadError = useStreamStore((s) => s.setLastThreadError);
  const setLastAskError = useStreamStore((s) => s.setLastAskError);

  const { data: hub } = useHubStateQuery();
  const effectiveProjectId = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(effectiveProjectId);
  const projectReady = Boolean(project?.initialized);
  const { data: reqListData } = useRequirementsQuery(effectiveProjectId, "all", projectReady);
  const allRequirements = reqListData?.items ?? [];

  const {
    data: reqData,
    isError: reqIsError,
    error: reqError,
    refetch: refetchReq,
  } = useRequirementQuery(effectiveProjectId, selectedId);
  const d = selectedId ? (reqData?.detail ?? null) : null;

  const isDoneStage = d?.state.stage === "done";
  const { data: deliveryPreview } = useDeliveryQuery(effectiveProjectId, selectedId, Boolean(isDoneStage));

  const { activeThreadId, threads: scopedThreads } = useActiveThreadId(
    effectiveProjectId,
    projectReady,
    d?.state.id ?? selectedId,
  );
  const { data: threadData } = useThreadQuery(effectiveProjectId, activeThreadId, projectReady && Boolean(activeThreadId));
  const thread = activeThreadId ? (threadData?.thread ?? null) : null;

  const { taskRunId, askRunId, threadRunId } = useDrawerRunIds(
    d?.state.id ?? null,
    activeThreadId,
    effectiveProjectId,
  );
  const activeStreamRunId = threadRunId ?? askRunId;
  const lastThreadError = useThreadRunError(activeThreadId);
  const lastReqAskError = useRequirementAskError(d?.state.id ?? null);
  const activeError = lastThreadError ?? lastReqAskError;

  const [timelineFilter, setTimelineFilter] = useState<TimelineFilterMode>("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [approvalConfirm, setApprovalConfirm] = useState<{
    label: string;
    run: (resetSandbox: boolean) => Promise<void>;
  } | null>(null);
  const [renamingThread, setRenamingThread] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmingDeleteThread, setConfirmingDeleteThread] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const feedViewportRef = useRef<HTMLDivElement | null>(null);
  const pendingCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    setApprovalConfirm(null);
    setTimelineFilter("all");
    setComposerIntent(null);
  }, [activeProjectId, selectedId, d?.state.stage, setComposerIntent]);

  useEffect(() => {
    setRenamingThread(false);
    setConfirmingDeleteThread(false);
  }, [activeThreadId, activeProjectId]);

  const pendingApprovals = useMemo(() => {
    const out: PendingApprovalItem[] = [];
    const seen = new Set<string>();
    const add = (item: PendingApprovalItem) => {
      if (seen.has(item.approvalId)) return;
      seen.add(item.approvalId);
      out.push(item);
    };
    for (const [runId, list] of Object.entries(pendingApprovalsByRun)) {
      for (const item of list) {
        if (d) {
          if (item.requirementId === d.state.id) {
            if (effectiveProjectId && item.projectId && item.projectId !== effectiveProjectId) continue;
            if (project?.root && item.root && item.root !== project.root) continue;
            add(item);
          } else if (activeStreamRunId && runId === activeStreamRunId) {
            add(item);
          }
        } else if (activeStreamRunId && runId === activeStreamRunId) {
          add(item);
        }
      }
    }
    return out;
  }, [activeStreamRunId, d, effectiveProjectId, pendingApprovalsByRun, project?.root]);

  const pendingElicitations = useMemo(() => {
    const out: PendingElicitationItem[] = [];
    const seen = new Set<string>();
    const add = (item: PendingElicitationItem) => {
      if (seen.has(item.elicitationId)) return;
      seen.add(item.elicitationId);
      out.push(item);
    };
    for (const [runId, list] of Object.entries(pendingElicitationsByRun)) {
      for (const item of list) {
        if (d) {
          if (item.requirementId === d.state.id) {
            if (effectiveProjectId && item.projectId && item.projectId !== effectiveProjectId) continue;
            if (project?.root && item.root && item.root !== project.root) continue;
            add(item);
          } else if (activeStreamRunId && runId === activeStreamRunId) {
            add(item);
          }
        } else if (activeStreamRunId && runId === activeStreamRunId) {
          add(item);
        }
      }
    }
    return out;
  }, [activeStreamRunId, d, effectiveProjectId, pendingElicitationsByRun, project?.root]);

  // All runs for this requirement (merging persisted agentRuns + any live running run)
  const requirementRuns = useMemo(() => {
    if (!d) return [] as AgentRunRecord[];
    const persisted = d.state.agentRuns ?? [];
    const byId = new Map<string, AgentRunRecord>();
    for (const r of persisted) byId.set(r.id, r);
    if (taskRunId && activeRuns[taskRunId] && !byId.has(taskRunId)) {
      byId.set(taskRunId, activeRuns[taskRunId]!);
    }
    return [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
  }, [activeRuns, d, taskRunId]);

  const pendingAnnotations = useMemo(
    () => getPendingRefineAnnotations(d?.state.discussions),
    [d?.state.discussions],
  );

  // Build unified chronological timeline
  const timelineItems = useMemo(() => {
    const items: TimelineItem[] = [];
    if (d) {
      const pendingSet = new Set(pendingAnnotations.map((a) => a.id));
      for (const disc of d.state.discussions ?? []) {
        if (pendingSet.has(disc.id)) continue;
        items.push({
          kind: "discussion",
          at: disc.at,
          key: `disc-${disc.id}`,
          entry: disc,
        });
      }
      // 严格隔离：需求视图仅展示绑定当前需求的专属会话消息，彻底隔绝项目自由会话与无关需求。
      const threadMsgs = thread?.messages ?? [];
      const isBoundToCurrentReq = thread?.requirementId === d.state.id;
      for (const msg of threadMsgs) {
        if (!isBoundToCurrentReq && msg.focusedReqId !== d.state.id) continue;
        items.push({
          kind: "thread_msg",
          at: msg.at,
          key: `msg-${msg.id}`,
          msg,
        });
      }
      if (timelineFilter === "all") {
        requirementRuns.forEach((run, idx) => {
          items.push({
            kind: "run",
            at: run.startedAt,
            key: `run-${run.id}`,
            run,
            runIndex: idx,
          });
        });
      }
    } else {
      for (const msg of thread?.messages ?? []) {
        items.push({
          kind: "thread_msg",
          at: msg.at,
          key: `msg-${msg.id}`,
          msg,
        });
      }
    }
    items.sort((a, b) => a.at - b.at);
    return items;
  }, [d, pendingAnnotations, requirementRuns, thread?.messages, timelineFilter]);

  // If a requirement is selected but still loading
  if (selectedId && !d) {
    const showLoadError = Boolean(reqIsError && !isRequirementNotFoundError(reqError));
    return (
      <div className="center-stage-wrap">
        <WorkspaceLoadingState
          selectedId={selectedId}
          language={language}
          isError={showLoadError}
          errorMessage={showLoadError ? describeClientError(language, reqError) : undefined}
          onRetry={showLoadError ? () => refetchReq() : undefined}
        />
      </div>
    );
  }

  const handleCopyReply = async (id: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedId(id);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedId(null), 1800);
  };

  const handleJumpAnchor = async (anchor: string, targetReqId?: string) => {
    if (targetReqId && targetReqId !== d?.state.id) {
      await openRequirement(targetReqId);
    }
    setWorkspaceTab("spec");
    setDrawerOpen(true);
    triggerAnchorHighlight(anchor);
  };

  // Requirement-derived orchestration props
  const s = d?.state ?? null;
  const isArchived = Boolean(s?.archivedAt);
  const archiveProjectId = hub?.hubMode ? activeProjectId ?? hub.activeProjectId : "default";
  const openRestoreDialog = () => {
    if (!archiveProjectId || !s) return;
    setMoreMenuOpen(false);
    setModal({ kind: "requirement_restore", projectId: archiveProjectId, id: s.id });
  };
  const isGiteeProject = Boolean(
    project?.remoteProvider === "gitee" ||
      project?.project?.gitee ||
      s?.github?.provider === "gitee",
  );
  const prPlatformLabel = isGiteeProject ? "Gitee" : "GitHub";
  const harnesses = hub?.harnesses ?? [];
  const modelOptions = collectModelOptions(harnesses);
  const defaultAct = d ? defaultActionForRequirement(d) : "ask";
  const runScope = {
    projectId: activeProjectId ?? hub?.activeProjectId ?? null,
    projectRoot: project?.root ?? null,
    projects: hub?.projects ?? [],
  };
  const activeTaskRun = s ? (findLockingRequirementRun(Object.values(activeRuns), s.id, runScope) ?? null) : null;
  const activeAskRun = s ? (findActiveAskRun(Object.values(activeRuns), s.id, runScope) ?? null) : null;
  const runningThis = Boolean(activeTaskRun);
  const completionStatus = d?.completion?.status ?? (s?.stage === "done" ? "unknown" : "not_accepted");
  const pendingWrapup = completionStatus === "pending_wrapup";
  const currentSettlement = s && s.deliverySettlement?.acceptedAt === s.acceptance?.acceptedAt ? s.deliverySettlement : null;
  const mergedPr = Boolean(
    s?.github?.pr?.state === "merged" &&
      currentSettlement?.mode === "pr" &&
      currentSettlement.landedCommit &&
      (pendingWrapup || completionStatus === "complete"),
  );
  const canRetryLocalWrapup = Boolean(
    (pendingWrapup || completionStatus === "unknown") &&
      currentSettlement?.mode === "local_merge" &&
      currentSettlement.landedCommit,
  );
  const canReconcileDelivery = Boolean(
    s && !s.github?.pr && !reqData?.sandbox && !deliveryPreview?.sandboxActive && currentSettlement?.mode !== "local_merge",
  );
  const canSyncCompletion = Boolean(
    s?.stage === "done" &&
      completionStatus !== "complete" &&
      (canRetryLocalWrapup || s.github?.pr || canReconcileDelivery),
  );
  const canRunModel = Boolean(s && s.stage !== "done" && s.stage !== "cancelled" && modelOptions.length > 0);
  const canReview = Boolean(s && modelOptions.length > 0 && s.stage === "coding");
  const canResetSandbox = Boolean(
    s &&
      s.stage === "planning" &&
      s.designHash &&
      !s.lastFeedback &&
      reqData?.sandbox &&
      (s.revisedFromCoding || (reqData?.sandboxDrift?.aheadCount ?? 0) > 0),
  );
  const worktreeEnabled = project?.project?.worktree?.enabled !== false;
  const dirtyBaseline = Boolean(
    !worktreeEnabled && s && s.stage === "planning" && s.designHash && project?.git?.isGitRepo && project.git.dirty,
  );
  const confirmApproval: ConfirmApproval = (label, run) => {
    if (canResetSandbox || dirtyBaseline) setApprovalConfirm({ label, run });
    else return run(false);
  };

  const banner = d?.validity.banner;
  const headline = banner
    ? translateRef(language, banner.headlineKey, banner.headline, banner.headlineParams)
    : "";
  const pairedAction = banner?.secondaryActions.find(({ id }) =>
    id === "approve_only" || id === "authorize_fast_track" || id === "dispatch_implement" || id === "revise_plan" ||
    id === "reopen" || id === "run_all_verifications" || id === "dispatch_fix" ||
    (id === "accept" && banner.primaryAction?.id !== "dispatch_fix_review") ||
    (id === "request_changes" && (banner.primaryAction?.id === "accept" || banner.primaryAction?.id === "dispatch_fix_review")),
  );
  const otherActions = banner ? banner.secondaryActions.filter((action) => action !== pairedAction) : [];
  const inlineBannerActionIds = new Set<string>(
    [banner?.primaryAction?.id, pairedAction?.id].filter((id): id is NonNullable<typeof id> => Boolean(id)),
  );
  const showInlineReviewBtn = canReview && banner?.primaryAction?.id !== "dispatch_review";
  const filteredOtherActions = otherActions.filter(
    (action) => !(action.id === "dispatch_review" && showInlineReviewBtn),
  );
  const allStageActionIds = new Set<string>([
    ...inlineBannerActionIds,
    ...filteredOtherActions.map((action) => action.id),
  ]);
  const recentRun = s?.agentRuns?.at(-1);
  const runResult = recentRun && recentRun.status !== "running" && recentRun.action !== "ask"
    ? t(language, "ws.lastRun", { status: formatAgentStatusLabel(language, recentRun.status) })
    : undefined;

  let stageContext: { testId: string; text: string } | undefined;
  if (s?.stage === "done" && s.delivery) {
    stageContext = {
      testId: "delivery-summary-line",
      text: [
        t(language, "ws.delivered", { hash: s.delivery.shortHash }) +
          (s.delivery.branch ? t(language, "ws.deliveredBranch", { branch: s.delivery.branch }) : "") +
          t(language, s.delivery.files.length === 1 ? "ws.deliveredFilesOne" : "ws.deliveredFilesOther", { count: s.delivery.files.length }),
        formatDateTime(s.delivery.deliveredAt, language),
        ...(s.github?.pr ? [`PR #${s.github.pr.number} (${formatPrStateLabel(language, s.github.pr.state)})`] : []),
      ].join(" · "),
    };
  } else if (s?.stage === "done" && !deliveryPreview?.sandboxActive && deliveryPreview?.canCommit) {
    stageContext = {
      testId: "delivery-pending-hint",
      text: t(language, "ws.deliveryPending", { count: deliveryPreview.candidates.length }),
    };
  } else if (s?.stage === "done" && deliveryPreview?.sandboxActive && s.github?.pr?.state !== "open" && !mergedPr) {
    stageContext = {
      testId: "delivery-sandbox-hint",
      text: t(language, deliveryPreview.canCreatePr ? "ws.deliverySandboxPrPlatform" : "ws.deliverySandboxNoPrPlatform", {
        branch: deliveryPreview.branch ?? reqData?.sandbox?.branch ?? "",
        platform: prPlatformLabel,
      }),
    };
  }

  const canDeliver = Boolean(s?.stage === "done" && !pendingWrapup && !mergedPr && (deliveryPreview?.canCommit || deliveryPreview?.canCreatePr));
  const canMerge = Boolean(s?.stage === "done" && !pendingWrapup && !mergedPr && reqData?.sandbox && deliveryPreview?.canMergeLocal);
  const canSyncPr = Boolean(s?.stage === "done" && s.github?.pr);
  const canApplySandbox = Boolean(s?.stage === "done" && !pendingWrapup && !mergedPr && reqData?.sandbox);

  const openDeliverModal = (preferPr?: boolean, explicitMode?: "local" | "pr" | "local_merge") => {
    if (!s || guardRequirementRunLock(s.id)) return;
    const candidates = deliveryPreview?.candidates ?? [];
    const matched = candidates.filter((c) => c.inAcceptedSnapshot).map((c) => c.path);
    const defaultSelected = matched.length > 0 ? matched : candidates.map((c) => c.path);
    const usePr =
      preferPr ?? Boolean((reqData?.sandbox || !deliveryPreview?.canCommit) && deliveryPreview?.canCreatePr);
    const deliveryMode =
      explicitMode ?? (reqData?.sandbox ? (usePr ? "pr" : "local_merge") : usePr ? "pr" : "local");
    setModal({
      kind: "deliver",
      commitMessage: deliveryPreview?.suggestedMessage ?? `feat(${s.id.toLowerCase()}): ${s.title}`,
      selectedFiles: defaultSelected,
      note: "",
      createPr: deliveryMode === "pr",
      deliveryMode,
      branchName: deliveryPreview?.suggestedBranch ?? `feat/${s.id.toLowerCase()}`,
      baseBranch: deliveryPreview?.baseBranch ?? (isGiteeProject ? "master" : "main"),
      prTitle: deliveryPreview?.suggestedPrTitle ?? `${s.id}: ${s.title}`,
    });
  };

  const syncPrStatus = async () => {
    if (!s) return;
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    const res = await runBusy(() => api.syncRequirementPr(s.id, undefined, requestProjectId));
    if (res) {
      if (res.pr.state === "merged") {
        if (res.detail.completion?.status !== "complete" && res.mainSyncReason) {
          showToastKey("toast.prMergedReason", {
            num: res.pr.number,
            status: {
              key: res.detail.completion?.status === "pending_wrapup"
                ? "progress.pendingWrapup"
                : res.detail.completion?.status === "pending_delivery"
                  ? "progress.pendingDelivery"
                  : "progress.completionUnknown",
            },
            reason: resolveWarningParam(res.mainSyncReason, res.mainSyncReasonRef),
          });
        } else if (res.detail.completion?.status !== "complete") {
          showToast(completionLabel(res.detail.completion, language));
        } else if (res.mainUpdated) {
          showToastKey("toast.prMergedMain", { num: res.pr.number });
        } else {
          showToastKey("toast.prMergedClean", { num: res.pr.number });
        }
      } else {
        showToastKey("toast.prStatus", { num: res.pr.number, state: prStateRef(res.pr.state) });
      }
      notifyCascadeSyncResults(res.cascadeResults);
    }
  };

  const syncCompletion = async () => {
    if (!s) return;
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (s.github?.pr && !canRetryLocalWrapup) return syncPrStatus();
    if (guardRequirementRunLock(s.id)) return;
    await runBusy(async () => {
      if (canRetryLocalWrapup) {
        const result = await api.mergeSandboxLocal(s.id, { expectedRevision: s.revision }, requestProjectId);
        notifyCascadeSyncResults(result.cascadeResults);
        return result.detail;
      }
      if (canReconcileDelivery) {
        return (await api.reconcileRequirementDelivery(s.id, { expectedRevision: s.revision }, requestProjectId)).detail;
      }
    });
  };

  const applySandboxChanges = async () => {
    if (!s) return;
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    const res = await runBusy(() => api.applySandbox(s.id, requestProjectId));
    if (res) {
      showToastKey(
        res.restartRecommended
          ? "toast.appliedRestart"
          : res.webBundleRebuilt
            ? "toast.appliedBundle"
            : res.webReloaded
              ? "toast.appliedReload"
              : "toast.applied",
        { count: res.appliedFiles.length },
      );
      notifyCascadeSyncResults(res.cascadeResults);
    }
  };

  const focusComposerInput = () => {
    if (typeof window === "undefined") return;
    requestAnimationFrame(() => {
      const el = document.getElementById("discuss-input") as HTMLTextAreaElement | null;
      el?.focus();
    });
  };

  const runBannerAction = (action: BannerAction) => {
    if (!d) return;
    const label = translateRef(language, action.labelKey, action.label, action.labelParams);
    const run = (resetSandbox: boolean) => handleBannerAction(d, action.id, { resetSandbox });
    if (action.id === "request_changes") {
      setMoreMenuOpen(false);
      setComposerIntent({ kind: "request_changes", reqId: d.state.id, dispatchAgent: true });
      focusComposerInput();
      return;
    }
    if (action.id === "revise_plan") {
      setMoreMenuOpen(false);
      setComposerIntent({ kind: "revise_plan", reqId: d.state.id, dispatchAgent: true });
      focusComposerInput();
      return;
    }
    if (action.id === "focus_manual_checks") {
      if (workspaceTab !== "changes") setWorkspaceTab("changes");
      setDrawerOpen(true);
      if (typeof window !== "undefined") {
        window.setTimeout(() => {
          const target = document.querySelector('[data-testid="acceptance-manual-checks-card"]');
          if (!target) return;
          target.scrollIntoView({ behavior: "smooth", block: "center" });
          target.classList.add("manual-checks-flash");
          window.setTimeout(() => target.classList.remove("manual-checks-flash"), 1800);
        }, 80);
      }
      return;
    }
    if (action.id === "approve_only" || action.id === "approve_and_implement") {
      return confirmApproval(label, run);
    }
    return run(false);
  };

  const hasPendingApprovals = pendingApprovals.length > 0;
  const hasPendingDecisions = Boolean(
    d && !isArchived && s?.stage === "planning" && (s.pendingDecisions?.length ?? 0) > 0,
  );
  const scrollToPendingCard = () => {
    pendingCardRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  };
  const scrollToLiveRun = () => {
    if (!activeTaskRun) return;
    setTimelineFilter("all");
    focusRunTrack(activeTaskRun.id);
  };

  const isImplOrAccept = s?.stage === "coding";
  const isReadonlyStage = s?.stage === "done" || s?.stage === "cancelled";

  return (
    <div className="center-stage-wrap" data-testid="workspace-detail">
      {d && reqData ? (
        <CenterStageHeader
          d={d}
          reqData={reqData}
          project={project}
          deliveryPreview={deliveryPreview}
          language={language}
          runningThis={runningThis}
          activeAskRun={Boolean(activeAskRun)}
          pendingAnnotationsCount={pendingAnnotations.length}
          runs={requirementRuns}
          timelineFilter={timelineFilter}
          onTimelineFilterChange={setTimelineFilter}
          filteredOtherActions={filteredOtherActions}
          allStageActionIds={allStageActionIds}
          canApplySandbox={canApplySandbox}
          isGiteeProject={isGiteeProject}
          isArchived={isArchived}
          completionStatus={completionStatus}
          onRunBannerAction={runBannerAction}
          onApplySandboxChanges={applySandboxChanges}
          onOpenRestoreDialog={openRestoreDialog}
        />
      ) : (
        <header className="center-stage-header" data-testid="center-thread-header">
          <div className="center-stage-title-left">
            <Badge size="sm" variant="secondary">
              <Icon icon={MessageSquare} size={14} />
              <span>{t(language, "center.threadBadge")}</span>
            </Badge>
            {renamingThread && thread ? (
              <form
                className="flex items-center gap-1 min-w-0 flex-1 max-w-sm"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const ok = await renameProjectThread(thread.id, renameValue, thread.revision);
                  if (ok) setRenamingThread(false);
                }}
              >
                <Input
                  size="sm"
                  value={renameValue}
                  placeholder={t(language, "drawer.renamePrompt")}
                  data-testid="thread-rename-input"
                  autoFocus
                  onChange={(e) => setRenameValue(e.target.value)}
                />
                <Button size="icon-sm" type="submit" variant="default" data-testid="thread-rename-save-btn">
                  <Icon icon={Check} size={14} />
                </Button>
                <Button size="icon-sm" type="button" variant="ghost" onClick={() => setRenamingThread(false)}>
                  <Icon icon={X} size={14} />
                </Button>
              </form>
            ) : (
              <h1 className="center-stage-title">
                {thread?.title || t(language, "drawer.newThread")}
              </h1>
            )}
            <span className="text-xs text-muted-foreground shrink-0">{t(language, "center.threadSubtitle")}</span>
          </div>

          <div className="center-stage-header-right">
            {thread && !renamingThread && !confirmingDeleteThread && (
              <>
                <Button
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  title={t(language, "drawer.renameThread")}
                  data-testid="thread-rename-btn"
                  onClick={() => {
                    setRenameValue(thread.title || "");
                    setRenamingThread(true);
                  }}
                >
                  <Icon icon={Pencil} size={14} />
                </Button>
                <Button
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  title={t(language, "drawer.deleteThread")}
                  data-testid="thread-delete-btn"
                  disabled={busy || Boolean(threadRunId)}
                  onClick={() => setConfirmingDeleteThread(true)}
                >
                  <Icon icon={Trash2} size={14} />
                </Button>
              </>
            )}
            {confirmingDeleteThread && thread && (
              <div className="flex items-center gap-1.5">
                <AsyncButton
                  size="sm"
                  type="button"
                  variant="destructive"
                  data-testid="thread-delete-confirm-btn"
                  disabled={busy || Boolean(threadRunId)}
                  onAction={async () => {
                    const ok = await deleteProjectThreadAction(thread.id);
                    if (ok) setConfirmingDeleteThread(false);
                  }}
                >
                  {t(language, "drawer.confirmDeleteBtn")}
                </AsyncButton>
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  data-testid="thread-delete-cancel-btn"
                  onClick={() => setConfirmingDeleteThread(false)}
                >
                  {t(language, "common.cancel")}
                </Button>
              </div>
            )}
            <Button
              size="sm"
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              data-testid="new-thread-btn"
              onClick={() => startNewProjectThread()}
            >
              <Icon icon={MessageSquarePlus} size={14} />
              <span>{t(language, "drawer.newThread")}</span>
            </Button>
          </div>
        </header>
      )}

      <ScrollArea
        className="center-timeline-scroll-area"
        overscrollContain
        scrollbarGutter
        fill
        viewportProps={{
          ref: feedViewportRef,
          className: "center-timeline-scroll",
          "data-testid": "discuss-thread",
        }}
      >
        <div className="center-timeline-inner">
          {timelineItems.length === 0 && !activeStreamRunId && !activeError && !hasPendingApprovals && !hasPendingDecisions ? (
            <ChatEmptyState
              icon={<Icon icon={MessageSquare} size={16} />}
              title={d ? d.state.title : t(language, "drawer.tab.discuss")}
              description={t(language, d ? "drawer.discussEmpty" : "drawer.projectDiscussEmpty")}
            />
          ) : (
            timelineItems.map((entry) => {
              if (entry.kind === "run" && d) {
                return (
                  <RunTrackItem
                    key={entry.key}
                    reqId={d.state.id}
                    run={entry.run}
                    index={entry.runIndex}
                    language={language}
                    isFocused={focusedRunTrack?.runId === entry.run.id}
                    focusNonce={focusedRunTrack?.nonce ?? 0}
                  />
                );
              }

              if (entry.kind === "discussion") {
                const old = entry.entry;
                if (old.actor === "human") {
                  return (
                    <ChatMessage
                      key={entry.key}
                      side="outgoing"
                      bubbleProps={{ variant: "muted" }}
                      footer={
                        <span className="flex items-center gap-1.5">
                          <span>{t(language, "drawer.me")}</span>
                          <span>·</span>
                          <span>{formatDateTime(old.at, language)}</span>
                        </span>
                      }
                    >
                      <div className="flex flex-col gap-1.5">
                        {(old.kind === "steer" || old.anchor) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {old.kind === "steer" && (
                              <Badge variant="info" size="sm" data-testid="req-discussion-steer-badge">
                                {t(language, "drawer.steerBadge")}
                              </Badge>
                            )}
                            {old.anchor && (
                              <button
                                type="button"
                                className="discuss-anchor-pill"
                                data-testid="anchor-jump-btn"
                                onClick={() => void handleJumpAnchor(old.anchor!, d?.state.id)}
                              >
                                <span>{old.anchor}</span>
                              </button>
                            )}
                          </div>
                        )}
                        <div className="discuss-human-text">
                          <ConsoleMarkdown text={old.message} language={language} />
                        </div>
                      </div>
                    </ChatMessage>
                  );
                }

                return (
                  <ChatMessage
                    key={entry.key}
                    side="incoming"
                    data-testid="discuss-agent-msg"
                    avatar={
                      <span className="inline-flex size-6 items-center justify-center rounded-full border border-border/70 bg-muted/70 text-foreground/80" aria-hidden="true">
                        <Icon icon={Sparkles} size={14} />
                      </span>
                    }
                    author={
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">
                          {old.harness ?? "Agent"}
                          {old.model ? ` · ${old.model}` : ""}
                        </span>
                        <span className="shrink-0 text-xs font-normal text-muted-foreground">
                          {formatDateTime(old.at, language)}
                        </span>
                      </div>
                    }
                    bubbleProps={{ variant: "plain", className: "w-full" }}
                  >
                    <div className="discuss-ai-body">
                      <ConsoleMarkdown text={old.message} language={language} />
                    </div>
                  </ChatMessage>
                );
              }

              if (entry.kind !== "thread_msg") return null;
              const item = entry.msg;
              if (item.actor === "human") {
                return (
                  <ChatMessage
                    key={entry.key}
                    side="outgoing"
                    bubbleProps={{ variant: "muted" }}
                    footer={
                      <span className="flex items-center gap-1.5">
                        <span>{t(language, "drawer.me")}</span>
                        <span>·</span>
                        <span>{formatDateTime(item.at, language)}</span>
                      </span>
                    }
                  >
                    <div className="flex flex-col gap-1.5">
                      {(item.source === "steer" ||
                        item.focusedReqId ||
                        (item.referencedReqIds && item.referencedReqIds.length > 0) ||
                        item.anchor) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.source === "steer" && (
                            <Badge variant="info" size="sm" data-testid="thread-message-steer-badge">
                              {t(language, "drawer.steerBadge")}
                            </Badge>
                          )}
                          {item.focusedReqId && !d && (
                            <button
                              type="button"
                              className="cursor-pointer"
                              onClick={() => void openRequirement(item.focusedReqId!)}
                            >
                              <Badge variant="secondary" size="sm">
                                {item.focusedReqId}
                              </Badge>
                            </button>
                          )}
                          {(item.referencedReqIds ?? []).map((refId) => (
                            <button
                              key={refId}
                              type="button"
                              className="cursor-pointer"
                              data-testid={`msg-req-ref-${refId}`}
                              onClick={() => void openRequirement(refId)}
                            >
                              <Badge variant="outline" size="sm">
                                @{refId}
                              </Badge>
                            </button>
                          ))}
                          {item.anchor && (
                            <button
                              type="button"
                              className="discuss-anchor-pill"
                              data-testid="anchor-jump-btn"
                              title={t(language, "drawer.jumpToAnchor", { anchor: item.anchor })}
                              onClick={() => void handleJumpAnchor(item.anchor!, item.focusedReqId)}
                            >
                              <span>{item.anchor}</span>
                            </button>
                          )}
                        </div>
                      )}
                      {item.message.trim() && (
                        <div className="discuss-human-text">
                          <ConsoleMarkdown text={item.message} language={language} />
                        </div>
                      )}
                      {thread && item.attachments && item.attachments.length > 0 && (
                        <AttachmentGallery
                          attachments={item.attachments}
                          urlFor={(attId) => threadAttachmentUrl(thread.id, item.id, attId)}
                          compact
                        />
                      )}
                    </div>
                  </ChatMessage>
                );
              }

              const isCopied = copiedId === item.id;
              const copyLabel = t(language, isCopied ? "drawer.copied" : "drawer.copyReply");
              const toAnnotationLabel = t(language, "drawer.toAnnotation");
              const adoptLabel = t(language, isImplOrAccept ? "drawer.adoptFix" : "drawer.adopt");
              const adoptDisabled = Boolean(activeTaskRun);
              return (
                <ChatMessage
                  key={entry.key}
                  side="incoming"
                  data-testid="discuss-agent-msg"
                  avatar={
                    <span className="inline-flex size-6 items-center justify-center rounded-full border border-border/70 bg-muted/70 text-foreground/80" aria-hidden="true">
                      <Icon icon={Sparkles} size={14} />
                    </span>
                  }
                  author={
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">
                        {item.harness ?? "Agent"}
                        {item.model ? ` · ${item.model}` : ""}
                      </span>
                      <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                        {formatDateTime(item.at, language)}
                      </span>
                    </div>
                  }
                  bubbleProps={{ variant: "plain", className: "w-full" }}
                  footer={
                    <div className="flex w-full flex-wrap items-center gap-1 pt-0.5">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                              className="text-muted-foreground hover:text-foreground"
                              data-testid="copy-discussion-btn"
                              aria-label={copyLabel}
                              onClick={() => void handleCopyReply(item.id, item.message)}
                            />
                          }
                        >
                          <Icon icon={isCopied ? Check : Copy} size={14} />
                        </TooltipTrigger>
                        <TooltipPopup>{copyLabel}</TooltipPopup>
                      </Tooltip>
                      {d && !isReadonlyStage && !isArchived && (
                        <>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  size="icon-xs"
                                  type="button"
                                  variant="ghost"
                                  className="text-muted-foreground hover:text-foreground"
                                  data-testid="discussion-to-annotation-btn"
                                  aria-label={toAnnotationLabel}
                                  onClick={() =>
                                    setModal({
                                      kind: "annotate_anchor",
                                      anchor: item.anchor || "design.md",
                                      message: item.message.slice(0, 600),
                                      mode: "refine",
                                    })
                                  }
                                />
                              }
                            >
                              <Icon icon={MessageSquarePlus} size={14} />
                            </TooltipTrigger>
                            <TooltipPopup>{toAnnotationLabel}</TooltipPopup>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger
                              render={<span className="inline-flex" tabIndex={adoptDisabled ? 0 : undefined} />}
                            >
                              <AsyncButton
                                size="icon-xs"
                                type="button"
                                variant="ghost"
                                className="text-muted-foreground hover:text-foreground"
                                data-testid="adopt-discussion-btn"
                                aria-label={adoptLabel}
                                disabled={adoptDisabled}
                                onAction={() => adoptDiscussion(d.state.id, item.id, item.message)}
                              >
                                <Icon icon={Wand2} size={14} />
                              </AsyncButton>
                            </TooltipTrigger>
                            <TooltipPopup>{adoptLabel}</TooltipPopup>
                          </Tooltip>
                        </>
                      )}
                      {(item.durationMs !== undefined ||
                        (item.toolCallsCount !== undefined && item.toolCallsCount > 0)) && (
                        <div className="flex flex-wrap items-center gap-2 pl-1 text-xs text-muted-foreground tabular-nums">
                          {item.durationMs !== undefined && (
                            <span>
                              {t(language, "drawer.replyMeta", {
                                duration: formatDurationHuman(item.durationMs),
                              })}
                            </span>
                          )}
                          {item.toolCallsCount !== undefined && item.toolCallsCount > 0 && (
                            <span>
                              {t(language, "drawer.replyMetaTools", { count: item.toolCallsCount })}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  }
                >
                  {item.anchor && (
                    <button
                      type="button"
                      className="discuss-anchor-pill"
                      data-testid="anchor-jump-btn"
                      onClick={() => void handleJumpAnchor(item.anchor!, item.focusedReqId)}
                    >
                      <span>{item.anchor}</span>
                    </button>
                  )}
                  {thread && item.runId && item.toolCallsCount !== undefined && item.toolCallsCount > 0 && (
                    <ThreadMessageSteps
                      threadId={thread.id}
                      runId={item.runId}
                      projectId={effectiveProjectId}
                      toolCallsCount={item.toolCallsCount}
                      durationMs={item.durationMs}
                      replyText={item.message}
                      language={language}
                    />
                  )}
                  {item.message.trim() && (
                    <div className="discuss-ai-body">
                      <ConsoleMarkdown
                        text={item.message}
                        language={language}
                        onOpenRequirement={(reqId) => void openRequirement(reqId)}
                        onJumpAnchor={(anchor, targetReqId) =>
                          void handleJumpAnchor(anchor, targetReqId ?? item.focusedReqId ?? d?.state.id)
                        }
                      />
                    </div>
                  )}
                  {thread && item.actions && item.actions.length > 0 && (
                    <ThreadActionList
                      threadId={thread.id}
                      messageId={item.id}
                      actions={item.actions}
                      requirements={allRequirements}
                      language={language}
                      busy={busy}
                    />
                  )}
                </ChatMessage>
              );
            })
          )}

          {activeStreamRunId && <LiveDiscussStreamSlot runId={activeStreamRunId} language={language} />}

          {hasPendingDecisions && d && (
            <div ref={pendingCardRef} className="center-timeline-interactive-slot" data-testid="timeline-interactive-card">
              <section className="timeline-decision-card" data-testid="timeline-decision-card">
                <InlineDecisionCard
                  d={d}
                  runLocked={runningThis}
                  confirmApproval={confirmApproval}
                />
              </section>
            </div>
          )}

          {!activeStreamRunId && activeError && (
            <Alert variant="error" className="text-xs" data-testid="discuss-ask-error-card">
              <Icon icon={AlertTriangle} size={14} />
              <AlertDescription className="flex w-full flex-col gap-1.5 text-foreground">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-destructive-foreground">
                    {t(
                      language,
                      activeError.status === "cancelled"
                        ? "drawer.askCancelledTitle"
                        : "drawer.askFailedTitle",
                    )}
                  </span>
                  <Button
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                    aria-label={t(language, "drawer.dismissError")}
                    onClick={() => {
                      if (activeError.threadId) {
                        setLastThreadError(activeError.threadId, null, {
                          projectId: activeError.projectId,
                          root: activeError.root,
                        });
                      } else if (d) {
                        setLastAskError(d.state.id, null, {
                          projectId: activeError.projectId,
                          root: activeError.root,
                        });
                      }
                    }}
                  >
                    <Icon icon={X} size={14} />
                  </Button>
                </div>
                {activeError.errorSummary && (
                  <div className="text-muted-foreground break-words">{activeError.errorSummary}</div>
                )}
                {activeError.message && (
                  <div>
                    <AsyncButton
                      size="xs"
                      type="button"
                      variant="outline"
                      data-testid="retry-ask-btn"
                      disabled={busy || Boolean(activeStreamRunId)}
                      onAction={() =>
                        sendProjectThreadMessage({
                          message: activeError.message,
                          focusedReqId: d?.state.id || null,
                          anchor: activeError.anchor,
                          threadId: activeError.threadId ?? activeThreadId,
                        })
                      }
                    >
                      {t(language, "drawer.retryAsk")}
                    </AsyncButton>
                  </div>
                )}
              </AlertDescription>
            </Alert>
          )}
        </div>
      </ScrollArea>

      <CenterComposer
        d={d}
        reqData={reqData}
        deliveryPreview={deliveryPreview}
        activeProjectId={effectiveProjectId}
        activeThreadId={activeThreadId}
        scopedThreads={scopedThreads}
        allRequirements={allRequirements}
        onStartNewRequirementThread={d ? () => startNewRequirementThread(d.state.id) : undefined}
        onSelectRequirementThread={
          d
            ? (tid) => useUiStore.getState().setActiveThreadIdForRequirement(effectiveProjectId, d.state.id, tid)
            : undefined
        }
        language={language}
        activeTaskRun={activeTaskRun}
        activeAskRunId={askRunId}
        activeThreadRunId={threadRunId}
        pendingApprovals={pendingApprovals}
        pendingElicitations={pendingElicitations}
        defaultAct={defaultAct}
        headline={headline}
        pairedAction={pairedAction}
        showInlineReviewBtn={showInlineReviewBtn}
        canRunModel={canRunModel}
        canReview={canReview}
        canSyncCompletion={canSyncCompletion}
        canDeliver={canDeliver}
        canMerge={canMerge}
        canSyncPr={canSyncPr}
        canApplySandbox={canApplySandbox}
        pendingWrapup={pendingWrapup}
        canRetryLocalWrapup={canRetryLocalWrapup}
        prPlatformLabel={prPlatformLabel}
        isArchived={isArchived}
        stageContext={stageContext}
        runResult={runResult}
        approvalConfirm={approvalConfirm}
        canResetSandbox={canResetSandbox}
        dirtyBaseline={dirtyBaseline}
        onClearApprovalConfirm={() => setApprovalConfirm(null)}
        onRunBannerAction={runBannerAction}
        onSyncCompletion={syncCompletion}
        onOpenDeliverModal={openDeliverModal}
        onSyncPrStatus={syncPrStatus}
        onApplySandboxChanges={applySandboxChanges}
        onOpenRestoreDialog={openRestoreDialog}
        onScrollToPendingCard={scrollToPendingCard}
        onScrollToLiveRun={scrollToLiveRun}
        onChangeTier={
          d && !isArchived && !isReadonlyStage
            ? (nextTier) => setRequirementTierAction(d, nextTier)
            : undefined
        }
      />
    </div>
  );
}
