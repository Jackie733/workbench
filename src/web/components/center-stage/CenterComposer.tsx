import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Loader2,
  Paperclip,
  Search,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import {
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type AttachmentMeta,
  type BannerAction,
  type PendingApprovalItem,
  type RequirementDetail,
} from "../../../core/types.ts";
import { api } from "../../api.ts";

type RequirementDetailPayload = Awaited<ReturnType<typeof api.getRequirement>>;
type DeliveryPreviewPayload = Awaited<ReturnType<typeof api.getDelivery>>;
import { describeClientErrorRef, t, translateRef, type LocalizedError, type UiLanguage } from "../../i18n.ts";
import {
  ATTACHMENT_ACCEPT_ATTR,
  extractClipboardFiles,
  fallbackAttachmentThumb,
  formatAttachmentSize,
  validateIncomingAttachmentFiles,
} from "../../lib/attachments.ts";
import {
  cancelRun,
  cancelThreadRunAction,
  runRefineFromDrawer,
  sendProjectThreadMessage,
  steerRequirementRunAction,
  steerThreadRunAction,
  triggerActiveRun,
} from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { RunnerSelect } from "../Primitives.tsx";
import { ApprovalInlineList } from "../right-drawer/ApprovalInlineCard.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Composer, ComposerActionGroup, ComposerActions, ComposerHeader, ComposerInput } from "../ui/composer.tsx";
import { InlineDecisionCard } from "../workspace/InlineDecisionCard.tsx";
import { ApprovalConfirmation, BannerText, LiveAgentRows, type ConfirmApproval } from "../workspace/shared.tsx";

const EMPTY_ATTACHMENTS: AttachmentMeta[] = [];

export function CenterComposer({
  d,
  reqData,
  deliveryPreview,
  activeProjectId,
  activeThreadId,
  language,
  activeTaskRun,
  activeAskRunId,
  activeThreadRunId,
  pendingApprovals,
  defaultAct,
  headline,
  pairedAction,
  showInlineReviewBtn,
  canRunModel,
  canReview,
  canSyncCompletion,
  canDeliver,
  pendingWrapup,
  canRetryLocalWrapup,
  prPlatformLabel,
  isArchived,
  stageContext,
  runResult,
  approvalConfirm,
  canResetSandbox,
  dirtyBaseline,
  onClearApprovalConfirm,
  onConfirmApproval,
  onRunBannerAction,
  onSyncCompletion,
  onOpenDeliverModal,
  onOpenRestoreDialog,
}: {
  d: RequirementDetail | null;
  reqData?: RequirementDetailPayload;
  deliveryPreview?: DeliveryPreviewPayload;
  activeProjectId: string | null;
  activeThreadId: string | null;
  language: UiLanguage;
  activeTaskRun: AgentRunRecord | null;
  activeAskRunId: string | null;
  activeThreadRunId: string | null;
  pendingApprovals: readonly PendingApprovalItem[];
  defaultAct: AgentAction;
  headline: string;
  pairedAction?: BannerAction;
  showInlineReviewBtn: boolean;
  canRunModel: boolean;
  canReview: boolean;
  canSyncCompletion: boolean;
  canDeliver: boolean;
  pendingWrapup: boolean;
  canRetryLocalWrapup: boolean;
  prPlatformLabel: string;
  isArchived: boolean;
  stageContext?: { testId: string; text: string };
  runResult?: string;
  approvalConfirm: { label: string; run: (resetSandbox: boolean) => Promise<void> } | null;
  canResetSandbox: boolean;
  dirtyBaseline: boolean;
  onClearApprovalConfirm: () => void;
  onConfirmApproval: ConfirmApproval;
  onRunBannerAction: (action: BannerAction) => Promise<void> | void;
  onSyncCompletion: () => Promise<void>;
  onOpenDeliverModal: (preferPr?: boolean, explicitMode?: "local" | "pr" | "local_merge") => void;
  onOpenRestoreDialog: () => void;
}) {
  const reqId = d?.state.id ?? "";
  const projKey = activeProjectId || "__local__";
  const busy = useUiStore((s) => s.busy);
  const consoleSteerFocusNonce = useUiStore((s) => s.consoleSteerFocusNonce);
  const threadDraft = useDraftStore((s) => s.threadDraftByProject[projKey] ?? "");
  const rawThreadAnchor = useDraftStore((s) => s.threadAnchorByProject[projKey] ?? null);
  const threadAttachments = useDraftStore((s) => s.threadAttachmentsByProject[projKey] ?? EMPTY_ATTACHMENTS);
  const setThreadDraft = useDraftStore((s) => s.setThreadDraft);
  const setThreadAnchor = useDraftStore((s) => s.setThreadAnchor);
  const setThreadAttachments = useDraftStore((s) => s.setThreadAttachments);
  const setDiscussDraft = useDraftStore((s) => s.setDiscussDraft);
  const setDiscussAnchor = useDraftStore((s) => s.setDiscussAnchor);

  const activeAnchor =
    rawThreadAnchor && (!rawThreadAnchor.reqId || rawThreadAnchor.reqId === reqId)
      ? rawThreadAnchor.anchor
      : null;

  const activeStreamRunId = activeThreadRunId ?? activeAskRunId;
  const activeStreamRun = useStreamStore((s) =>
    activeStreamRunId ? s.activeRuns[activeStreamRunId] : undefined,
  );
  const liveTaskRun = useStreamStore((s) =>
    activeTaskRun ? s.activeRuns[activeTaskRun.id] : undefined,
  );

  const steerableStreamRun = activeStreamRun?.capabilities && activeStreamRun.capabilities.steerMode !== "none"
    ? activeStreamRun
    : null;
  const steerableTaskRun = !steerableStreamRun && liveTaskRun?.status === "running" &&
    (liveTaskRun.capabilities?.steerMode === "native_mid_turn" || liveTaskRun.capabilities?.steerMode === "cancel_and_continue")
    ? liveTaskRun
    : null;
  const canSteer = Boolean(steerableStreamRun || steerableTaskRun);

  const [steerSending, setSteerSending] = useState(false);
  const [trayCollapsed, setTrayCollapsed] = useState(false);
  const [attachmentUploading, setAttachmentUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<LocalizedError | null>(null);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const attachmentPreviewsRef = useRef<Record<string, string>>({});
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  // Auto-expand tray when high-priority approvals or confirmation appear
  useEffect(() => {
    if (pendingApprovals.length > 0 || approvalConfirm) {
      setTrayCollapsed(false);
    }
  }, [pendingApprovals.length, approvalConfirm]);

  useEffect(() => {
    if (consoleSteerFocusNonce === 0) return;
    requestAnimationFrame(() => {
      const el = document.getElementById("discuss-input") as HTMLTextAreaElement | null;
      el?.focus();
    });
  }, [consoleSteerFocusNonce]);

  useEffect(() => {
    const liveIds = new Set(threadAttachments.map((meta) => meta.id));
    let changed = false;
    for (const [id, url] of Object.entries(attachmentPreviewsRef.current)) {
      if (liveIds.has(id)) continue;
      URL.revokeObjectURL(url);
      delete attachmentPreviewsRef.current[id];
      changed = true;
    }
    if (changed) setAttachmentPreviews({ ...attachmentPreviewsRef.current });
  }, [threadAttachments]);

  useEffect(
    () => () => {
      for (const url of Object.values(attachmentPreviewsRef.current)) URL.revokeObjectURL(url);
      attachmentPreviewsRef.current = {};
    },
    [],
  );

  const removeThreadAttachment = (attachmentId: string) => {
    const url = attachmentPreviewsRef.current[attachmentId];
    if (url) {
      URL.revokeObjectURL(url);
      delete attachmentPreviewsRef.current[attachmentId];
      setAttachmentPreviews({ ...attachmentPreviewsRef.current });
    }
    setThreadAttachments(activeProjectId, (prev) => prev.filter((meta) => meta.id !== attachmentId));
    setAttachmentError(null);
  };

  const addThreadAttachments = async (incoming: File[]) => {
    if (incoming.length === 0 || attachmentUploading || busy || activeStreamRunId || canSteer) return;
    const requestProjectId = useUiStore.getState().activeProjectId;
    setAttachmentError(null);
    const existing = useDraftStore.getState().threadAttachmentsByProject[projKey] ?? [];
    const validation = validateIncomingAttachmentFiles(incoming, existing);
    if (validation.error) setAttachmentError(validation.error);
    if (validation.accepted.length === 0) {
      if (attachmentInputRef.current) attachmentInputRef.current.value = "";
      return;
    }
    setAttachmentUploading(true);
    try {
      const res = await api.uploadAttachments(validation.accepted, "project", requestProjectId);
      if (useUiStore.getState().activeProjectId !== requestProjectId) return;
      const newPreviewUrls: Record<string, string> = {};
      for (let i = 0; i < res.attachments.length; i += 1) {
        const meta = res.attachments[i]!;
        const file = validation.accepted[i];
        if (file && meta.mimeType.startsWith("image/")) {
          newPreviewUrls[meta.id] = URL.createObjectURL(file);
        }
      }
      let stored = false;
      setThreadAttachments(requestProjectId, (prev) => {
        const existingIds = new Set(prev.map((meta) => meta.id));
        const additions = res.attachments.filter((meta) => !existingIds.has(meta.id));
        const next = [...prev, ...additions];
        const total = next.reduce((sum, meta) => sum + meta.size, 0);
        if (next.length > MAX_ATTACHMENTS_PER_ITEM || total > MAX_ATTACHMENT_TOTAL_BYTES) {
          return prev;
        }
        stored = true;
        return next;
      });
      if (!stored) {
        for (const url of Object.values(newPreviewUrls)) URL.revokeObjectURL(url);
        setAttachmentError({ key: "attachment.totalExceeded", text: "" });
        return;
      }
      Object.assign(attachmentPreviewsRef.current, newPreviewUrls);
      setAttachmentPreviews({ ...attachmentPreviewsRef.current });
    } catch (err) {
      setAttachmentError(describeClientErrorRef(err));
    } finally {
      setAttachmentUploading(false);
      if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    }
  };

  const handleSteerSubmit = async () => {
    const text = threadDraft.trim();
    if (!text || !canSteer || steerSending) return;
    setSteerSending(true);
    try {
      let res: { ok: boolean } = { ok: false };
      if (steerableStreamRun && activeThreadRunId && activeThreadId) {
        res = await steerThreadRunAction(activeThreadId, activeThreadRunId, text, activeProjectId);
      } else if (steerableStreamRun && activeAskRunId && reqId) {
        res = await steerRequirementRunAction(reqId, activeAskRunId, text);
      } else if (steerableTaskRun && reqId) {
        res = await steerRequirementRunAction(reqId, steerableTaskRun.id, text);
      }
      if (res.ok) {
        useDraftStore.setState((s) => ({
          threadDraftByProject: (s.threadDraftByProject[projKey] ?? "") === threadDraft
            ? { ...s.threadDraftByProject, [projKey]: "" }
            : s.threadDraftByProject,
          discussDraftByReq: reqId && s.discussDraftByReq[reqId] === threadDraft
            ? { ...s.discussDraftByReq, [reqId]: "" }
            : s.discussDraftByReq,
        }));
      }
    } finally {
      setSteerSending(false);
    }
  };

  const stopActiveRun = () => {
    if (activeThreadRunId && activeThreadId) {
      return cancelThreadRunAction(activeThreadId, activeThreadRunId);
    }
    if (activeAskRunId && reqId) {
      return cancelRun(reqId, activeAskRunId);
    }
    if (activeTaskRun && reqId) {
      return cancelRun(reqId, activeTaskRun.id);
    }
    return Promise.resolve();
  };

  const s = d?.state ?? null;
  const stage = s?.stage;
  const isImplOrAccept = stage === "coding";
  const isReadonlyStage = stage === "done" || stage === "cancelled";
  const runningThis = Boolean(activeTaskRun);
  const hasPendingApprovals = pendingApprovals.length > 0;
  const hasPendingDecisions = Boolean(
    d && !isArchived && s?.stage === "planning" && (s.pendingDecisions?.length ?? 0) > 0,
  );
  const showDockedTray = Boolean(d || hasPendingApprovals);
  const hasAttachmentsOrAnchor = Boolean(activeAnchor || threadAttachments.length > 0 || attachmentError);
  const canSendComposer =
    !busy &&
    !attachmentUploading &&
    !activeStreamRunId &&
    (Boolean(threadDraft.trim()) || threadAttachments.length > 0);

  const renderBannerAction = (action: BannerAction, variant: "default" | "outline") => {
    const label = translateRef(language, action.labelKey, action.label, action.labelParams);
    return (
      <AsyncButton
        key={`${reqId}:${action.id}`}
        size="sm"
        variant={variant}
        type="button"
        data-testid={`action-${action.id}`}
        disabled={busy || runningThis || Boolean(action.disabledReason)}
        title={action.disabledReason ?? label}
        onAction={() => onRunBannerAction(action)}
      >
        <span className="truncate">{label}</span>
      </AsyncButton>
    );
  };

  const trayActionCount = d && !isArchived && !activeTaskRun
    ? [
        Boolean(d.validity.banner.primaryAction),
        Boolean(pairedAction),
        Boolean(canReview && showInlineReviewBtn),
        Boolean(canSyncCompletion),
        Boolean(canDeliver),
      ].filter(Boolean).length
    : 0;
  const bannerTone = d?.validity.banner.tone ?? "info";
  const bannerDotTone =
    bannerTone === "danger"
      ? "error"
      : bannerTone === "warning"
        ? "warning"
        : bannerTone === "success"
          ? "success"
          : "info";

  const trayTitle = hasPendingApprovals
    ? t(language, "sidebar.inboxApprovalSub", { count: pendingApprovals.length })
    : hasPendingDecisions
      ? t(language, "decisions.cardTitle", { count: s?.pendingDecisions?.length ?? 0 })
      : headline;

  return (
    <div
      className={`center-composer-dock ${dragOver ? "is-drag-over" : ""}`}
      onDragEnter={(event) => {
        if (activeStreamRunId || canSteer) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current += 1;
        setDragOver(true);
      }}
      onDragOver={(event) => {
        if (activeStreamRunId || canSteer) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        if (activeStreamRunId || canSteer) return;
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length > 0) void addThreadAttachments(files);
      }}
    >
      <div className={`center-composer-shell ${canSteer ? "is-steering" : ""}`}>
        <Composer
          className="center-composer-form rounded-2xl border-0 bg-transparent shadow-none focus-within:ring-0"
          value={threadDraft}
          submitDisabled={canSteer ? steerSending || !threadDraft.trim() : !canSendComposer}
          onValueChange={(next) => {
            setThreadDraft(activeProjectId, next);
            if (reqId) setDiscussDraft(reqId, next);
          }}
          onSubmit={() => {
            if (canSteer) {
              void handleSteerSubmit();
            } else if (canSendComposer) {
              void sendProjectThreadMessage({ focusedReqId: reqId || null });
            }
          }}
        >
          {(showDockedTray || hasAttachmentsOrAnchor) && (
            <ComposerHeader
              className={`center-composer-header ${hasPendingApprovals ? "is-approval" : ""}`}
              data-testid="composer-docked-tray"
            >
              {showDockedTray && (
                <div className="center-tray-section">
                  {hasPendingApprovals ? (
                    <>
                      <div className="center-tray-bar">
                        <div className="center-tray-bar-left">
                          <Button
                            size="xs"
                            type="button"
                            variant="ghost"
                            className="h-6 px-1.5"
                            data-testid="banner-approval-btn"
                            onClick={() => setTrayCollapsed(false)}
                          >
                            <Badge size="sm" variant="warning">
                              <Icon icon={ShieldAlert} size={14} />
                              <span>{t(language, "sidebar.inboxApprovalBadge")}</span>
                              <span data-testid="drawer-console-approval-badge">{pendingApprovals.length}</span>
                            </Badge>
                          </Button>
                          <span className="center-tray-title">{trayTitle}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {activeTaskRun && d && (
                            <AsyncButton
                              size="sm"
                              type="button"
                              variant="destructive"
                              data-testid="workspace-stop-run-btn"
                              onAction={() => cancelRun(d.state.id, activeTaskRun.id)}
                            >
                              <Icon icon={Square} size={14} />
                              <span>{t(language, "drawer.stop")}</span>
                            </AsyncButton>
                          )}
                          <Button
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                            aria-label={t(language, trayCollapsed ? "center.trayExpand" : "center.trayCollapse")}
                            onClick={() => setTrayCollapsed((prev) => !prev)}
                          >
                            <Icon icon={trayCollapsed ? ChevronUp : ChevronDown} size={14} />
                          </Button>
                        </div>
                      </div>
                      {!trayCollapsed && (
                        <div className="center-tray-body">
                          <ApprovalInlineList items={pendingApprovals} language={language} />
                        </div>
                      )}
                    </>
                  ) : hasPendingDecisions && d ? (
                    <>
                      <div className="center-tray-bar">
                        <div className="center-tray-bar-left">
                          <Badge size="sm" variant="warning">
                            {t(language, "sidebar.inboxDecisionBadge")}
                          </Badge>
                          <span className="center-tray-title">{trayTitle}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {activeTaskRun && d && (
                            <AsyncButton
                              size="sm"
                              type="button"
                              variant="destructive"
                              data-testid="workspace-stop-run-btn"
                              onAction={() => cancelRun(d.state.id, activeTaskRun.id)}
                            >
                              <Icon icon={Square} size={14} />
                              <span>{t(language, "drawer.stop")}</span>
                            </AsyncButton>
                          )}
                          <Button
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                            aria-label={t(language, trayCollapsed ? "center.trayExpand" : "center.trayCollapse")}
                            onClick={() => setTrayCollapsed((prev) => !prev)}
                          >
                            <Icon icon={trayCollapsed ? ChevronUp : ChevronDown} size={14} />
                          </Button>
                        </div>
                      </div>
                      {!trayCollapsed && (
                        <div className="center-tray-body is-decision-body">
                          <InlineDecisionCard
                            d={d}
                            runLocked={runningThis}
                            confirmApproval={onConfirmApproval}
                            compact
                          />
                        </div>
                      )}
                    </>
                  ) : d ? (
                    isArchived ? (
                      <div className="center-tray-bar" data-testid="archived-requirement-banner">
                        <span className="center-tray-title text-muted-foreground">{t(language, "archive.readOnly")}</span>
                        <Button
                          type="button"
                          size="xs"
                          data-testid="restore-requirement-btn"
                          disabled={busy}
                          onClick={onOpenRestoreDialog}
                        >
                          {t(language, "archive.restore")}
                        </Button>
                      </div>
                    ) : (
                      <div
                        className={`center-tray-banner ${runningThis ? "is-running" : ""}`}
                        data-testid="action-banner"
                      >
                        {activeTaskRun ? (
                          <LiveAgentRows run={activeTaskRun} headline={headline} />
                        ) : (
                          <div className={`center-tray-bar ${trayActionCount >= 2 ? "is-stacked" : ""}`}>
                            <div className="center-tray-bar-left min-w-0">
                              <span className={`status-dot ${bannerDotTone}`} aria-hidden="true" />
                              <BannerText text={headline} />
                              {stageContext && (
                                <span
                                  className="text-xs text-muted-foreground truncate"
                                  data-testid={stageContext.testId}
                                  title={stageContext.text}
                                >
                                  · {stageContext.text}
                                </span>
                              )}
                              {runResult && (
                                <span
                                  className="center-tray-meta text-xs text-muted-foreground shrink-0"
                                  data-testid="workspace-run-result"
                                >
                                  {runResult}
                                </span>
                              )}
                            </div>
                            <div className="center-tray-actions">
                              {d.validity.banner.primaryAction && renderBannerAction(d.validity.banner.primaryAction, "default")}
                              {pairedAction && renderBannerAction(pairedAction, "outline")}
                              {canReview && showInlineReviewBtn && (
                                <AsyncButton
                                  size="sm"
                                  variant="outline"
                                  type="button"
                                  data-testid="run-review-btn"
                                  disabled={busy || runningThis}
                                  title={t(language, "ws.crossReview")}
                                  aria-label={t(language, "ws.crossReview")}
                                  onAction={() => triggerActiveRun(d.state.id, "review")}
                                >
                                  <Icon icon={Search} size={14} />
                                  <span>{t(language, "ws.crossReview")}</span>
                                </AsyncButton>
                              )}
                              {canSyncCompletion && (
                                <AsyncButton size="sm" type="button" data-testid="sync-wrapup-btn" disabled={busy} onAction={onSyncCompletion}>
                                  <span className="truncate">
                                    {t(
                                      language,
                                      !d.state.github?.pr && !canRetryLocalWrapup
                                        ? "ws.verifyDelivery"
                                        : pendingWrapup || canRetryLocalWrapup
                                          ? "ws.wrapupSync"
                                          : "ws.syncPr",
                                    )}
                                  </span>
                                </AsyncButton>
                              )}
                              {canDeliver && (
                                <Button
                                  size="sm"
                                  variant={d.state.delivery ? "outline" : "default"}
                                  type="button"
                                  data-testid="open-deliver-btn"
                                  disabled={busy}
                                  onClick={() => onOpenDeliverModal(Boolean(reqData?.sandbox && deliveryPreview?.canCreatePr))}
                                >
                                  <span className="truncate">
                                    {reqData?.sandbox && deliveryPreview?.canCreatePr
                                      ? d.state.github?.pr?.state === "open"
                                        ? t(language, "ws.deliverPrAppend")
                                        : t(language, "ws.deliverPrCreatePlatform", { platform: prPlatformLabel })
                                      : t(language, d.state.delivery ? "ws.deliverMore" : "ws.deliverStart")}
                                  </span>
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  ) : null}

                  {approvalConfirm && d?.state.stage === "planning" && (
                    <div className="px-3 pb-2.5">
                      <ApprovalConfirmation
                        label={approvalConfirm.label}
                        canResetSandbox={canResetSandbox}
                        dirtyBaseline={dirtyBaseline}
                        disabled={busy || runningThis}
                        onClose={onClearApprovalConfirm}
                        onApprove={approvalConfirm.run}
                      />
                    </div>
                  )}
                </div>
              )}

              {hasAttachmentsOrAnchor && (
                <div className="center-composer-context-strip">
                  {activeAnchor && (
                    <span className="discuss-anchor-pill" data-testid="composer-active-anchor">
                      <span className="truncate max-w-[240px]">{activeAnchor}</span>
                      <button
                        type="button"
                        className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                        aria-label={t(language, "common.clear")}
                        onClick={() => {
                          setThreadAnchor(activeProjectId, null);
                          if (reqId) setDiscussAnchor(reqId, null);
                        }}
                      >
                        <Icon icon={X} size={14} />
                      </button>
                    </span>
                  )}

                  {threadAttachments.map((meta) => {
                    const thumb = attachmentPreviews[meta.id] ?? fallbackAttachmentThumb(meta);
                    return (
                      <span key={meta.id} className="center-attach-chip" data-testid={`composer-attachment-${meta.id}`}>
                        {thumb && <img src={thumb} alt={meta.name} className="size-4 rounded object-cover" />}
                        <span className="truncate max-w-[140px]">{meta.name}</span>
                        <span className="text-muted-foreground">{formatAttachmentSize(meta.size)}</span>
                        <button
                          type="button"
                          className="inline-flex text-muted-foreground hover:text-foreground"
                          aria-label={t(language, "common.delete")}
                          onClick={() => removeThreadAttachment(meta.id)}
                        >
                          <Icon icon={X} size={14} />
                        </button>
                      </span>
                    );
                  })}

                  {attachmentError && (
                    <Alert variant="error" className="py-1.5 text-xs">
                      <Icon icon={AlertTriangle} size={14} />
                      <AlertDescription className="text-foreground">
                        {attachmentError.key ? t(language, attachmentError.key) : attachmentError.text}
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
              )}
            </ComposerHeader>
          )}

          <ComposerInput
            id="discuss-input"
            data-testid="discuss-input"
            className="center-composer-textarea"
            rows={2}
            placeholder={t(
              language,
              canSteer
                ? "drawer.steerComposerPlaceholder"
                : !d
                  ? "drawer.placeholderProject"
                  : isImplOrAccept
                    ? "drawer.placeholderFix"
                    : "drawer.placeholder",
            )}
            onPaste={(event) => {
              if (activeStreamRunId || canSteer) return;
              const files = extractClipboardFiles(event.clipboardData, language);
              if (files.length === 0) return;
              event.preventDefault();
              void addThreadAttachments(files);
            }}
          />

          <ComposerActions className="center-composer-actions">
            <ComposerActionGroup>
              {(canRunModel || !d) && (
                <RunnerSelect
                  stageAction={d ? defaultAct : "ask"}
                  testId="banner-runner-select"
                  tier={d?.state.tier ?? "standard"}
                  compact
                  popoverSide="top"
                  popoverAlign="start"
                />
              )}
              <input
                ref={attachmentInputRef}
                type="file"
                multiple
                hidden
                accept={ATTACHMENT_ACCEPT_ATTR}
                data-testid="composer-attachment-input"
                onChange={(event) => void addThreadAttachments(Array.from(event.target.files ?? []))}
              />
              <Button
                size="icon-sm"
                type="button"
                variant="ghost"
                data-testid="composer-attach-btn"
                aria-label={t(language, "attachment.addAria")}
                title={t(language, "attachment.addAria")}
                disabled={busy || attachmentUploading || Boolean(activeStreamRunId || canSteer)}
                onClick={() => attachmentInputRef.current?.click()}
              >
                <Icon icon={attachmentUploading ? Loader2 : Paperclip} size={14} className={attachmentUploading ? "spin" : undefined} />
              </Button>
            </ComposerActionGroup>

            <ComposerActionGroup align="end">
              {d && !isArchived && (
                <AsyncButton
                  size="sm"
                  type="button"
                  variant="outline"
                  data-action="run-refine"
                  data-testid="run-refine-btn"
                  disabled={busy || Boolean(activeTaskRun) || isReadonlyStage}
                  title={t(language, isImplOrAccept ? "drawer.refineCodeBtnTitle" : "drawer.refineBtnTitle")}
                  onAction={() => runRefineFromDrawer(d.state.id)}
                >
                  {t(language, isImplOrAccept ? "drawer.refineCodeShort" : "drawer.refineShort")}
                </AsyncButton>
              )}

              {canSteer && (
                <Button
                  size="sm"
                  type="button"
                  variant="default"
                  data-action="steer-ask"
                  data-testid="steer-ask-btn"
                  aria-label={t(language, "drawer.steerSendAria")}
                  title={t(language, "drawer.steerSendAria")}
                  disabled={steerSending || !threadDraft.trim()}
                  onClick={() => void handleSteerSubmit()}
                >
                  <Icon icon={steerSending ? Loader2 : ArrowUp} size={14} className={steerSending ? "spin" : undefined} />
                  <span>{t(language, "drawer.steerSend")}</span>
                </Button>
              )}

              {activeStreamRunId ? (
                <AsyncButton
                  size="icon-sm"
                  type="button"
                  variant="destructive"
                  data-action="stop-ask"
                  data-testid="stop-ask-btn"
                  aria-label={t(language, "drawer.stopAsk")}
                  title={t(language, "drawer.stopAsk")}
                  onAction={stopActiveRun}
                >
                  <Icon icon={Square} size={14} />
                </AsyncButton>
              ) : !canSteer ? (
                <AsyncButton
                  size="icon-sm"
                  type="button"
                  variant="default"
                  data-action="run-ask"
                  data-testid="run-ask-btn"
                  aria-label={t(language, "drawer.sendAskAria")}
                  title={t(language, "drawer.sendAskAria")}
                  disabled={busy || attachmentUploading || !canSendComposer}
                  onAction={() => sendProjectThreadMessage({ focusedReqId: reqId || null })}
                >
                  <Icon icon={ArrowUp} size={14} />
                </AsyncButton>
              ) : null}
            </ComposerActionGroup>
          </ComposerActions>
        </Composer>
      </div>
    </div>
  );
}
