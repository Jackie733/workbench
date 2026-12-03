import { useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Bug,
  Ellipsis,
  FileDiff,
  FileText,
  GitBranch,
  History,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Zap,
} from "lucide-react";
import type { BannerAction } from "../../core/types.ts";
import { api } from "../api.ts";
import {
  describeClientError,
  formatAgentStatusLabel,
  formatPrStateLabel,
  prStateRef,
  resolveWarningParam,
  t,
  translateRef,
} from "../i18n.ts";
import {
  guardRequirementRunLock,
  handleBannerAction,
  isRequirementNotFoundError,
  notifyCascadeSyncResults,
  openHandoff,
  openRequirement,
  runBusy,
  setRequirementTierAction,
  triggerActiveRun,
  useDeliveryQuery,
  useHubStateQuery,
  useProjectQuery,
  useRequirementQuery,
} from "../queries.ts";
import {
  collectModelOptions,
  completionLabel,
  defaultActionForRequirement,
  findActiveAskRun,
  findLockingRequirementRun,
  formatDateTime,
  getPendingRefineAnnotations,
  STAGE_META,
} from "../state.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { WorkspaceLoadingState } from "./WorkspaceLoadingState.tsx";
import { WorkspaceSandbox } from "./WorkspaceSandbox.tsx";
import { Icon, STAGE_ICONS } from "./Icon.tsx";
import { RunnerSelect } from "./Primitives.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { Tabs, TabsList, TabsTab } from "./ui/tabs.tsx";
import { ExecutionAuditTab, TimelineRunsTab } from "./ExecutionAuditTab.tsx";
import { AcceptanceSummaryPanel } from "./workspace/AcceptanceSummaryPanel.tsx";
import { ChangesVerifyTab } from "./workspace/ChangesVerifyTab.tsx";
import { DiffViewerPanel } from "./workspace/DiffViewerPanel.tsx";
import { SpecDesignTab } from "./workspace/SpecDesignTab.tsx";
import { ApprovalConfirmation, BannerText, LiveAgentRows, StageStepper, WorkspaceTitle, mapTone, type ConfirmApproval } from "./workspace/shared.tsx";
export { DiffViewerPanel } from "./workspace/DiffViewerPanel.tsx";

export { ExecutionAuditTab, TimelineRunsTab };

export function WorkspaceView() {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const workspaceTab = useUiStore((s) => s.workspaceTab);
  const busy = useUiStore((s) => s.busy);
  const drawerOpen = useUiStore((s) => s.drawerOpen);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const drawerTab = useUiStore((s) => s.drawerTab);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);
  const moreMenuOpen = useUiStore((s) => s.moreMenuOpen);
  const moreMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuAnchorRef = useRef<HTMLSpanElement | null>(null);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const setMoreMenuOpen = useUiStore((s) => s.setMoreMenuOpen);
  const setModal = useUiStore((s) => s.setModal);
  const showToast = useUiStore((s) => s.showToast);
  const showToastKey = useUiStore((s) => s.showToastKey);

  const startEditSpec = useDraftStore((s) => s.startEditSpec);
  const startEditDesign = useDraftStore((s) => s.startEditDesign);
  const activeRuns = useStreamStore((s) => s.activeRuns);

  const { data: hub } = useHubStateQuery();
  const { data: project } = useProjectQuery(activeProjectId);
  const {
    data: reqData,
    isError: reqIsError,
    error: reqError,
    refetch: refetchReq,
  } = useRequirementQuery(activeProjectId, selectedId);
  const isDoneStage = reqData?.detail?.state.stage === "done";
  const { data: deliveryPreview } = useDeliveryQuery(activeProjectId, selectedId, Boolean(isDoneStage));
  const [approval, setApproval] = useState<{
    label: string;
    run: (resetSandbox: boolean) => Promise<void>;
  } | null>(null);

  useEffect(() => {
    setApproval(null);
  }, [activeProjectId, selectedId, reqData?.detail?.state.stage]);

  const d = reqData?.detail ?? null;
  if (!d) {
    const showLoadError = Boolean(reqIsError && !isRequirementNotFoundError(reqError));
    return (
      <WorkspaceLoadingState
        selectedId={selectedId}
        language={language}
        isError={showLoadError}
        errorMessage={showLoadError ? describeClientError(language, reqError) : undefined}
        onRetry={showLoadError ? () => refetchReq() : undefined}
      />
    );
  }

  const { state: s, validity } = d;
  const isArchived = Boolean(s.archivedAt);
  const archiveProjectId = hub?.hubMode ? activeProjectId ?? hub.activeProjectId : "default";
  const openRestoreDialog = () => {
    if (!archiveProjectId) return;
    setMoreMenuOpen(false);
    setModal({ kind: "requirement_restore", projectId: archiveProjectId, id: s.id });
  };
  const stageMeta = STAGE_META[s.stage];
  const { banner } = validity;
  const tier = s.tier ?? "standard";
  const hasFailedVerify = validity.coverage.items.some((item) => item.state === "failed");
  const derivedPill =
    s.stage === "planning" && s.designHash
      ? { label: t(language, "ws.derived.awaitingApproval"), tone: "warning" as const }
      : s.stage === "coding" && hasFailedVerify
        ? { label: t(language, "ws.derived.verifyFailed"), tone: "error" as const }
        : s.stage === "coding" && validity.manualCheckPending
          ? { label: t(language, "ws.derived.manualCheckPending"), tone: "warning" as const }
          : s.stage === "coding" && validity.acceptanceGate.ok
            ? { label: t(language, "ws.derived.readyAccept"), tone: "success" as const }
            : null;
  const showAcceptancePanel =
    s.stage === "coding" &&
    (validity.acceptanceGate.ok ||
      Boolean(validity.baselineOnlyWarning && validity.coverage.requiredPassed > 0) ||
      Boolean(validity.manualCheckPending));

  const isGiteeProject =
    project?.remoteProvider === "gitee" ||
    Boolean(project?.project?.gitee) ||
    s.github?.provider === "gitee";
  const prPlatformLabel = isGiteeProject ? "Gitee" : "GitHub";

  const openDeliverModal = (preferPr?: boolean, explicitMode?: "local" | "pr" | "local_merge") => {
    if (guardRequirementRunLock(s.id)) return;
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
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    const res = await runBusy(() => api.syncRequirementPr(s.id, undefined, requestProjectId));
    if (res) {
      if (res.pr.state === "merged") {
        if (res.detail.completion?.status !== "complete" && res.mainSyncReason) {
          showToastKey("toast.prMergedReason", {
            num: res.pr.number,
            status: { key: res.detail.completion?.status === "pending_wrapup"
              ? "progress.pendingWrapup"
              : res.detail.completion?.status === "pending_delivery" ? "progress.pendingDelivery" : "progress.completionUnknown" },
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

  const harnesses = hub?.harnesses ?? [];
  const modelOptions = collectModelOptions(harnesses);
  const defaultAct = defaultActionForRequirement(d);
  const runScope = {
    projectId: activeProjectId ?? hub?.activeProjectId ?? null,
    projectRoot: project?.root ?? null,
    projects: hub?.projects ?? [],
  };
  const activeRun = findLockingRequirementRun(Object.values(activeRuns), s.id, runScope) ?? null;
  const activeAskRun = findActiveAskRun(Object.values(activeRuns), s.id, runScope) ?? null;
  const pendingAnnotationsCount = getPendingRefineAnnotations(s.discussions).length;
  const runningThis = Boolean(activeRun);
  const completionStatus = d.completion?.status ?? (s.stage === "done" ? "unknown" : "not_accepted");
  const pendingWrapup = completionStatus === "pending_wrapup";
  const currentSettlement = s.deliverySettlement?.acceptedAt === s.acceptance?.acceptedAt ? s.deliverySettlement : null;
  const mergedPr = s.github?.pr?.state === "merged" &&
    Boolean(currentSettlement?.mode === "pr" && currentSettlement.landedCommit) &&
    (pendingWrapup || completionStatus === "complete");
  const canRetryLocalWrapup = (pendingWrapup || completionStatus === "unknown") &&
    currentSettlement?.mode === "local_merge" && Boolean(currentSettlement.landedCommit);
  const canReconcileDelivery = !s.github?.pr && !reqData?.sandbox && !deliveryPreview?.sandboxActive &&
    currentSettlement?.mode !== "local_merge";
  const canSyncCompletion = s.stage === "done" && completionStatus !== "complete" &&
    Boolean(canRetryLocalWrapup || s.github?.pr || canReconcileDelivery);
  const syncCompletion = async () => {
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
  const canRunModel = s.stage !== "done" && s.stage !== "cancelled" && modelOptions.length > 0;
  const canReview = modelOptions.length > 0 && s.stage === "coding";

  const canResetSandbox = s.stage === "planning" && Boolean(s.designHash) && !s.lastFeedback &&
    Boolean(reqData?.sandbox) && Boolean(s.revisedFromCoding || (reqData?.sandboxDrift?.aheadCount ?? 0) > 0);
  const dirtyBaseline = s.stage === "planning" && Boolean(s.designHash) && Boolean(project?.git?.isGitRepo && project.git.dirty);
  const confirmApproval: ConfirmApproval = (label, run) => {
    if (canResetSandbox || dirtyBaseline) setApproval({ label, run });
    else return run(false);
  };

  const headline = translateRef(language, banner.headlineKey, banner.headline, banner.headlineParams);
  const pairedAction = banner.secondaryActions.find(({ id }) =>
    id === "approve_only" || id === "authorize_fast_track" || id === "dispatch_implement" || id === "revise_plan" ||
    id === "reopen" || id === "run_all_verifications" || id === "dispatch_fix" ||
    (id === "accept" && banner.primaryAction?.id !== "dispatch_fix_review") ||
    (id === "request_changes" && (banner.primaryAction?.id === "accept" || banner.primaryAction?.id === "dispatch_fix_review")),
  );
  const otherActions = banner.secondaryActions.filter((action) => action !== pairedAction);
  // 同一动作只在顶部区域出现一次：已在横幅内联展示的动作不再进入「更多」菜单，
  // 编码态第二行已展示「跨模型审查」时也不再在溢出列表中重复「重新审查」。
  const inlineBannerActionIds = new Set<string>(
    [banner.primaryAction?.id, pairedAction?.id].filter((id): id is NonNullable<typeof id> => Boolean(id)),
  );
  const showInlineReviewBtn = canReview && banner.primaryAction?.id !== "dispatch_review";
  const filteredOtherActions = otherActions.filter(
    (action) => !(action.id === "dispatch_review" && showInlineReviewBtn),
  );
  const allStageActionIds = new Set<string>([
    ...inlineBannerActionIds,
    ...filteredOtherActions.map((action) => action.id),
  ]);
  const recentRun = s.agentRuns?.at(-1);
  const runResult = recentRun && recentRun.status !== "running" && recentRun.action !== "ask"
    ? t(language, "ws.lastRun", { status: formatAgentStatusLabel(language, recentRun.status) })
    : undefined;

  const runBannerAction = (action: BannerAction) => {
    const label = translateRef(language, action.labelKey, action.label, action.labelParams);
    const run = (resetSandbox: boolean) => handleBannerAction(d, action.id, { resetSandbox });
    if (action.id === "focus_manual_checks") {
      // REQ-028 F-3: both spec and changes already render the checklist, so stay put
      // there; only switch back to spec from unrelated tabs.
      if (workspaceTab !== "spec" && workspaceTab !== "changes") setWorkspaceTab("spec");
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

  const renderBannerAction = (action: BannerAction, variant: "default" | "outline") => {
    const label = translateRef(language, action.labelKey, action.label, action.labelParams);
    return (
      <AsyncButton
        key={`${s.id}:${action.id}`}
        size="sm"
        variant={variant}
        type="button"
        data-testid={`action-${action.id}`}
        disabled={busy || runningThis || Boolean(action.disabledReason)}
        title={action.disabledReason ?? label}
        onAction={() => runBannerAction(action)}
      >
        <span className="truncate">{label}</span>
      </AsyncButton>
    );
  };

  let stageContext: { testId: string; text: string } | undefined;
  if (s.stage === "done" && s.delivery) {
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
  } else if (s.stage === "done" && !deliveryPreview?.sandboxActive && deliveryPreview?.canCommit) {
    stageContext = {
      testId: "delivery-pending-hint",
      text: t(language, "ws.deliveryPending", { count: deliveryPreview.candidates.length }),
    };
  } else if (s.stage === "done" && deliveryPreview?.sandboxActive && s.github?.pr?.state !== "open" && !mergedPr) {
    stageContext = {
      testId: "delivery-sandbox-hint",
      text: t(language, deliveryPreview.canCreatePr ? "ws.deliverySandboxPrPlatform" : "ws.deliverySandboxNoPrPlatform", {
        branch: deliveryPreview.branch ?? reqData?.sandbox?.branch ?? "",
        platform: prPlatformLabel,
      }),
    };
  }

  const canDeliver = s.stage === "done" && !pendingWrapup && !mergedPr && Boolean(deliveryPreview?.canCommit || deliveryPreview?.canCreatePr);
  const canMerge = s.stage === "done" && !pendingWrapup && !mergedPr && Boolean(reqData?.sandbox && deliveryPreview?.canMergeLocal);
  const canSyncPr = s.stage === "done" && Boolean(s.github?.pr);
  const canApplySandbox = s.stage === "done" && !pendingWrapup && !mergedPr && Boolean(reqData?.sandbox);
  const deliveryOptions = canMerge || canSyncPr || canApplySandbox;
  const pairedActionIsPrimary = Boolean(
    !banner.primaryAction && pairedAction?.id === "reopen" &&
    (s.stage === "cancelled" || (s.stage === "done" && !canDeliver && !canSyncCompletion)),
  );
  const stageMenuLabel = t(
    language,
    deliveryOptions && filteredOtherActions.length === 0 ? "ws.deliveryOptions" : "ws.actionDetails",
  );
  const applySandboxChanges = async () => {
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

  return (
    <div className="workspace-detail" data-testid="workspace-detail">
      <div className="workspace-pinned" data-testid="workspace-pinned">
        <div className="flex items-center justify-between gap-2 mb-1.5 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="req-id font-medium">
              {s.id}
            </span>
            {s.kind === "bug" && (
              <Badge size="sm" className="ws-bug-badge" variant="error" data-testid="bug-kind-badge" title={t(language, "kind.bugBadge")}>
                <Icon icon={Bug} size={14} /> <span className="ws-compact-label">{t(language, "kind.bugBadge")}</span>
              </Badge>
            )}
            <Badge size="sm" className="ws-stage-badge" variant={mapTone(stageMeta.tone)} data-testid="ws-stage-badge">
              <Icon icon={STAGE_ICONS[s.stage]} size={14} />
              {stageMeta.labels[language]}
            </Badge>
            {s.stage === "done" && (
              <Badge size="sm" variant={completionStatus === "complete" ? "success" : "warning"} data-testid="ws-completion-badge" title={d.completion?.reason ?? undefined}>
                {completionLabel(d.completion, language)}
              </Badge>
            )}
            {derivedPill && (
              <Badge size="sm" className="ws-derived-badge" variant={derivedPill.tone} data-testid="ws-derived-status-badge">
                {derivedPill.label}
              </Badge>
            )}
          </div>
          <StageStepper d={d} running={runningThis} />
        </div>

        <div className="ws-head">
        <WorkspaceTitle title={s.title} />
        {reqData?.sandbox && (
          <WorkspaceSandbox key={`${activeProjectId}:${s.id}`} d={d} sandbox={reqData.sandbox} drift={reqData.sandboxDrift} running={runningThis} />
        )}
        <div className="more-wrap">
          <Menu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
            {/*
             * 「更多」菜单的锚点固定在包装节点上，内部按钮重渲染不再重新登记
             * 位置锚点节点；关闭时显式把焦点还给按钮，保留原有键盘行为。
             */}
            <span ref={moreMenuAnchorRef} className="inline-flex shrink-0" data-testid="more-menu-anchor">
              <MenuTrigger
                render={
                  <Button ref={moreMenuButtonRef} size="sm" variant="outline" type="button" title={t(language, "ws.more")} aria-label={t(language, "ws.more")} data-testid="more-menu-btn">
                    <Icon icon={Ellipsis} size={14} /> <span className="ws-compact-label">{t(language, "ws.more")}</span>
                  </Button>
                }
              />
            </span>
            <MenuPopup
              align="end"
              anchor={moreMenuAnchorRef}
              className="min-w-44"
              data-testid="more-menu"
              finalFocus={moreMenuButtonRef}
              side="bottom"
              sideOffset={6}
            >
              {runningThis && (
                <div className="xs muted" data-testid="more-menu-lock-hint" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  {t(language, "ws.runLockMenuHint")}
                </div>
              )}
              {!runningThis && s.stage !== "done" && s.lastFeedback && canRunModel && (
                <div className="xs muted" data-testid="more-menu-last-feedback" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  <strong>{t(language, "ws.lastFeedback")}</strong>{" "}
                  <span className="whitespace-pre-wrap">{s.lastFeedback}</span>
                </div>
              )}
              {!runningThis && s.stage === "done" && (
                <div className="xs muted" data-testid="completion-details" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  {completionLabel(d.completion, language)}
                  {d.completion?.reason ? ` · ${d.completion.reason}` : completionStatus === "unknown" ? ` · ${t(language, "ws.completionUnknownHint")}` : ""}
                </div>
              )}
              {!runningThis && (filteredOtherActions.length > 0 || deliveryOptions) && (
                <>
                  <MenuGroup>
                    <MenuGroupLabel>{stageMenuLabel}</MenuGroupLabel>
                    {filteredOtherActions.map((action) => {
                      const label = translateRef(language, action.labelKey, action.label, action.labelParams);
                      return (
                        <MenuItem
                          key={`${s.id}:${action.id}`}
                          nativeButton
                          disabled={busy || runningThis || Boolean(action.disabledReason)}
                          title={action.disabledReason ?? label}
                          onClick={() => void runBannerAction(action)}
                          render={<button type="button" data-testid={`action-${action.id}`} />}
                        >
                          {label}
                        </MenuItem>
                      );
                    })}
                    {canMerge && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => openDeliverModal(false, "local_merge")}
                        render={<button type="button" data-testid="merge-local-btn" />}
                      >
                        {t(language, "ws.mergeLocalBtn")}
                      </MenuItem>
                    )}
                    {canSyncPr && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => void syncPrStatus()}
                        render={<button type="button" data-testid="sync-pr-btn" />}
                      >
                        {t(language, reqData?.sandbox ? "ws.syncPrCleanup" : "ws.syncPr")}
                      </MenuItem>
                    )}
                    {canApplySandbox && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => void applySandboxChanges()}
                        render={<button type="button" data-testid="apply-sandbox-btn" />}
                      >
                        {t(language, deliveryPreview?.canCreatePr ? "ws.applySandboxLocal" : "ws.applySandbox")}
                      </MenuItem>
                    )}
                  </MenuGroup>
                  <MenuSeparator />
                </>
              )}
              {!isArchived && <>
              <MenuItem
                disabled={runningThis}
                nativeButton
                onClick={() => {
                  startEditSpec(
                    s.title,
                    d.specMarkdown,
                    s.criteria.map((c) => ({
                      id: c.id,
                      description: c.description,
                      required: c.required,
                      kind: c.kind,
                      command: c.command ?? "",
                      steps: c.steps ?? "",
                    })),
                  );
                }}
                render={<button type="button" data-testid="menu-edit-req-btn" />}
              >
                {t(language, "ws.menu.editReq")}
              </MenuItem>
              <MenuItem
                disabled={runningThis}
                nativeButton
                onClick={() => startEditDesign(d.designMarkdown)}
                render={<button type="button" data-testid="menu-edit-design-btn" />}
              >
                {t(language, "ws.menu.editDesign")}
              </MenuItem>
              </>}
              <MenuItem
                nativeButton
                onClick={() => void openHandoff(s.id)}
                render={<button type="button" />}
              >
                {t(language, "ws.menu.handoff")}
              </MenuItem>
              {!reqData?.sandbox &&
                project?.git?.isGitRepo &&
                s.stage !== "done" &&
                s.stage !== "cancelled" && (
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    onClick={async () => {
                      const requestProjectId = useUiStore.getState().activeProjectId;
                      if (guardRequirementRunLock(s.id)) return;
                      const out = await runBusy(() => api.createRequirementSandbox(s.id, undefined, requestProjectId));
                      if (out) {
                        showToastKey("ws.sandboxEnabledToast", {
                          id: s.id,
                          branch: out.sandbox.branch,
                        });
                      }
                    }}
                    render={<button type="button" data-testid="menu-enable-sandbox-btn" />}
                  >
                    {t(language, "ws.menu.enableSandbox")}
                  </MenuItem>
                )}
              {!isArchived && (!s.github?.issue ? (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    setModal({
                      kind: "link_issue",
                      requirementId: s.id,
                      provider: isGiteeProject ? "gitee" : "github",
                      mode: isGiteeProject ? "link" : "create",
                      issueRef: "",
                    });
                  }}
                  render={<button type="button" data-testid="menu-link-issue-btn" />}
                >
                  {t(language, isGiteeProject ? "ws.menu.linkGitee" : "ws.menu.linkIssue")}
                </MenuItem>
              ) : s.github.provider !== "gitee" ? (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={async () => {
                    const requestProjectId = useUiStore.getState().activeProjectId;
                    if (guardRequirementRunLock(s.id)) return;
                    const out = await runBusy(() => api.syncRequirementIssue(s.id, undefined, requestProjectId));
                    if (out) {
                      showToastKey("toast.gitHubSynced", { number: s.github!.issue!.number });
                    }
                  }}
                  render={<button type="button" data-testid="menu-sync-issue-btn" />}
                >
                  {t(language, "ws.menu.syncIssue", { number: s.github.issue.number })}
                </MenuItem>
              ) : null)}
              {s.stage === "planning" && !allStageActionIds.has("authorize_fast_track") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    void handleBannerAction(d, "fast_track");
                  }}
                  render={<button type="button" data-testid="menu-fast-track-btn" />}
                >
                  {t(language, "ws.menu.fastTrack")}
                </MenuItem>
              )}
              {s.stage === "coding" && !allStageActionIds.has("revise_plan") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    void handleBannerAction(d, "revise_plan");
                  }}
                  render={<button type="button" data-testid="menu-revise-plan-btn" />}
                >
                  {t(language, "ws.menu.revisePlan")}
                </MenuItem>
              )}
              {s.stage !== "done" && s.stage !== "cancelled" && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    variant="destructive"
                    onClick={() => {
                      setModal({ kind: "lifecycle", action: "cancel", reason: "" });
                    }}
                    render={<button type="button" data-testid="menu-cancel-btn" />}
                  >
                    {t(language, "ws.menu.cancel")}
                  </MenuItem>
                </>
              )}
              {!isArchived && (s.stage === "done" || s.stage === "cancelled") && !allStageActionIds.has("reopen") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    setModal({
                      kind: "lifecycle",
                      action: "reopen",
                      reason: "",
                      preserveApproval: d.validity.approval.valid,
                    });
                  }}
                  render={<button type="button" data-testid="menu-reopen-btn" />}
                >
                  {t(language, "ws.menu.reopen")}
                </MenuItem>
              )}
              {isArchived && (
                <MenuItem
                  nativeButton
                  disabled={busy || runningThis}
                  onClick={openRestoreDialog}
                  render={<button type="button" data-testid="menu-restore-btn" />}
                >
                  {t(language, "archive.restore")}
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem
                nativeButton
                onClick={() => {
                  setModal({
                    kind: "debug_info",
                    text: JSON.stringify(
                      {
                        projectRoot: project?.root,
                        projectId: project?.project?.projectId,
                        id: s.id,
                        revision: s.revision,
                        specHash: s.specHash,
                        designVersion: s.designVersion,
                        designHash: s.designHash,
                        baseline: s.baseline,
                      },
                      null,
                      2,
                    ),
                  });
                }}
                render={<button type="button" />}
              >
                {t(language, "ws.menu.debug")}
              </MenuItem>
              <MenuSeparator />
              {s.parentId && (
                <MenuItem nativeButton onClick={() => void openRequirement(s.parentId!)} render={<button type="button" data-testid="ws-parent-link" />}>
                  {t(language, "ws.parentLink", { id: s.parentId })}
                </MenuItem>
              )}
              {s.github?.issue && (
                <MenuItem render={<a href={s.github.issue.url} target="_blank" rel="noreferrer" data-testid="ws-github-issue-link" title={s.github.issue.title} />}>
                  Issue #{s.github.issue.number}
                </MenuItem>
              )}
              {s.github?.pr && (
                <MenuItem render={<a href={s.github.pr.url} target="_blank" rel="noreferrer" data-testid="ws-github-pr-link" title={s.github.pr.title} />}>
                  PR #{s.github.pr.number} · {formatPrStateLabel(language, s.github.pr.state)}
                </MenuItem>
              )}
              {!isArchived && (
              <MenuItem
                nativeButton
                disabled={busy || runningThis || s.stage === "done" || s.stage === "cancelled"}
                onClick={() => void setRequirementTierAction(d, tier === "sota" ? "standard" : "sota")}
                render={<button type="button" data-testid="ws-tier-badge" title={t(language, "tier.toggleTitle")} />}
              >
                <Icon icon={Zap} size={14} /> {t(language, tier === "sota" ? "tier.sota" : "tier.standard")}
              </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        </div>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          className={`ws-drawer-toggle ${drawerOpen ? "open" : ""}`}
          data-action="toggle-drawer"
          data-testid="toggle-drawer-btn"
          aria-expanded={drawerOpen}
          aria-label={drawerOpen ? t(language, "topbar.collapseDrawer") : t(language, "topbar.expandDrawer")}
          title={drawerOpen ? t(language, "topbar.drawerTitleOpen") : t(language, "topbar.drawerTitleClosed")}
          onClick={() => {
            if (!drawerOpen) {
              // 收起抽屉后点击带运行蓝点的入口，应直接回到运行终端流。
              if (runningThis && !activeAskRun && drawerTab !== "console") setDrawerTab("console");
              else if (activeAskRun && !runningThis && drawerTab !== "discuss") setDrawerTab("discuss");
            }
            setDrawerOpen(!drawerOpen);
          }}
        >
          <span className="drawer-toggle-icon">
            <Icon icon={drawerOpen ? PanelRightClose : PanelRightOpen} size={14} />
            {(runningThis || activeAskRun) && (
              <span
                className="pulse-dot"
                role="img"
                aria-label={t(language, activeAskRun && !runningThis ? "drawer.askRunning" : "drawer.running")}
              />
            )}
          </span>
          <span className="ws-compact-label">{t(language, "topbar.drawerLabelClosed")}</span>
          {pendingAnnotationsCount > 0 && (
            <span className="ws-drawer-annot-badge" data-testid="ws-drawer-annot-badge">
              {pendingAnnotationsCount}
            </span>
          )}
        </Button>
      </div>

      {isArchived ? (
        <section className="banner" data-testid="archived-requirement-banner">
          <div className="space-y-2">
            <p>{t(language, "archive.readOnly")}</p>
            <Button type="button" size="sm" data-testid="restore-requirement-btn" disabled={busy} onClick={openRestoreDialog}>
              {t(language, "archive.restore")}
            </Button>
          </div>
        </section>
      ) : (
      <section className={`banner ${banner.tone}${runningThis ? " ws-execution-running" : ""}`} data-testid="action-banner">
        {activeRun ? (
          <LiveAgentRows run={activeRun} headline={headline} />
        ) : (
          <>
            <div className="ws-execution-row">
              <BannerText text={headline} />
              <div className="ws-inline-actions">
                {banner.primaryAction && renderBannerAction(banner.primaryAction, "default")}
                {pairedAction && renderBannerAction(pairedAction, pairedActionIsPrimary ? "default" : "outline")}
                {canSyncCompletion && (
                  <AsyncButton size="sm" variant={!banner.primaryAction && !canDeliver ? "default" : "outline"} type="button" data-testid="sync-wrapup-btn" disabled={busy} onAction={syncCompletion}>
                    <span className="truncate">{t(language, !s.github?.pr && !canRetryLocalWrapup ? "ws.verifyDelivery" : pendingWrapup || canRetryLocalWrapup ? "ws.wrapupSync" : "ws.syncPr")}</span>
                  </AsyncButton>
                )}
                {canDeliver && (
                  <Button
                    size="sm"
                    variant={banner.primaryAction ? "outline" : "default"}
                    type="button"
                    data-testid="open-deliver-btn"
                    disabled={busy}
                    onClick={() => openDeliverModal(Boolean(reqData?.sandbox && deliveryPreview?.canCreatePr))}
                  >
                    <span className="truncate">
                      {reqData?.sandbox && deliveryPreview?.canCreatePr
                        ? s.github?.pr?.state === "open"
                          ? t(language, "ws.deliverPrAppend")
                          : t(language, "ws.deliverPrCreatePlatform", { platform: prPlatformLabel })
                        : t(language, s.delivery ? "ws.deliverMore" : "ws.deliverStart")}
                    </span>
                  </Button>
                )}
              </div>
            </div>
            <div className="ws-execution-row">
              {canRunModel ? (
                <div className="banner-runner-row" role="group" aria-label={t(language, "ws.modelDispatch")}>
                  <RunnerSelect stageAction={defaultAct} testId="banner-runner-select" tier={s.tier} />
                  {canReview && showInlineReviewBtn && (
                    <AsyncButton
                      size="sm"
                      variant="outline"
                      type="button"
                      data-testid="run-review-btn"
                      disabled={busy}
                      title={t(language, "ws.crossReview")}
                      aria-label={t(language, "ws.crossReview")}
                      onAction={() => triggerActiveRun(s.id, "review")}
                    >
                      <Icon icon={Search} size={14} /> <span className="ws-compact-label">{t(language, "ws.crossReview")}</span>
                    </AsyncButton>
                  )}
                </div>
              ) : stageContext ? (
                <div className="ws-stage-context truncate" data-testid={stageContext.testId} title={stageContext.text}>{stageContext.text}</div>
              ) : s.lastFeedback ? (
                <div className="ws-stage-context truncate" title={s.lastFeedback}>{t(language, "ws.lastFeedback")} {s.lastFeedback}</div>
              ) : null}
              {runResult && (
                <span className="ws-run-result truncate" data-testid="workspace-run-result" title={recentRun?.errorSummary ?? runResult}>
                  {runResult}
                </span>
              )}
            </div>
          </>
        )}
      </section>
      )}
      </div>
      {approval && s.stage === "planning" && (
        <ApprovalConfirmation
          label={approval.label}
          canResetSandbox={canResetSandbox}
          dirtyBaseline={dirtyBaseline}
          disabled={busy || runningThis}
          onClose={() => setApproval(null)}
          onApprove={approval.run}
        />
      )}

      <Tabs
        className="w-full shrink-0 gap-0 mb-3 border-b border-border"
        value={workspaceTab}
        onValueChange={(next) => setWorkspaceTab(next as typeof workspaceTab)}
      >
        <ScrollArea className="h-auto" scrollbarGutter contentProps={{ className: "pb-px" }}>
        <TabsList
          variant="underline"
          size="lg"
          data-testid="workspace-tabs"
          className="workspace-tabs-bar w-max min-w-full justify-start"
        >
          <TabsTab className="grow-0" value="spec" data-testid="tab-spec">
            <Icon icon={FileText} size={14} /> {t(language, "ws.tab.spec")}
          </TabsTab>
          <TabsTab className="grow-0" value="diff" data-testid="tab-diff">
            <Icon icon={FileDiff} size={14} /> {t(language, "ws.tab.diff")}
          </TabsTab>
          <TabsTab className="grow-0" value="changes" data-testid="tab-changes">
            <Icon icon={GitBranch} size={14} /> {t(language, "ws.tab.changes")}
          </TabsTab>
          <TabsTab className="grow-0" value="timeline" data-testid="tab-timeline">
            <Icon icon={History} size={14} /> {t(language, "ws.tab.timeline")}
          </TabsTab>
          <TabsTab className="grow-0" value="audit" data-testid="tab-audit">
            <Icon icon={BarChart3} size={14} /> {t(language, "ws.tab.audit")}
          </TabsTab>
        </TabsList>
        </ScrollArea>
      </Tabs>

      <ScrollArea
        className="workspace-tab-area"
        overscrollContain
        scrollbarGutter
        fill={workspaceTab === "diff"}
        viewportProps={{
          className: `workspace-tab-scroll ${workspaceTab === "diff" ? "is-diff" : ""}`,
          "data-testid": "workspace-tab-scroll",
        }}
        contentProps={{ className: workspaceTab === "diff" ? "workspace-diff-content" : undefined }}
      >
        {workspaceTab === "spec" ? (
          <div className="doc-flow">
            {showAcceptancePanel && (
              <AcceptanceSummaryPanel
                key={s.id}
                d={d}
                runLocked={runningThis}
                onOpenDiff={() => setWorkspaceTab("diff")}
              />
            )}
            <SpecDesignTab
              activeProjectId={activeProjectId}
              d={d}
              runLocked={runningThis}
              confirmApproval={confirmApproval}
            />
          </div>
        ) : workspaceTab === "diff" ? (
          <DiffViewerPanel d={d} />
        ) : workspaceTab === "changes" ? (
          <div className="doc-flow">
            {showAcceptancePanel && (
              <AcceptanceSummaryPanel
                key={`${s.id}:changes`}
                d={d}
                runLocked={runningThis}
                onOpenDiff={() => setWorkspaceTab("diff")}
              />
            )}
            <ChangesVerifyTab d={d} runLocked={runningThis} hideManualChecks={showAcceptancePanel} />
          </div>
        ) : workspaceTab === "audit" ? (
          <ExecutionAuditTab d={d} />
        ) : (
          <TimelineRunsTab d={d} />
        )}
      </ScrollArea>
    </div>
  );
}
