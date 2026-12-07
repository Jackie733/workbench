import type { RequirementDetail } from "../../core/types.ts";
import { api, type HubStateResponse } from "../api.ts";
import { defaultActionForRequirement } from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys, runBusy } from "./client.ts";
import { openRequirement, switchProject } from "./hub.ts";
import { approveAndImplement, dispatchDesignReview, dispatchFixFromReview, executeVerify, setRequirementTierAction, syncSandboxBaseAction, triggerActiveRun } from "./requirement_execution.ts";
import { guardRequirementRunLock, guardRequirementWriteLock, hydrateRunLog, hydrateRunTrace } from "./runs.ts";
import { resolveAttentionProjectId, type AttentionNotice } from "../notifications/attention.ts";

export async function openDeliverModal(
  reqId: string,
  opts?: { preferredMode?: "local" | "pr" | "local_merge" },
): Promise<void> {
  if (guardRequirementRunLock(reqId)) return;
  const ui = useUiStore.getState();
  const preview = await runBusy(() => api.getDelivery(ui.activeProjectId, reqId));
  if (!preview) return;
  if (useUiStore.getState().activeProjectId !== ui.activeProjectId || useUiStore.getState().modalInstanceId !== ui.modalInstanceId) return;
  const candidates = preview.candidates ?? [];
  const matched = candidates.filter((c) => c.inAcceptedSnapshot).map((c) => c.path);
  const defaultSelected = matched.length > 0 ? matched : candidates.map((c) => c.path);
  const deliveryMode = preview.sandboxActive
    ? opts?.preferredMode === "pr" && preview.canCreatePr
      ? "pr"
      : preview.canMergeLocal
        ? "local_merge"
        : preview.canCreatePr
          ? "pr"
          : "local_merge"
    : preview.canCommit
      ? "local"
      : preview.canCreatePr
        ? "pr"
        : "local";
  ui.setModal({
    kind: "deliver",
    commitMessage: preview.suggestedMessage || `feat(${reqId.toLowerCase()}): deliver`,
    selectedFiles: defaultSelected,
    note: "",
    createPr: deliveryMode === "pr",
    deliveryMode,
    branchName: preview.suggestedBranch ?? `feat/${reqId.toLowerCase()}`,
    baseBranch: preview.baseBranch ?? "main",
    prTitle: preview.suggestedPrTitle ?? reqId,
  });
}

export async function handleBannerAction(
  detail: RequirementDetail,
  actionId: string,
  opts?: { resetSandbox?: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  const isAcceptAction = actionId === "accept" || actionId === "accept_override";
  if (isAcceptAction ? guardRequirementWriteLock(id) : guardRequirementRunLock(id)) return;
  const rev = detail.state.revision;
  const ui = useUiStore.getState();

  switch (actionId) {
    case "dispatch_design": {
      await triggerActiveRun(id, "design");
      break;
    }
    case "approve":
    case "approve_only": {
      const res = await runBusy(() =>
        api.approve(id, {
          expectedRevision: rev,
          ...(opts?.resetSandbox ? { resetSandbox: true } : {}),
        }, requestProjectId),
      );
      if (res) {
        ui.showToastKey("toast.approved", { id });
      }
      break;
    }
    case "approve_and_implement": {
      await approveAndImplement(id, {
        expectedRevision: rev,
        ...(opts?.resetSandbox ? { resetSandbox: true } : {}),
      }, { projectId: requestProjectId });
      break;
    }
    case "fast_track":
    case "authorize_fast_track": {
      const res = await runBusy(() =>
        api.fastTrack(id, {
          expectedRevision: rev,
        }, requestProjectId),
      );
      if (res) {
        // 卡片当前展示的是 primaryAction 对应的模型；快速通道实际以 implement 运行，
        // 必须显式继承卡片动作键，避免退回 drafts["implement"] 的默认/残留选择。
        await triggerActiveRun(id, "implement", {
          projectId: requestProjectId,
          runnerActionKey: defaultActionForRequirement(detail),
        });
      }
      break;
    }
    case "dispatch_implement": {
      await triggerActiveRun(id, "implement", { projectId: requestProjectId });
      break;
    }
    case "dispatch_fix": {
      await triggerActiveRun(id, "fix");
      break;
    }
    case "escalate_sota": {
      await setRequirementTierAction(detail, "sota", { dispatchFix: true });
      break;
    }
    case "dispatch_review": {
      await triggerActiveRun(id, "review");
      break;
    }
    case "dispatch_design_review": {
      await dispatchDesignReview(id);
      break;
    }
    case "dispatch_fix_review": {
      await dispatchFixFromReview(detail);
      break;
    }
    case "sync_base": {
      await syncSandboxBaseAction(id);
      break;
    }
    case "request_changes": {
      ui.setModal({
        kind: "feedback",
        feedback: "",
        dispatchAgent: true,
      });
      break;
    }
    case "revise_plan": {
      ui.setModal({
        kind: "revise_plan",
        reason: "",
        dispatchAgent: true,
      });
      break;
    }
    case "run_all_verifications": {
      const res = await executeVerify(id, { all: true });
      if (res) {
        const passed = res.runs.filter((r) => r.passed).length;
        ui.showToastKey(
          "toast.verifyDone",
          { passed, total: res.runs.length },
          passed < res.runs.length,
        );
      }
      break;
    }
    case "accept_override":
    case "accept": {
      if (!detail.validity.acceptanceGate.ok) {
        ui.setModal({
          kind: "accept_override",
          verdict: "block",
          summary: detail.validity.acceptanceGate.blockers.join("；"),
          reason: "",
          acceptedRisks: detail.validity.acceptanceGate.blockers,
        });
        break;
      }
      const report = detail.state.reviewReport;
      const revState = detail.validity.reviewValidity.effectiveState;
      const needsOverrideModal =
        Boolean(report) &&
        ((revState === "current" && (report!.verdict === "block" || report!.verdict === "concern")) ||
          (revState === "stale" && report!.verdict === "block"));
      if (needsOverrideModal && report) {
        ui.setModal({
          kind: "accept_override",
          verdict: revState === "stale" ? "stale" : report.verdict,
          summary: report.summary,
          reason: "",
          acceptedRisks: (report.findings ?? []).map((f) => `[${f.severity}] ${f.id}: ${f.title}`),
        });
        break;
      }
      ui.setModal({ kind: "accept", reason: "" });
      break;
    }
    case "complete_parent":
      ui.setModal({
        kind: "parent_complete",
        note: "",
        runVerification: false,
      });
      break;
    case "reopen":
      ui.setModal({
        kind: "lifecycle",
        action: "reopen",
        reason: "",
        preserveApproval: detail.validity.approval.valid,
      });
      break;
  }
}

export async function openHandoff(reqId: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  ui.setMoreMenuOpen(false);
  await runBusy(async () => {
    const out = await api.getHandoff(reqId, requestProjectId);
    if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === reqId) ui.setModal({ kind: "handoff_preview", markdown: out.markdown });

    return out;
  });
}

export async function toggleVerificationLog(reqId: string, vid: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const ui = useUiStore.getState();
  if (ui.expandedLogs[vid] !== undefined) {
    ui.setExpandedLog(vid, null);
    return;
  }
  try {
    const res = await api.getEvidence(reqId, vid, requestProjectId);
    ui.setExpandedLog(vid, res.log);
  } catch (err) {
    ui.showToastError(err);
  }
}

export async function openRunConsole(reqId: string, runId: string): Promise<void> {
  const ui = useUiStore.getState();
  const stream = useStreamStore.getState();
  stream.setSelectedRunForReq(reqId, runId);
  ui.focusRunTrack(runId);
  await Promise.all([
    hydrateRunTrace(reqId, runId, false),
    hydrateRunLog(reqId, runId, false),
  ]);
}

export async function openRunAudit(reqId: string, runId: string): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.selectedId !== reqId) {
    await openRequirement(reqId);
  }
  const latestUi = useUiStore.getState();
  latestUi.setMainView("workspace");
  latestUi.setWorkspaceTab("audit");
  latestUi.setDrawerOpen(true);
  latestUi.setInspectedRunId(runId);
  void hydrateRunTrace(reqId, runId, false);
  void hydrateRunLog(reqId, runId, false);
}

export async function jumpToRequirementFromInsights(projectId: string | undefined, reqId: string): Promise<void> {
  const ui = useUiStore.getState();
  let targetProjectId: string | undefined;
  if (projectId) {
    const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
    const matched = hub?.projects.find((p) => p.id === projectId || p.root === projectId);
    targetProjectId = matched?.id ?? (!projectId.startsWith("/") ? projectId : undefined);
    if (targetProjectId && targetProjectId !== ui.activeProjectId) {
      await switchProject(targetProjectId);
    }
  }
  if (/^thr-[a-z0-9]{6,24}$/.test(reqId)) {
    const latestUi = useUiStore.getState();
    latestUi.setMainView("workspace");
    latestUi.setSelectedId(null);
    latestUi.setSuppressDefaultSelection(true);
    latestUi.setThreadFocusMode(true);
    latestUi.setActiveThreadId(targetProjectId ?? latestUi.activeProjectId, reqId);
    return;
  }
  await openRequirement(reqId);
}

export async function cancelRun(reqId: string, runId: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  await api.cancelAgentRun(reqId, runId, requestProjectId);
  useUiStore.getState().showToastKey("toast.cancelled");
}

/**
 * Opens the requirement referenced by an attention notice, re-resolving its project from the
 * latest Hub snapshot because the event may arrive before the project list is loaded.
 */
export async function openAttentionRequirement(
  notice: AttentionNotice,
  projectId: string | null,
): Promise<void> {
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const resolved =
    projectId ?? resolveAttentionProjectId(notice.projectId, notice.root, hub?.projects ?? []);
  if (resolved) {
    await jumpToRequirementFromInsights(resolved, notice.requirementId);
    return;
  }
  if (hub?.hubMode) {
    useUiStore.getState().showToastKey("toast.attentionProjectUnavailable");
    return;
  }
  await openRequirement(notice.requirementId);
}
