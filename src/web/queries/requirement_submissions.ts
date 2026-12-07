import type { GiteeIssueItem } from "../../core/gitee.ts";
import type { AgentAction, RequirementDetail, RequirementKind, RequirementTier } from "../../core/types.ts";
import { api } from "../api.ts";
import { resolveWarningParam } from "../i18n.ts";
import { defaultActionForRequirement } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { runBusy } from "./client.ts";
import { triggerActiveRun } from "./requirement_execution.ts";
import { openDeliverModal } from "./requirement_navigation.ts";
import { guardRequirementRunLock, guardRequirementWriteLock } from "./runs.ts";
import { sendProjectThreadMessage } from "./threads.ts";

export async function submitNewRequirement(
  goalRaw: string,
  dispatchAgent: boolean,
  createGitHubIssue?: boolean,
  attachmentIds: string[] = [],
  sandboxOpts?: {
    createSandbox?: boolean;
    stackedOnReqId?: string;
    tier?: RequirementTier;
    reqKind?: RequirementKind;
    startImmediately?: boolean;
  },
): Promise<void> {
  const before = useUiStore.getState();
  const requestProjectId = before.activeProjectId;
  const goal = goalRaw.trim();
  const modalInstanceId = before.modalInstanceId;
  if (!goal) {
    before.showToastKey("toast.needGoal", undefined, true);
    return;
  }
  const hadSelection = before.selectedId !== null;
  const previousSuppress = before.suppressDefaultSelection;
  // WebSocket 的 requirement.created 广播可能早于 HTTP 响应，因此在发请求前就抑制默认选中，
  // 避免列表刷新先触发 app.tsx 的默认选中逻辑；失败时恢复原值。
  if (!hadSelection) before.setSuppressDefaultSelection(true);
  const isBugStart = sandboxOpts?.reqKind === "bug" && sandboxOpts?.startImmediately === true;
  const res = await runBusy(() =>
    api.createRequirement({
      goal,
      ...(sandboxOpts?.reqKind ? { kind: sandboxOpts.reqKind } : {}),
      ...(isBugStart ? { startImmediately: true } : {}),
      ...(sandboxOpts?.tier ? { tier: sandboxOpts.tier } : {}),
      ...(createGitHubIssue !== undefined ? { createGitHubIssue } : {}),
      ...(sandboxOpts?.createSandbox ? { createSandbox: true } : {}),
      ...(sandboxOpts?.stackedOnReqId ? { stackedOnReqId: sandboxOpts.stackedOnReqId } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    }, requestProjectId),
  );
  if (!res) {
    if (!hadSelection && useUiStore.getState().activeProjectId === requestProjectId) {
      useUiStore.getState().setSuppressDefaultSelection(previousSuppress);
    }
    return;
  }
  const ui = useUiStore.getState();
  if (ui.activeProjectId === requestProjectId) {
    ui.closeModal(modalInstanceId);
  }
  // 不在创建后切换选中项或页签：已有选中项时保持原详情，没有选中项时停留在列表引导态。
  if (res.githubWarning) {
    ui.showToastKey(
      "toast.createdWithIssueWarn",
      {
        id: res.detail.state.id,
        warning: resolveWarningParam(res.githubWarning, res.githubWarningRef),
      },
      true,
    );
  } else if (res.detail.state.github?.issue) {
    ui.showToastKey("toast.createdIssue", {
      id: res.detail.state.id,
      number: res.detail.state.github.issue.number,
    });
  } else {
    ui.showToastKey("toast.created", { id: res.detail.state.id });
  }
  if (dispatchAgent) {
    // 创建动作不应抢占右侧抽屉：控制台始终围绕当前选中项渲染，
    // 保持旧选中项时自动打开会展示与新需求不匹配的内容。
    await triggerActiveRun(res.detail.state.id, isBugStart ? "implement" : "design", {
      projectId: requestProjectId,
      openDrawer: false,
    });
  }
}

export async function submitImportGitHubIssue(issueRefRaw: string, dispatchAgent: boolean): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const issueRef = issueRefRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!issueRef) {
    ui.showToastKey("toast.needIssueRef", undefined, true);
    return;
  }
  const res = await runBusy(() =>
    api.importGitHubIssue({
      provider: "github",
      issueRef,
    }, requestProjectId),
  );
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().modalInstanceId === modalInstanceId) {
      ui.setSelectedId(res.detail.state.id);
      ui.setWorkspaceTab("spec");
      ui.closeModal(modalInstanceId);
    }

    const issueNumber =
      "number" in res.issue ? res.issue.number : (res.detail.state.github?.issue?.number ?? "");
    if (res.alreadyExisted) {
      ui.showToastKey("toast.issueLinkedExisting", {
        number: issueNumber,
        id: res.detail.state.id,
      });
      return;
    }
    ui.showToastKey("toast.createdFromIssue", { number: issueNumber, id: res.detail.state.id });
    if (dispatchAgent) await triggerActiveRun(res.detail.state.id, "design", { projectId: requestProjectId });
  }
}

export async function submitImportGiteeIssue(opts: {
  issue?: GiteeIssueItem | null;
  issueRef?: string;
  dispatchAgent: boolean;
}): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  const issueRef = opts.issue?.bodyLoaded === false ? opts.issue.url : opts.issueRef?.trim() ?? "";
  if (!opts.issue && !issueRef) {
    ui.showToastKey("gitee.toastNeedRef", undefined, true);
    return;
  }
  const res = await runBusy(() =>
    api.importGitHubIssue({
      provider: "gitee",
      ...(opts.issue && opts.issue.bodyLoaded !== false ? { giteeIssue: opts.issue } : { issueRef }),
    }, requestProjectId),
  );
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().modalInstanceId === modalInstanceId) {
      ui.setSelectedId(res.detail.state.id);
      ui.setWorkspaceTab("spec");
      ui.closeModal(modalInstanceId);
    }

    const ident = String(res.detail.state.github?.issue?.number ?? opts.issue?.ident ?? issueRef);
    if (res.alreadyExisted) {
      ui.showToastKey("gitee.toastLinkedExisting", { ident, id: res.detail.state.id });
      return;
    }
    ui.showToastKey("gitee.toastCreated", { ident, id: res.detail.state.id });
    if (opts.dispatchAgent) await triggerActiveRun(res.detail.state.id, "design", { projectId: requestProjectId });
  }
}

export async function submitRevisePlan(
  detail: RequirementDetail,
  reasonRaw: string,
  dispatchAgent: boolean,
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!reason) {
    ui.showToastKey("toast.needReason", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const res = await runBusy(() =>
    api.revisePlan(detail.state.id, {
      reason,
      expectedRevision: detail.state.revision,
    }, requestProjectId),
  );
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);

    ui.showToastKey("toast.planRevised");
    if (dispatchAgent) await triggerActiveRun(detail.state.id, "design", { message: reason, projectId: requestProjectId });
  }
}

export async function submitFeedback(
  detail: RequirementDetail,
  feedbackRaw: string,
  dispatchAgent: boolean,
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const feedback = feedbackRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!feedback) {
    ui.showToastKey("toast.needFeedback", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const targetAction: AgentAction = detail.state.stage === "planning" ? "design" : "fix";
  const res = await runBusy(() =>
    api.requestChanges(detail.state.id, {
      feedback,
      expectedRevision: detail.state.revision,
    }, requestProjectId),
  );
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);

    ui.showToastKey("toast.changesRecordedFix");
    if (dispatchAgent) {
      await triggerActiveRun(detail.state.id, targetAction, {
        message: feedback,
        projectId: requestProjectId,
        // 继续修复的运行动作可能是 fix/design，但顶部卡片绑定的是当前横幅主操作；
        // 按卡片展示的动作键读取模型，防止回落到 drafts[targetAction]。
        runnerActionKey: defaultActionForRequirement(detail),
      });
    }
  }
}

export async function submitAcceptance(
  detail: RequirementDetail,
  draft: { reason: string; openDeliverAfter?: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  if (guardRequirementWriteLock(id)) return;
  const ui = useUiStore.getState();
  const instance = ui.modalInstanceId;
  const note = draft.reason.trim();
  const res = await runBusy(() => api.accept(id, {
    expectedRevision: detail.state.revision,
    ...(note ? { note } : {}),
  }, requestProjectId));
  if (!res) return;
  if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(instance);

  ui.showToastKey("toast.accepted", { id });
  if (draft.openDeliverAfter && useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === id && useUiStore.getState().modal === null) await openDeliverModal(id, { preferredMode: "local_merge" });
}

export async function quickAcceptAndDeliver(detail: RequirementDetail): Promise<void> {
  return submitAcceptance(detail, { reason: "", openDeliverAfter: true });
}

export async function submitAcceptOverride(
  detail: RequirementDetail,
  verdict: "pass" | "concern" | "block" | "stale" | "missing",
  reasonRaw: string,
  acceptedRisks: string[],
  opts?: { openDeliverAfter?: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  const requiresReason = verdict === "block" || verdict === "stale";
  if (requiresReason && !reason) {
    ui.showToastKey("toast.acceptOverrideReasonRequired", undefined, true);
    return;
  }
  if (guardRequirementWriteLock(detail.state.id)) return;
  const res = await runBusy(() =>
    api.accept(detail.state.id, {
      expectedRevision: detail.state.revision,
      overrideReason: reason || "已人工确认并接受当前审查风险",
      ...(acceptedRisks.length > 0 ? { acceptedRisks } : {}),
    }, requestProjectId),
  );
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);

    ui.showToastKey("toast.acceptOverrideDone", { id: detail.state.id });
    if (opts?.openDeliverAfter && useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === detail.state.id && useUiStore.getState().modal === null) {
      await openDeliverModal(detail.state.id, { preferredMode: "local_merge" });
    }
  }
}

export async function submitLifecycle(
  detail: RequirementDetail,
  action: "cancel" | "reopen",
  reasonRaw: string,
  opts?: { preserveApproval?: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const reason = reasonRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!reason) {
    ui.showToastKey("toast.needReason", undefined, true);
    return;
  }
  if (guardRequirementRunLock(detail.state.id)) return;
  const res = await runBusy(async () => {
    if (action === "cancel") return api.cancel(detail.state.id, { reason, expectedRevision: detail.state.revision }, requestProjectId);
    return api.reopen(detail.state.id, {
      reason,
      ...(opts?.preserveApproval ? { preserveApproval: true } : {}),
      expectedRevision: detail.state.revision,
    }, requestProjectId);
  });
  if (res) {
    if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);

    ui.showToastKey("toast.lifecycleUpdated");
  }
}

/** 人类确认后收口父需求；可选先运行父需求自身的总回归命令。 */
export async function submitParentComplete(
  detail: RequirementDetail,
  note: string,
  opts: { runVerification: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  let expectedRevision = detail.state.revision;

  if (opts.runVerification && detail.state.criteria.some((criterion) => Boolean(criterion.command))) {
    const verified = await runBusy(() => api.verify(id, { all: true, purpose: "parent_close" }, requestProjectId));
    if (!verified) return;
    const failedCount = verified.runs.filter((run) => !run.passed).length;
    if (failedCount > 0) {
      ui.showToastKey("toast.parentVerifyFailed", { failed: failedCount }, true);
      return;
    }
    expectedRevision = verified.detail.state.revision;
    ui.showToastKey("toast.parentVerifyPassed");
  }

  const trimmedNote = note.trim();
  const res = await runBusy(() =>
    api.completeParent(id, {
      expectedRevision,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    }, requestProjectId),
  );
  if (!res) return;
  if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);
  ui.showToastKey("toast.parentCompleted", { id });
}

export async function submitAnnotation(
  reqId: string,
  anchor: string,
  messageRaw: string,
  mode: "ask" | "refine",
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const msg = messageRaw.trim();
  const ui = useUiStore.getState();
  const modalInstanceId = ui.modalInstanceId;
  if (!msg) {
    ui.showToastKey("toast.needAnnotation", undefined, true);
    return;
  }
  if (mode === "ask") {
    const started = await sendProjectThreadMessage({
      message: msg,
      focusedReqId: reqId,
      anchor,
    });
    if (started && useUiStore.getState().activeProjectId === requestProjectId) {
      ui.closeModal(modalInstanceId);
    }
  } else {
    const out = await runBusy(() =>
      api.addDiscussion(reqId, { mode: "refine", kind: "annotation", anchor, message: msg }, requestProjectId),
    );
    if (out) {
      if (useUiStore.getState().activeProjectId === requestProjectId) ui.closeModal(modalInstanceId);
      ui.showToastKey("toast.annotationQueued");

    }
  }
}

export async function resolveAnnotationAction(reqId: string, ids: string[], resolved = true): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (ids.length === 0) return;
  const out = await runBusy(() => api.resolveDiscussions(reqId, { ids, resolved }, requestProjectId));
  if (out) {
    useUiStore.getState().showToastKey("toast.annotationResolved");
  }
}

export async function deleteAnnotationAction(reqId: string, discId: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const out = await runBusy(() => api.deleteDiscussion(reqId, discId, requestProjectId));
  if (out) {
    useUiStore.getState().showToastKey("toast.annotationDeleted");
  }
}
