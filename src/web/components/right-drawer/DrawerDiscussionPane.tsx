import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowUp, Check, ChevronDown, ChevronRight, FileText, Loader2, MessageSquare, MoreHorizontal, Paperclip, Sparkles, Square, Trash2, X } from "lucide-react";
import { MAX_ATTACHMENTS_PER_ITEM, MAX_ATTACHMENT_TOTAL_BYTES, type AttachmentMeta, type DiscussionEntry, type RequirementDetail, type ThreadMessage } from "../../../core/types.ts";
import { describeClientErrorRef, t, type LocalizedError, type UiLanguage } from "../../i18n.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  ATTACHMENT_ACCEPT_ATTR,
  extractClipboardFiles,
  fallbackAttachmentThumb,
  formatAttachmentSize,
  validateIncomingAttachmentFiles,
} from "../../lib/attachments.ts";
import {
  adoptDiscussion,
  cancelRun,
  cancelThreadRunAction,
  deleteAnnotationAction,
  deleteProjectThreadAction,
  openRequirement,
  renameProjectThread,
  resolveAnnotationAction,
  runRefineFromDrawer,
  sendProjectThreadMessage,
  startNewProjectThread,
  steerRequirementRunAction,
  steerThreadRunAction,
  useActiveThreadId,
  useRequirementAskError,
  useRequirementsQuery,
  useThreadQuery,
  useThreadRunError,
} from "../../queries.ts";
import { api, threadAttachmentUrl } from "../../api.ts";
import { formatDateTime, formatDurationHuman } from "../../state.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { AttachmentGallery } from "../AttachmentGallery.tsx";
import { ChatConversation, ChatEmptyState, ChatMessage, useChatScroll } from "../chat/index.ts";
import { ConsoleMarkdown } from "../ConsoleMarkdown.tsx";
import { DiscussStreamCard } from "../DiscussStreamCard.tsx";
import { Icon } from "../Icon.tsx";
import { RunnerSelect } from "../Primitives.tsx";
import { ThreadActionList } from "../ThreadActionCard.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Composer, ComposerActionGroup, ComposerActions, ComposerHeader, ComposerInput } from "../ui/composer.tsx";
import { Input } from "../ui/input.tsx";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { ApprovalInlineList } from "./ApprovalInlineCard.tsx";
import { useDrawerStream, type DrawerRunIds } from "./streamHooks.ts";

const EMPTY_THREAD_ATTACHMENTS: AttachmentMeta[] = [];
const EMPTY_APPROVALS: never[] = [];

export function DrawerDiscussionPane({
  d,
  activeProjectId,
  projectReady,
  language,
  open,
  selected,
  pendingAnnotations,
  taskRunId: activeTaskRunId,
  askRunId: activeAskRunId,
  threadRunId: activeThreadRunId,
}: DrawerRunIds & {
  d: RequirementDetail | null;
  activeProjectId: string | null;
  projectReady: boolean;
  language: UiLanguage;
  open: boolean;
  selected: boolean;
  pendingAnnotations: DiscussionEntry[];
}) {
  const reqId = d?.state.id ?? "";
  const projKey = activeProjectId || "__local__";
  const busy = useUiStore((s) => s.busy);
  const setModal = useUiStore((s) => s.setModal);
  const setActiveThreadId = useUiStore((s) => s.setActiveThreadId);
  const triggerAnchorHighlight = useUiStore((s) => s.triggerAnchorHighlight);

  const threadDraft = useDraftStore((s) => s.threadDraftByProject[projKey] ?? "");
  const rawThreadAnchor = useDraftStore((s) => s.threadAnchorByProject[projKey] ?? null);
  const threadAttachments = useDraftStore(
    (s) => s.threadAttachmentsByProject[projKey] ?? EMPTY_THREAD_ATTACHMENTS,
  );
  const setThreadDraft = useDraftStore((s) => s.setThreadDraft);
  const setThreadAnchor = useDraftStore((s) => s.setThreadAnchor);
  const setThreadAttachments = useDraftStore((s) => s.setThreadAttachments);
  const consoleSteerDraft = useDraftStore((s) => s.consoleSteerDraftByReq[reqId] ?? "");
  const setConsoleSteerDraft = useDraftStore((s) => s.setConsoleSteerDraft);
  const setDiscussDraft = useDraftStore((s) => s.setDiscussDraft);
  const setDiscussAnchor = useDraftStore((s) => s.setDiscussAnchor);

  const activeAnchor =
    rawThreadAnchor && (!rawThreadAnchor.reqId || rawThreadAnchor.reqId === reqId)
      ? rawThreadAnchor.anchor
      : null;

  const { activeThreadId, threads } = useActiveThreadId(activeProjectId, projectReady);
  const { data: threadData } = useThreadQuery(activeProjectId, activeThreadId, projectReady && Boolean(activeThreadId));
  const thread = activeThreadId ? (threadData?.thread ?? null) : null;
  const { data: reqListData } = useRequirementsQuery(activeProjectId, "all", projectReady);
  const allRequirements = reqListData?.items ?? [];

  const lastThreadError = useThreadRunError(activeThreadId);
  const lastReqAskError = useRequirementAskError(d?.state.id ?? null);
  const activeError = lastThreadError ?? lastReqAskError;
  const setLastThreadError = useStreamStore((s) => s.setLastThreadError);
  const setLastAskError = useStreamStore((s) => s.setLastAskError);

  const activeStreamRunId = activeThreadRunId ?? activeAskRunId;
  const activeStreamRun = useDrawerStream(
    open && Boolean(activeStreamRunId),
    (s) => (activeStreamRunId ? s.activeRuns[activeStreamRunId] : undefined),
  );
  const streamPendingApprovals = useDrawerStream(
    open && Boolean(activeStreamRunId),
    (s) => (activeStreamRunId ? (s.pendingApprovalsByRun[activeStreamRunId] ?? EMPTY_APPROVALS) : EMPTY_APPROVALS),
  );
  const canSteerStream = Boolean(
    activeStreamRun?.capabilities && activeStreamRun.capabilities.steerMode !== "none",
  );
  const [steerSending, setSteerSending] = useState(false);

  const handleSteerActiveStream = async () => {
    const text = threadDraft.trim();
    if (!text || !activeStreamRunId || !canSteerStream || steerSending) return;
    setSteerSending(true);
    try {
      const res =
        activeThreadRunId && activeThreadId
          ? await steerThreadRunAction(activeThreadId, activeThreadRunId, text, activeProjectId)
          : activeAskRunId && reqId
            ? await steerRequirementRunAction(reqId, activeAskRunId, text, activeProjectId)
            : { ok: false };
      if (res.ok) {
        // 响应只清理提交时的原稿；等待期间的编辑必须完整保留。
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

  const stopActiveStream = () => {
    if (activeThreadRunId && activeThreadId) {
      return cancelThreadRunAction(activeThreadId, activeThreadRunId);
    }
    if (activeAskRunId && reqId) {
      return cancelRun(reqId, activeAskRunId);
    }
    return Promise.resolve();
  };

  const [queueOpen, setQueueOpen] = useState(true);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [attachmentUploading, setAttachmentUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<LocalizedError | null>(null);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const attachmentPreviewsRef = useRef<Record<string, string>>({});
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    setRenaming(false);
    setConfirmingDelete(false);
  }, [activeThreadId, activeProjectId]);

  // 仅保留仍待发送附件的本地预览 URL，发送/删除/切换项目后立即释放。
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

  const handleJumpAnchor = async (anchor: string, targetReqId?: string) => {
    if (targetReqId && targetReqId !== reqId) {
      await openRequirement(targetReqId);
    }
    triggerAnchorHighlight(anchor);
  };

  const messages: ThreadMessage[] = thread?.messages ?? [];
  const legacyItems = useMemo(() => {
    const pendingSet = new Set(pendingAnnotations.map((a) => a.id));
    return (d?.state.discussions ?? []).filter((item) => !pendingSet.has(item.id));
  }, [d?.state.discussions, pendingAnnotations]);

  const handleCopyReply = async (id: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedId(id);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedId(null), 1800);
  };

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
    if (incoming.length === 0 || attachmentUploading || busy) return;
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

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (activeStreamRunId) return;
    const files = extractClipboardFiles(event.clipboardData, language);
    if (files.length === 0) return;
    event.preventDefault();
    void addThreadAttachments(files);
  };

  const canSendComposer =
    !busy &&
    !attachmentUploading &&
    !activeStreamRunId &&
    (Boolean(threadDraft.trim()) || threadAttachments.length > 0);

  const stage = d?.state.stage;
  const isImplOrAccept = stage === "coding";
  const isReadonlyStage = stage === "done" || stage === "cancelled";

  const showComposerHeader = Boolean(
    d || activeAnchor || activeTaskRunId || threadAttachments.length > 0 || attachmentError,
  );

  const threadSelectOptions = useMemo(() => {
    const opts = threads.map((thr) => {
      const baseTitle = thr.title || t(language, "drawer.newThread");
      const reqTag = thr.relatedReqIds.length > 0 ? ` · ${thr.relatedReqIds.slice(0, 2).join(", ")}` : "";
      const pendingTag =
        thr.pendingActionCount > 0 ? ` (${t(language, "drawer.threadMetaPending", { count: thr.pendingActionCount })})` : "";
      return {
        value: thr.id,
        label: `${baseTitle}${reqTag}${pendingTag}`,
      };
    });
    if (activeThreadId === null) {
      return [{ value: "__new__", label: t(language, "drawer.newThreadLabel") }, ...opts];
    }
    return opts;
  }, [threads, activeThreadId, language]);

  return (
    <DrawerDiscussionConversation
      visible={projectReady && selected}
      open={open}
      language={language}
      threadKey={activeThreadId ?? "__new__"}
      askRunId={activeStreamRunId}
      lastAskErrorRunId={activeError?.runId}
      itemCount={messages.length + (activeStreamRunId ? 1 : 0) + (activeError ? 1 : 0)}
      header={
        projectReady && selected && (
          <>
            <div className="thread-bar" data-testid="thread-bar">
              <div className="thread-bar-select-wrap">
                {renaming && thread ? (
                  <form
                    className="flex w-full items-center gap-1"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const ok = await renameProjectThread(thread.id, renameValue, thread.revision);
                      if (ok) setRenaming(false);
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
                    <Button
                      size="icon-xs"
                      type="submit"
                      variant="default"
                      aria-label={t(language, "drawer.save")}
                      data-testid="thread-rename-save-btn"
                    >
                      <Icon icon={Check} size={14} />
                    </Button>
                    <Button
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                      aria-label={t(language, "common.cancel")}
                      onClick={() => setRenaming(false)}
                    >
                      <Icon icon={X} size={14} />
                    </Button>
                  </form>
                ) : confirmingDelete && thread ? (
                  <div className="flex w-full min-w-0 items-center justify-between gap-1.5 rounded-md border border-destructive/35 bg-destructive/5 px-2 py-1">
                    <span className="truncate text-xs text-foreground">
                      {t(language, "drawer.confirmDeleteThread")}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <AsyncButton
                        size="xs"
                        type="button"
                        variant="destructive"
                        className="h-6 px-2 text-xs"
                        data-testid="thread-delete-confirm-btn"
                        disabled={busy || Boolean(activeThreadRunId)}
                        onAction={async () => {
                          const ok = await deleteProjectThreadAction(thread.id);
                          if (ok) setConfirmingDelete(false);
                        }}
                      >
                        {t(language, "drawer.confirmDeleteBtn")}
                      </AsyncButton>
                      <Button
                        size="xs"
                        type="button"
                        variant="ghost"
                        className="h-6 px-2 text-xs"
                        data-testid="thread-delete-cancel-btn"
                        onClick={() => setConfirmingDelete(false)}
                      >
                        {t(language, "common.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <SimpleSelect
                    size="sm"
                    className="w-full min-w-0 text-xs"
                    data-testid="thread-select"
                    aria-label={t(language, "drawer.threadSelectAria")}
                    options={threadSelectOptions}
                    value={activeThreadId ?? "__new__"}
                    onValueChange={(next) => {
                      if (next === "__new__") {
                        startNewProjectThread();
                      } else {
                        setActiveThreadId(activeProjectId, next);
                      }
                    }}
                  />
                )}
              </div>
              <Button
                size="xs"
                type="button"
                variant="outline"
                className="h-7 shrink-0 px-2 text-xs"
                data-testid="new-thread-btn"
                title={t(language, "drawer.newThread")}
                onClick={() => startNewProjectThread()}
              >
                {t(language, "drawer.newThread")}
              </Button>
              {thread && !renaming && !confirmingDelete && (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                        data-testid="thread-menu-trigger"
                        aria-label={t(language, "drawer.threadMenuAria")}
                      />
                    }
                  >
                    <Icon icon={MoreHorizontal} size={14} />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem
                      nativeButton
                      onClick={() => {
                        setRenameValue(thread.title || "");
                        setConfirmingDelete(false);
                        setRenaming(true);
                      }}
                      render={<button type="button" data-testid="thread-rename-btn" />}
                    >
                      {t(language, "drawer.renameThread")}
                    </MenuItem>
                    <MenuItem
                      nativeButton
                      disabled={busy || Boolean(activeThreadRunId)}
                      onClick={() => {
                        setRenaming(false);
                        setConfirmingDelete(true);
                      }}
                      render={<button type="button" data-testid="thread-delete-btn" />}
                    >
                      {t(language, "drawer.deleteThread")}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              )}
            </div>

            {d && pendingAnnotations.length > 0 && (
              <Collapsible
                open={queueOpen}
                onOpenChange={setQueueOpen}
                className="annot-queue"
                data-testid="pending-annotations"
              >
                <div className="annot-queue-head">
                  <CollapsibleTrigger className="annot-queue-toggle">
                    <Icon icon={queueOpen ? ChevronDown : ChevronRight} size={14} />
                    <strong>{t(language, "drawer.pending", { count: pendingAnnotations.length })}</strong>
                  </CollapsibleTrigger>
                  <div className="annot-queue-actions">
                    {!isReadonlyStage && (
                      <AsyncButton
                        size="xs"
                        type="button"
                        variant="default"
                        data-testid="submit-pending-annotations-btn"
                        disabled={busy || Boolean(activeTaskRunId)}
                        onAction={() => runRefineFromDrawer(d.state.id, { annotationsOnly: true })}
                      >
                        {t(language, isImplOrAccept ? "drawer.pendingSubmitCode" : "drawer.pendingSubmit", {
                          count: pendingAnnotations.length,
                        })}
                      </AsyncButton>
                    )}
                  </div>
                </div>
                <CollapsiblePanel>
                  <ScrollArea className="max-h-36 h-auto" overscrollContain scrollbarGutter>
                  <div className="annot-queue-list">
                    {pendingAnnotations.map((a) => (
                      <div key={a.id} className="annot-chip" data-testid={`pending-annotation-${a.id}`}>
                        <div className="annot-chip-main">
                          {a.anchor && (
                            <button
                              type="button"
                              className="discuss-anchor-pill"
                              data-testid="anchor-jump-btn"
                              title={t(language, "drawer.jumpToAnchor", { anchor: a.anchor })}
                              onClick={() => triggerAnchorHighlight(a.anchor!)}
                            >
                              <span>{a.anchor}</span>
                            </button>
                          )}
                          <div className="annot-chip-text">{a.message}</div>
                        </div>
                        <div className="annot-chip-actions">
                          <Button
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                            data-testid={`resolve-annotation-${a.id}`}
                            title={t(language, "drawer.resolveAnnotation")}
                            aria-label={t(language, "drawer.resolveAnnotation")}
                            disabled={busy}
                            onClick={() => void resolveAnnotationAction(d.state.id, [a.id], true)}
                          >
                            <Icon icon={Check} size={14} />
                          </Button>
                          <Button
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                            data-testid={`delete-annotation-${a.id}`}
                            title={t(language, "drawer.removeAnnotation")}
                            aria-label={t(language, "drawer.removeAnnotation")}
                            disabled={busy}
                            onClick={() => void deleteAnnotationAction(d.state.id, a.id)}
                          >
                            <Icon icon={Trash2} size={14} />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                  </ScrollArea>
                </CollapsiblePanel>
              </Collapsible>
            )}
            <ApprovalInlineList items={streamPendingApprovals} language={language} />
          </>
        )
      }
      composer={
        projectReady && selected && (
          <div className="shrink-0 pt-1">
            {consoleSteerDraft && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="mb-2"
                data-testid="restore-console-steer-draft"
                onClick={() => {
                  const restored = threadDraft ? `${threadDraft}\n\n${consoleSteerDraft}` : consoleSteerDraft;
                  setThreadDraft(activeProjectId, restored);
                  setDiscussDraft(reqId, restored);
                  setConsoleSteerDraft(reqId, "");
                }}
              >
                {t(language, "drawer.restoreSteerDraft")}
              </Button>
            )}
            <Composer
              allowEmpty
              value={threadDraft}
              className={dragOver ? "composer-drag-over" : undefined}
              data-drag-over={dragOver ? "" : undefined}
              onValueChange={(val) => {
                setThreadDraft(activeProjectId, val);
                if (reqId) setDiscussDraft(reqId, val);
              }}
              onDragEnter={(event) => {
                if (!Array.from(event.dataTransfer.types).includes("Files")) return;
                event.preventDefault();
                dragDepthRef.current += 1;
                setDragOver(true);
              }}
              onDragOver={(event) => {
                if (!Array.from(event.dataTransfer.types).includes("Files")) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
                setDragOver(true);
              }}
              onDragLeave={(event) => {
                if (!Array.from(event.dataTransfer.types).includes("Files")) return;
                dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                if (dragDepthRef.current === 0) setDragOver(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                dragDepthRef.current = 0;
                setDragOver(false);
                if (activeStreamRunId) return;
                void addThreadAttachments(Array.from(event.dataTransfer.files ?? []));
              }}
              onSubmit={() => {
                if (activeStreamRunId) {
                  if (canSteerStream && !steerSending && threadDraft.trim()) {
                    void handleSteerActiveStream();
                  }
                  return;
                }
                if (canSendComposer) {
                  void sendProjectThreadMessage({ focusedReqId: reqId || null });
                }
              }}
            >
              {showComposerHeader && (
                <ComposerHeader>
                  {threadAttachments.length > 0 && (
                    <div className="composer-attachment-chips" data-testid="composer-attachment-list">
                      {threadAttachments.map((meta) => (
                        <span
                          className="composer-attachment-chip"
                          data-testid="composer-attachment-chip"
                          key={meta.id}
                          title={meta.name}
                        >
                          {meta.mimeType.startsWith("image/") ? (
                            <img
                              className="composer-attachment-thumb"
                              src={attachmentPreviews[meta.id] ?? fallbackAttachmentThumb(meta)}
                              alt={meta.name}
                            />
                          ) : (
                            <span className="composer-attachment-icon">
                              <Icon icon={FileText} size={14} />
                            </span>
                          )}
                          <span className="composer-attachment-name">{meta.name}</span>
                          <span className="composer-attachment-size">
                            {formatAttachmentSize(meta.size)}
                          </span>
                          <Button
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                            className="composer-attachment-remove"
                            data-testid="composer-attachment-remove"
                            aria-label={t(language, "attachment.removeAria", { name: meta.name })}
                            onClick={() => removeThreadAttachment(meta.id)}
                          >
                            <Icon icon={X} size={14} />
                          </Button>
                        </span>
                      ))}
                    </div>
                  )}
                  {attachmentError && (
                    <Alert variant="error" className="text-xs" data-testid="composer-attachment-error">
                      <AlertDescription className="flex w-full items-start justify-between gap-2 text-foreground">
                        <span>{attachmentError.key ? t(language, attachmentError.key, attachmentError.params) : attachmentError.text}</span>
                        <Button
                          size="icon-xs"
                          type="button"
                          variant="ghost"
                          aria-label={t(language, "drawer.dismissError")}
                          onClick={() => setAttachmentError(null)}
                        >
                          <Icon icon={X} size={14} />
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}
                  {d && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="composer-focus-chip" data-testid="composer-focus-chip">
                        {t(language, "drawer.focusChip", { id: d.state.id })}
                      </span>
                      {isReadonlyStage && (
                        <span className="text-xs leading-snug text-muted-foreground">
                          {t(language, "drawer.readonlyHint")}
                        </span>
                      )}
                    </div>
                  )}
                  {activeAnchor && (
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        className="discuss-anchor-pill"
                        title={t(language, "drawer.jumpToAnchor", { anchor: activeAnchor })}
                        onClick={() => triggerAnchorHighlight(activeAnchor)}
                      >
                        <span>{activeAnchor}</span>
                      </button>
                      <Button
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                        aria-label={t(language, "drawer.clearAnchor")}
                        onClick={() => {
                          setThreadAnchor(activeProjectId, null);
                          if (reqId) setDiscussAnchor(reqId, null);
                        }}
                      >
                        <Icon icon={X} size={14} />
                      </Button>
                    </div>
                  )}
                  {activeTaskRunId && (
                    <div className="text-xs leading-snug text-muted-foreground" data-testid="drawer-run-lock-hint">
                      {t(language, "drawer.refineLockHint")}
                    </div>
                  )}
                </ComposerHeader>
              )}

              <ComposerInput
                id="discuss-input"
                data-testid="discuss-input"
                onPaste={handleComposerPaste}
                placeholder={t(
                  language,
                  activeStreamRunId && canSteerStream
                    ? "drawer.steerComposerPlaceholder"
                    : !d
                      ? "drawer.placeholderProject"
                      : isImplOrAccept
                        ? "drawer.placeholderFix"
                        : "drawer.placeholder",
                )}
              />

              <ComposerActions>
                <ComposerActionGroup>
                  <RunnerSelect
                    stageAction="ask"
                    testId="drawer-runner-select"
                    tier={d?.state.tier ?? "standard"}
                    compact
                    popoverSide="top"
                    popoverAlign="start"
                  />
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
                    disabled={busy || attachmentUploading || Boolean(activeStreamRunId)}
                    onClick={() => attachmentInputRef.current?.click()}
                  >
                    <Icon icon={attachmentUploading ? Loader2 : Paperclip} size={14} className={attachmentUploading ? "spin" : undefined} />
                  </Button>
                </ComposerActionGroup>

                <ComposerActionGroup align="end">
                  {d && (
                    <AsyncButton
                      size="sm"
                      type="button"
                      variant="outline"
                      data-action="run-refine"
                      data-testid="run-refine-btn"
                      disabled={busy || Boolean(activeTaskRunId) || isReadonlyStage}
                      title={t(language, isImplOrAccept ? "drawer.refineCodeBtnTitle" : "drawer.refineBtnTitle")}
                      onAction={() => runRefineFromDrawer(d.state.id)}
                    >
                      {t(language, isImplOrAccept ? "drawer.refineCodeShort" : "drawer.refineShort")}
                    </AsyncButton>
                  )}
                  {activeStreamRunId ? (
                    <>
                      {canSteerStream && (
                        <Button
                          size="sm"
                          type="button"
                          variant="default"
                          data-action="steer-ask"
                          data-testid="steer-ask-btn"
                          aria-label={t(language, "drawer.steerSendAria")}
                          title={t(language, "drawer.steerSendAria")}
                          disabled={steerSending || !threadDraft.trim()}
                          onClick={() => void handleSteerActiveStream()}
                        >
                          <Icon
                            icon={steerSending ? Loader2 : ArrowUp}
                            size={14}
                            className={steerSending ? "spin" : undefined}
                          />
                          <span>{t(language, "drawer.steerSend")}</span>
                        </Button>
                      )}
                      <AsyncButton
                        size="icon-sm"
                        type="button"
                        variant="destructive"
                        data-action="stop-ask"
                        data-testid="stop-ask-btn"
                        aria-label={t(language, "drawer.stopAsk")}
                        title={t(language, "drawer.stopAsk")}
                        onAction={stopActiveStream}
                      >
                        <Icon icon={Square} size={14} />
                      </AsyncButton>
                    </>
                  ) : (
                    <AsyncButton
                      size="icon-sm"
                      type="button"
                      variant="default"
                      data-action="run-ask"
                      data-testid="run-ask-btn"
                      aria-label={t(language, "drawer.sendAskAria")}
                      title={t(language, "drawer.sendAskAria")}
                      disabled={busy || attachmentUploading || Boolean(activeStreamRunId) || !canSendComposer}
                      onAction={() => sendProjectThreadMessage({ focusedReqId: reqId || null })}
                    >
                      <Icon icon={ArrowUp} size={14} />
                    </AsyncButton>
                  )}
                </ComposerActionGroup>
              </ComposerActions>
            </Composer>
          </div>
        )
      }
    >
      {projectReady && selected && (
        <>
          {d && legacyItems.length > 0 && (
            <Collapsible
              open={legacyOpen}
              onOpenChange={setLegacyOpen}
              className="rounded-xl border border-dashed border-border bg-muted/30 overflow-hidden"
              data-testid="legacy-req-discussions"
            >
              <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
                <Icon icon={legacyOpen ? ChevronDown : ChevronRight} size={14} />
                <span>{t(language, "drawer.legacyReqHistory", { count: legacyItems.length })}</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="flex flex-col gap-2 border-t border-dashed border-border px-2.5 py-2 text-xs">
                  {legacyItems.map((old) => (
                    <div key={old.id} className="flex flex-col gap-1 border-b border-border/60 pb-1.5 last:border-0 last:pb-0">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="flex items-center gap-1.5">
                          <span>{old.actor === "human" ? t(language, "drawer.me") : `${old.harness ?? "Agent"}${old.model ? ` · ${old.model}` : ""}`}</span>
                          {old.kind === "steer" && (
                            <Badge variant="info" size="sm" data-testid="req-discussion-steer-badge">
                              {t(language, "drawer.steerBadge")}
                            </Badge>
                          )}
                        </span>
                        <span>{formatDateTime(old.at, language)}</span>
                      </div>
                      <ConsoleMarkdown text={old.message} language={language} />
                    </div>
                  ))}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          )}

          {messages.length === 0 && !activeStreamRunId && !activeError ? (
            <ChatEmptyState
              icon={<Icon icon={MessageSquare} size={16} />}
              title={t(language, "drawer.tab.discuss")}
              description={t(language, d ? "drawer.discussEmpty" : "drawer.projectDiscussEmpty")}
            />
          ) : (
            messages.map((item, idx) => {
              const prevItem = idx > 0 ? messages[idx - 1] : undefined;
              const grouped = Boolean(prevItem && prevItem.actor === item.actor && item.actor === "human");

              if (item.actor === "human") {
                return (
                  <ChatMessage
                    key={item.id}
                    side="outgoing"
                    grouped={grouped}
                    bubbleProps={{ variant: "default" }}
                    footer={
                      <span className="flex items-center gap-1.5">
                        <span>{t(language, "drawer.me")}</span>
                        <span>·</span>
                        <span>{formatDateTime(item.at, language)}</span>
                      </span>
                    }
                  >
                    <div className="flex flex-col gap-1.5">
                      {(item.source === "steer" || item.focusedReqId || item.anchor) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.source === "steer" && (
                            <Badge variant="info" size="sm" data-testid="thread-message-steer-badge">
                              {t(language, "drawer.steerBadge")}
                            </Badge>
                          )}
                          {item.focusedReqId && (
                            <Badge variant="secondary" size="sm">
                              {item.focusedReqId}
                            </Badge>
                          )}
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
              return (
                <ChatMessage
                  key={item.id}
                  side="incoming"
                  data-testid="discuss-agent-msg"
                  avatar={
                    <span
                      className="inline-flex size-7 items-center justify-center rounded-full border border-border bg-muted/60 text-primary"
                      aria-hidden="true"
                    >
                      <Icon icon={Sparkles} size={14} />
                    </span>
                  }
                  author={
                    <div className="flex w-full items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">
                          {item.harness ?? "Agent"}
                          {item.model ? ` · ${item.model}` : ""}
                        </span>
                      </div>
                      <span className="shrink-0 text-xs font-normal text-muted-foreground">
                        {formatDateTime(item.at, language)}
                      </span>
                    </div>
                  }
                  bubbleProps={{ variant: "plain", className: "w-full" }}
                  footer={
                    <div className="flex w-full flex-col gap-1.5 pt-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          size="xs"
                          type="button"
                          variant="ghost"
                          className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                          data-testid="copy-discussion-btn"
                          onClick={() => void handleCopyReply(item.id, item.message)}
                        >
                          {t(language, isCopied ? "drawer.copied" : "drawer.copyReply")}
                        </Button>
                        {d && !isReadonlyStage && (
                          <>
                            <Button
                              size="xs"
                              type="button"
                              variant="ghost"
                              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                              data-testid="discussion-to-annotation-btn"
                              onClick={() =>
                                setModal({
                                  kind: "annotate_anchor",
                                  anchor: item.anchor || "design.md",
                                  message: item.message.slice(0, 600),
                                  mode: "refine",
                                })
                              }
                            >
                              {t(language, "drawer.toAnnotation")}
                            </Button>
                            <AsyncButton
                              size="xs"
                              type="button"
                              variant="ghost"
                              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                              data-testid="adopt-discussion-btn"
                              disabled={Boolean(activeTaskRunId)}
                              onAction={() => adoptDiscussion(d.state.id, item.id, item.message)}
                            >
                              {t(language, isImplOrAccept ? "drawer.adoptFix" : "drawer.adopt")}
                            </AsyncButton>
                          </>
                        )}
                      </div>
                      {(item.durationMs !== undefined ||
                        (item.toolCallsCount !== undefined && item.toolCallsCount > 0) ||
                        item.handoffMode) && (
                        <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground">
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
                          {item.handoffMode === "native_resume" && (
                            <span>{t(language, "drawer.replyMetaResumed")}</span>
                          )}
                          {(item.handoffMode === "first_run" || item.handoffMode === "fresh_handoff") && (
                            <span>{t(language, "drawer.replyMetaFresh")}</span>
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
                      title={t(language, "drawer.jumpToAnchor", { anchor: item.anchor })}
                      onClick={() => void handleJumpAnchor(item.anchor!, item.focusedReqId)}
                    >
                      <span>{item.anchor}</span>
                    </button>
                  )}
                  {item.message.trim() && (
                    <div className="discuss-ai-body">
                      <ConsoleMarkdown text={item.message} language={language} />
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
                          focusedReqId: reqId || null,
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
        </>
      )}
    </DrawerDiscussionConversation>
  );
}

function DrawerDiscussionConversation({
  visible,
  open,
  language,
  threadKey,
  askRunId,
  lastAskErrorRunId,
  itemCount,
  header,
  composer,
  children,
}: {
  visible: boolean;
  open: boolean;
  language: UiLanguage;
  threadKey: string;
  askRunId: string | null;
  lastAskErrorRunId?: string;
  itemCount: number;
  header: ReactNode;
  composer: ReactNode;
  children: ReactNode;
}) {
  const active = visible && open;
  const streaming = active && Boolean(askRunId);
  const activeAskRun = useDrawerStream(streaming, (s) => askRunId ? s.activeRuns[askRunId] : undefined);
  const rawLog = useDrawerStream(streaming, (s) => askRunId ? s.liveRunLogs[askRunId] ?? "" : "");
  const traceEvents = useDrawerStream(streaming, (s) => askRunId ? s.runTraces[askRunId]?.events : undefined);
  const liveDelta = useDrawerStream(streaming, (s) => askRunId ? s.liveStreamDeltas[askRunId] : undefined);
  const scroll = useChatScroll({
    active,
    itemCount,
    layoutKey: `${threadKey}:${askRunId ?? ""}:${traceEvents?.length ?? 0}:${liveDelta?.text.length ?? 0}:${liveDelta?.thinking.length ?? 0}:${rawLog.length}:${lastAskErrorRunId ?? ""}`,
  });
  const { resetScroll } = scroll;
  useEffect(() => {
    resetScroll(true);
  }, [threadKey, resetScroll]);

  if (!visible) return null;
  return (
    <div className="drawer-body discuss-pane-layout" data-testid="discuss-pane">
      {header}
      <ChatConversation
        scroll={scroll}
        label={t(language, "drawer.tab.discuss")}
        jumpLabel={t(language, "drawer.jumpBottom")}
        viewportTestId="discuss-thread"
        jumpTestId="discuss-jump-bottom-btn"
      >
        {children}
        {activeAskRun?.status === "running" && (
          <DiscussStreamCard
            run={activeAskRun}
            traceEvents={traceEvents}
            liveDelta={liveDelta}
            rawLog={rawLog}
            language={language}
          />
        )}
      </ChatConversation>
      {composer}
    </div>
  );
}
