import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  ProjectThread,
  RequirementDetail,
  RequirementTier,
  Stage,
  ThreadActionPayload,
  ThreadActionProposal,
  ThreadSummary,
} from "../../core/types.ts";
import { api, ApiClientError, type HubStateResponse, type ProjectInfoResponse } from "../api.ts";
import { activeRunnerChoice, getModelEffortCapability, getPendingRefineAnnotations } from "../state.ts";
import { resolveRunnerOverride, useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys, resolveRunScope, runBusy } from "./client.ts";
import { resolveEffectiveRouting } from "./hub.ts";
import { triggerActiveRun } from "./requirements.ts";
import { findActiveProjectThreadRun, guardRequirementRunLock } from "./runs.ts";

export function useThreadsQuery(activeProjectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.threads(activeProjectId),
    queryFn: ({ signal, queryKey: [, projectId] }) => api.listThreads(projectId, undefined, signal),
    enabled,
  });
}

export function useThreadQuery(activeProjectId: string | null, threadId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.thread(activeProjectId, threadId),
    queryFn: ({ signal, queryKey: [, projectId, tid] }) => api.getThread(projectId, tid!, signal),
    enabled: Boolean(threadId) && enabled,
  });
}

export function useActiveThreadId(
  activeProjectId: string | null,
  enabled: boolean,
  requirementId?: string | null,
): {
  activeThreadId: string | null;
  threads: ThreadSummary[];
  isLoading: boolean;
} {
  const projectKey = activeProjectId || "__local__";
  const reqScopeKey = requirementId ? `${projectKey}::${requirementId}` : null;
  const selectedProjectThread = useUiStore((s) => s.activeThreadIdByProject[projectKey]);
  const selectedReqThread = useUiStore((s) => (reqScopeKey ? s.activeThreadIdByRequirement[reqScopeKey] : undefined));
  const selected = requirementId ? selectedReqThread : selectedProjectThread;
  const { data, isLoading } = useThreadsQuery(activeProjectId, enabled);
  const allThreads = data?.threads ?? [];
  const threads = useMemo(
    () =>
      requirementId
        ? allThreads.filter((t) => t.requirementId === requirementId)
        : allThreads.filter((t) => !t.requirementId),
    [allThreads, requirementId],
  );

  const activeThreadId = useMemo(() => {
    if (selected === null) return null;
    if (typeof selected === "string") {
      if (!data) return selected;
      if (threads.some((t) => t.id === selected)) return selected;
      const cachedThread = queryClient.getQueryData<{ thread: ProjectThread }>(
        queryKeys.thread(activeProjectId, selected),
      );
      if (
        cachedThread?.thread &&
        (requirementId
          ? cachedThread.thread.requirementId === requirementId
          : !cachedThread.thread.requirementId)
      ) {
        return selected;
      }
    }
    return threads[0]?.id ?? null;
  }, [selected, data, threads, activeProjectId, requirementId]);

  return { activeThreadId, threads, isLoading };
}

function resolveCurrentThreadIdForProject(projectId: string | null): string | null {
  const ui = useUiStore.getState();
  const projectKey = projectId || "__local__";
  const explicit = ui.activeThreadIdByProject[projectKey];
  if (explicit === null) return null;
  const cached = queryClient.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId));
  const projectThreads = (cached?.threads ?? []).filter((t) => !t.requirementId);
  if (typeof explicit === "string") {
    if (!cached || projectThreads.some((t) => t.id === explicit)) return explicit;
    const cachedThread = queryClient.getQueryData<{ thread: ProjectThread }>(queryKeys.thread(projectId, explicit));
    if (cachedThread?.thread && !cachedThread.thread.requirementId) return explicit;
  }
  return projectThreads[0]?.id ?? null;
}

function resolveCurrentThreadIdForRequirement(projectId: string | null, requirementId: string): string | null {
  const ui = useUiStore.getState();
  const projectKey = projectId || "__local__";
  const explicit = ui.activeThreadIdByRequirement[`${projectKey}::${requirementId}`];
  if (explicit === null) return null;
  const cached = queryClient.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(projectId));
  const reqThreads = (cached?.threads ?? []).filter((t) => t.requirementId === requirementId);
  if (typeof explicit === "string") {
    if (!cached || reqThreads.some((t) => t.id === explicit)) return explicit;
    const cachedThread = queryClient.getQueryData<{ thread: ProjectThread }>(queryKeys.thread(projectId, explicit));
    if (cachedThread?.thread && cachedThread.thread.requirementId === requirementId) return explicit;
  }
  return reqThreads[0]?.id ?? null;
}

export function startNewProjectThread(): void {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  ui.setMainView("workspace");
  ui.setSelectedId(null);
  ui.setSuppressDefaultSelection(true);
  ui.setThreadFocusMode(true);
  ui.setActiveThreadId(scope.projectId, null);
}

export function startNewRequirementThread(requirementId: string): void {
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  ui.setActiveThreadIdForRequirement(scope.projectId, requirementId, null);
}

export async function cancelThreadRunAction(threadId: string, runId: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  try {
    await api.cancelThreadRun(threadId, runId, requestProjectId);
    ui.showToastKey("toast.cancelled");
  } catch (err) {
    ui.showToastError(err);
  }
}

export async function steerThreadRunAction(
  threadId: string,
  runId: string,
  text: string,
  projectId?: string | null,
): Promise<{ ok: boolean }> {
  const clean = text.trim();
  if (!threadId || !runId || !clean) return { ok: false };
  const requestProjectId = projectId !== undefined ? projectId : useUiStore.getState().activeProjectId;
  try {
    await api.steerThreadRun(threadId, runId, clean, requestProjectId);
    return { ok: true };
  } catch (err) {
    useUiStore.getState().showToastError(err);
    return { ok: false };
  }
}

export async function renameProjectThread(
  threadId: string,
  title: string,
  expectedRevision?: number,
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const clean = title.trim();
  if (!clean) return false;
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const res = await runBusy(() => api.updateThread(threadId, { title: clean, expectedRevision }, requestProjectId));
  if (!res) return false;

  ui.showToastKey("drawer.threadRenamed");
  return true;
}

export async function deleteProjectThreadAction(threadId: string): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const res = await runBusy(() => api.deleteThread(threadId, requestProjectId));
  if (!res) return false;
  const cached = queryClient.getQueryData<{ threads: ThreadSummary[] }>(queryKeys.threads(scope.projectId));
  const deletedMeta = cached?.threads.find((t) => t.id === threadId);
  const cachedThread = queryClient.getQueryData<{ thread: ProjectThread }>(queryKeys.thread(scope.projectId, threadId));
  const boundReqId = deletedMeta?.requirementId ?? cachedThread?.thread?.requirementId;
  if (boundReqId) {
    const nextId =
      cached?.threads.find((t) => t.id !== threadId && t.requirementId === boundReqId)?.id ?? null;
    ui.setActiveThreadIdForRequirement(scope.projectId, boundReqId, nextId);
  } else {
    const nextId = cached?.threads.find((t) => t.id !== threadId && !t.requirementId)?.id ?? null;
    ui.setActiveThreadId(scope.projectId, nextId);
  }
  queryClient.removeQueries({ queryKey: queryKeys.thread(scope.projectId, threadId) });

  ui.showToastKey("drawer.threadDeleted");
  return true;
}

export async function sendProjectThreadMessage(opts?: {
  message?: string;
  focusedReqId?: string | null;
  referencedReqIds?: string[];
  anchor?: string;
  forceFreshSession?: boolean;
  threadId?: string | null;
  attachmentIds?: string[];
}): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const draft = useDraftStore.getState();
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const projectKey = scope.projectId || "__local__";
  const focusedReqId = (opts?.focusedReqId !== undefined ? opts.focusedReqId : ui.selectedId) || undefined;
  const isDraftSend = opts?.message === undefined && opts?.attachmentIds === undefined;

  const rawDraft =
    opts?.message ??
    ((draft.threadDraftByProject[projectKey] ?? "").trim()
      ? draft.threadDraftByProject[projectKey]
      : focusedReqId
        ? draft.discussDraftByReq[focusedReqId] ?? ""
        : "");
  const msg = (rawDraft ?? "").trim();
  const attachmentIds = isDraftSend
    ? (draft.threadAttachmentsByProject[projectKey] ?? []).map((meta) => meta.id)
    : (opts?.attachmentIds ?? []);
  if (!msg && attachmentIds.length === 0) {
    ui.showToastKey("toast.needQuestion", undefined, true);
    return false;
  }

  let targetThreadId =
    opts?.threadId !== undefined
      ? opts.threadId
      : focusedReqId
        ? resolveCurrentThreadIdForRequirement(scope.projectId, focusedReqId)
        : resolveCurrentThreadIdForProject(scope.projectId);

  if (targetThreadId && findActiveProjectThreadRun(targetThreadId, scope.projectId)) {
    ui.showToastKey("toast.askRunning", undefined, true);
    return false;
  }

  // 即将新建话题时先把当前作用域固定为“新对话”草稿，避免线程列表稍后返回时
  // useActiveThreadId 回落到最近话题，短暂闪现旧会话历史再被新话题替换。
  if (!targetThreadId) {
    if (focusedReqId) {
      ui.setActiveThreadIdForRequirement(scope.projectId, focusedReqId, null);
    } else {
      ui.setActiveThreadId(scope.projectId, null);
    }
  }

  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const override = resolveRunnerOverride(draft.runnerOverrides, "ask");
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const cachedReq = focusedReqId
    ? queryClient.getQueryData<{ detail?: RequirementDetail }>(queryKeys.requirement(scope.projectId, focusedReqId))
    : undefined;
  const reqTier: RequirementTier = cachedReq?.detail?.state.tier ?? "standard";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    "ask",
    selectedEffort,
    reqTier,
  );
  const effortCap = getModelEffortCapability(hub?.harnesses ?? [], choice.harness, choice.model);
  const effectiveEffort =
    effortCap.mode === "configurable"
      ? choice.effort && effortCap.efforts.includes(choice.effort)
        ? choice.effort
        : undefined
      : undefined;

  const anchorObj = draft.threadAnchorByProject[projectKey];
  const anchor =
    opts?.anchor ??
    (anchorObj && (!anchorObj.reqId || anchorObj.reqId === focusedReqId) ? anchorObj.anchor : undefined) ??
    (focusedReqId ? draft.discussAnchorByReq[focusedReqId] ?? undefined : undefined);

  let requestStartedAt = 0;
  const res = await runBusy(async () => {
    if (!targetThreadId) {
      const created = await api.createThread(
        focusedReqId ? { requirementId: focusedReqId } : {},
        scope.projectId,
      );
      targetThreadId = created.thread.id;
      if (focusedReqId) {
        ui.setActiveThreadIdForRequirement(scope.projectId, focusedReqId, targetThreadId);
      } else {
        ui.setActiveThreadId(scope.projectId, targetThreadId);
      }
    }
    if (findActiveProjectThreadRun(targetThreadId, scope.projectId)) {
      ui.showToastKey("toast.askRunning", undefined, true);
      return null;
    }
    requestStartedAt = Date.now();
    return api.sendThreadMessage(targetThreadId, {
      message: msg,
      focusedReqId,
      ...(opts?.referencedReqIds && opts.referencedReqIds.length > 0
        ? { referencedReqIds: opts.referencedReqIds }
        : {}),
      anchor,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      harness: selectedRunnerKey ? choice.harness : undefined,
      model: selectedRunnerKey ? choice.model : undefined,
      reasoningEffort: effectiveEffort,
      ...(opts?.forceFreshSession ? { forceFreshSession: true } : {}),
    }, scope.projectId);
  });

  if (!res || !targetThreadId) return false;
  const resolvedThreadId = targetThreadId;
  const stream = useStreamStore.getState();
  stream.setRunStarted(
    {
      ...res.run,
      requirementId: "",
      threadId: resolvedThreadId,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      ...(res.capabilities ? { capabilities: res.capabilities } : {}),
    },
    requestStartedAt,
  );
  stream.recordAskPrompt(res.run.id, {
    reqId: focusedReqId ?? "",
    threadId: resolvedThreadId,
    message: msg,
    anchor,
    forceFreshSession: opts?.forceFreshSession,
    ...(scope.projectId ? { projectId: scope.projectId } : {}),
    ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
  });

  if (!opts?.message && useUiStore.getState().activeProjectId === scope.projectId && useDraftStore.getState().threadDraftByProject[projectKey] === draft.threadDraftByProject[projectKey]) {
    draft.setThreadDraft(scope.projectId, "");
    draft.setThreadAnchor(scope.projectId, null);
    if (focusedReqId) {
      draft.setDiscussDraft(focusedReqId, "");
      draft.setDiscussAnchor(focusedReqId, null);
    }
  }
  if (isDraftSend && useUiStore.getState().activeProjectId === scope.projectId && attachmentIds.length > 0) {
    const sentIds = new Set(attachmentIds);
    draft.setThreadAttachments(scope.projectId, (prev) => prev.filter((meta) => !sentIds.has(meta.id)));
  }

  return true;
}

export async function applyThreadActionAction(
  threadId: string,
  actionId: string,
  input: {
    messageId: string;
    payload?: ThreadActionPayload;
    startDesign?: boolean;
    confirmInvalidateApproval?: boolean;
  },
): Promise<{
  ok: boolean;
  confirmInvalidateApprovalRequired?: boolean;
  requirementId?: string;
  action?: ThreadActionProposal;
}> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  if (ui.busy) return { ok: false };
  ui.setBusy(true);
  try {
    const requestStartedAt = Date.now();
    const res = await api.applyThreadAction(threadId, actionId, input, requestProjectId);
    if (res.designRun && res.action.result?.requirementId) {
      useStreamStore.getState().setRunStarted(
        {
          ...res.designRun,
          requirementId: res.action.result.requirementId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
        },
        requestStartedAt,
      );
    }
    if (res.designStartError) {
      ui.showToast(res.designStartError, true);
    } else if (res.action.result?.warning) {
      ui.showToast(res.action.result.warning);
    } else {
      ui.showToastKey("threadAction.appliedToast");
    }

    return { ok: true, requirementId: res.action.result?.requirementId, action: res.action };
  } catch (err) {
    if (err instanceof ApiClientError && err.details?.confirmInvalidateApprovalRequired) {
      return {
        ok: false,
        confirmInvalidateApprovalRequired: true,
        requirementId:
          typeof err.details.requirementId === "string" ? err.details.requirementId : undefined,
      };
    }
    if (err instanceof ApiClientError && err.code === "revision_conflict") {
      ui.showToastKey("toast.revisionConflict", undefined, true);

      return { ok: false };
    }
    ui.showToastError(err);
    return { ok: false };
  } finally {
    useUiStore.getState().setBusy(false);
  }
}

export async function applyThreadActionsBatchAction(
  threadId: string,
  input: {
    messageId: string;
    items: Array<{
      actionId: string;
      payload?: ThreadActionPayload;
      startDesign?: boolean;
      confirmInvalidateApproval?: boolean;
    }>;
  },
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const requestStartedAt = Date.now();
  const res = await runBusy(() => api.applyThreadActionsBatch(threadId, input, requestProjectId));
  if (!res) return false;
  const stream = useStreamStore.getState();
  for (const item of res.results) {
    if (item.ok && item.designRun && item.action?.result?.requirementId) {
      stream.setRunStarted(
        {
          ...item.designRun,
          requirementId: item.action.result.requirementId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
        },
        requestStartedAt,
      );
    }
  }
  const okCount = res.results.filter((r) => r.ok).length;
  const failCount = res.results.length - okCount;
  for (const item of res.results) {
    if (item.designStartError) ui.showToast(item.designStartError, true);
  }
  if (failCount > 0) {
    const firstErr = res.results.find((r) => !r.ok)?.error?.message ?? "";
    ui.showToastKey("threadAction.batchPartialToast", { ok: okCount, fail: failCount, error: firstErr }, true);
  } else {
    ui.showToastKey("threadAction.batchAppliedToast", { count: okCount });
  }

  return okCount > 0;
}

export async function dismissThreadActionAction(
  threadId: string,
  actionId: string,
  messageId: string,
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const scope = resolveRunScope();
  const res = await runBusy(() => api.dismissThreadAction(threadId, actionId, { messageId }, requestProjectId));
  if (!res) return false;

  return true;
}

export async function convertUpdateSpecToAnnotationAction(
  threadId: string,
  actionId: string,
  messageId: string,
  reqId: string,
  specText: string,
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const maxSpecSnippetChars = 28_000;
  const trimmedSpec = specText.trim();
  const boundedSpec =
    trimmedSpec.length > maxSpecSnippetChars
      ? `${trimmedSpec.slice(0, maxSpecSnippetChars)}\n\n…（规范内容已截断）`
      : trimmedSpec;
  const res = await runBusy(() =>
    api.addDiscussion(reqId, {
      mode: "refine",
      kind: "annotation",
      anchor: "spec.md",
      message: `建议更新需求规范：\n${boundedSpec}`,
    }, requestProjectId),
  );
  if (!res) return false;
  await dismissThreadActionAction(threadId, actionId, messageId);

  ui.showToastKey("toast.annotationQueued");
  return true;
}

export async function runAskFromDrawer(
  reqId: string,
  override?: { message?: string; anchor?: string; forceFreshSession?: boolean },
): Promise<void> {
  await sendProjectThreadMessage({
    ...(override?.message !== undefined ? { message: override.message } : {}),
    focusedReqId: reqId || null,
    ...(override?.anchor !== undefined ? { anchor: override.anchor } : {}),
    ...(override?.forceFreshSession !== undefined ? { forceFreshSession: override.forceFreshSession } : {}),
  });
}

function resolveRefineActionForStage(stage?: Stage): "design" | "fix" | "readonly" {
  if (stage === "done" || stage === "cancelled") {
    return "readonly";
  }
  if (stage === "coding") {
    return "fix";
  }
  return "design";
}

function readCachedRequirementDetail(reqId: string): RequirementDetail | undefined {
  const ui = useUiStore.getState();
  const cached = queryClient.getQueryData<{ detail?: RequirementDetail }>(
    queryKeys.requirement(ui.activeProjectId, reqId),
  );
  return cached?.detail;
}

export async function runRefineFromDrawer(reqId: string, opts?: { annotationsOnly?: boolean }): Promise<void> {
  const draft = useDraftStore.getState();
  const ui = useUiStore.getState();
  const scope = resolveRunScope();
  const projectKey = scope.projectId || "__local__";
  const detail = readCachedRequirementDetail(reqId);
  const stage = detail?.state.stage;
  const targetAction = resolveRefineActionForStage(stage);
  if (targetAction === "readonly") {
    ui.showToastKey("drawer.stageReadonly", undefined, true);
    return;
  }
  const pendingAnnotations = getPendingRefineAnnotations(detail?.state.discussions);
  const rawDraft =
    (draft.threadDraftByProject[projectKey] ?? "").trim()
      ? draft.threadDraftByProject[projectKey] ?? ""
      : draft.discussDraftByReq[reqId] ?? "";
  const msg = opts?.annotationsOnly ? "" : rawDraft.trim();
  const anchorIds = pendingAnnotations.map((a) => a.id);
  const annotationLines =
    pendingAnnotations.length > 0
      ? pendingAnnotations.map((a) => `- ${a.anchor ? `[${a.anchor}] ` : ""}${a.message}`).join("\n")
      : "";
  const summary = msg
    ? annotationLines
      ? `${msg}\n\n附待处理批注（${pendingAnnotations.length} 条）：\n${annotationLines}`
      : msg
    : pendingAnnotations.length > 0
      ? `请结合以下 ${pendingAnnotations.length} 条批注${targetAction === "fix" ? "修改代码并验证" : "修订技术方案"}：\n${annotationLines}`
      : "";
  if (!summary) {
    ui.showToastKey("toast.needRefine", undefined, true);
    return;
  }
  // 先复查主任务运行状态，避免拦截时清空讨论草稿。
  if (guardRequirementRunLock(reqId)) return;
  const started = await triggerActiveRun(reqId, targetAction, {
    message: summary,
    anchorIds,
    mode: "refine",
    runnerActionKey: "ask",
  });
  if (started && !opts?.annotationsOnly) {
    draft.setThreadDraft(scope.projectId, "");
    draft.setThreadAnchor(scope.projectId, null);
    draft.setDiscussDraft(reqId, "");
    draft.setDiscussAnchor(reqId, null);
  }
}

export async function adoptDiscussion(reqId: string, discId: string, message: string): Promise<void> {
  const ui = useUiStore.getState();
  const detail = readCachedRequirementDetail(reqId);
  const stage = detail?.state.stage;
  const targetAction = resolveRefineActionForStage(stage);
  if (targetAction === "readonly") {
    ui.showToastKey("drawer.stageReadonly", undefined, true);
    return;
  }
  if (guardRequirementRunLock(reqId)) return;
  const isReqDiscussion = Boolean(detail?.state.discussions?.some((d) => d.id === discId));
  await triggerActiveRun(reqId, targetAction, {
    message:
      targetAction === "fix"
        ? `请采纳此研讨结论并修改代码、运行验证：\n${message}`
        : `请采纳并落实此研讨结论：\n${message}`,
    ...(isReqDiscussion ? { adoptDiscussionId: discId } : {}),
    mode: "refine",
    runnerActionKey: "ask",
  });
}
