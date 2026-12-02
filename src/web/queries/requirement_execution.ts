import { useQuery } from "@tanstack/react-query";
import type { AgentAction, AgentRunRecord, CascadeSyncItemResult, RequirementDetail, RequirementTier, SandboxDriftInfo } from "../../core/types.ts";
import type { ModelTarget } from "../../hub/types.ts";
import { api, ApiClientError, type HubStateResponse, type ProjectInfoResponse } from "../api.ts";
import { activeRunnerChoice, formatReviewFixFeedback, getModelEffortCapability, type Scope } from "../state.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys, resolveRunScope, runBusy } from "./client.ts";
import { resolveEffectiveRouting } from "./hub.ts";
import { guardRequirementAskLock, guardRequirementRunLock } from "./runs.ts";

/**
 * 把服务端已启动的运行同步到界面状态：流状态、抽屉与提示。
 * 供普通 triggerActiveRun 与“批准并开始实施”的单请求返回复用。
 */
export function recordStartedRun(
  reqId: string,
  run: AgentRunRecord,
  target: ModelTarget,
  action: AgentAction,
  opts: { projectId?: string | null; requestStartedAt?: number; openDrawer?: boolean } = {},
): void {
  const requestProjectId = opts.projectId !== undefined ? opts.projectId : useUiStore.getState().activeProjectId;
  const scope = resolveRunScope(requestProjectId);
  useStreamStore.getState().setRunStarted(
    {
      ...run,
      requirementId: reqId,
      // 使用发起请求时的项目作用域，避免响应到达前切换项目导致归属漂移。
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
    },
    opts.requestStartedAt,
  );
  const ui = useUiStore.getState();
  if (opts.openDrawer !== false && ui.activeProjectId === requestProjectId) {
    ui.setDrawerOpen(true);
    ui.setDrawerTab(action === "ask" ? "discuss" : "console");
  }
  ui.showToastKey("toast.runStarted", {
    target: `${target.harness}/${target.model}${target.reasoningEffort ? ` [${target.reasoningEffort}]` : ""}`,
    action,
  });
}

export interface ActiveRunnerSelection {
  harness?: string;
  model?: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
}

/**
 * 解析用户在当前项目为某个动作选择的模型与思考强度。
 * 普通“开始运行”与“批准并开始实施”共用同一套选择逻辑，避免批准入口退化为默认路由。
 */
export function resolveActiveRunnerSelection(
  reqId: string,
  action: AgentAction,
  opts?: { projectId?: string | null; runnerActionKey?: AgentAction },
): ActiveRunnerSelection {
  const requestProjectId = opts?.projectId !== undefined ? opts.projectId : useUiStore.getState().activeProjectId;
  const scope = resolveRunScope(requestProjectId);
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const drafts = useUiStore.getState().activeProjectId === requestProjectId ? useDraftStore.getState().runnerOverrides : {};
  const override =
    opts?.runnerActionKey && drafts[opts.runnerActionKey]?.key ? drafts[opts.runnerActionKey] : drafts[action];
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const cachedReq = queryClient.getQueryData<{ detail?: RequirementDetail }>(
    queryKeys.requirement(scope.projectId, reqId),
  );
  const reqTier: RequirementTier = cachedReq?.detail?.state.tier ?? "standard";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    action,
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
  return {
    ...(selectedRunnerKey && choice.harness && choice.model
      ? { harness: choice.harness, model: choice.model }
      : {}),
    ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
  };
}

/**
 * “批准并开始实施”的唯一编排入口：批准请求本身携带 autoImplement 与用户选择的运行目标，
 * 服务端在同一请求内启动实施。主操作与内联决策卡都必须走这里，避免两处行为分叉。
 */
export async function approveAndImplement(
  reqId: string,
  input: Parameters<typeof api.approve>[1],
  opts?: { projectId?: string | null },
): Promise<boolean> {
  const requestProjectId = opts?.projectId !== undefined ? opts.projectId : useUiStore.getState().activeProjectId;
  const runner = resolveActiveRunnerSelection(reqId, "implement", { projectId: requestProjectId });
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.approve(reqId, {
      ...input,
      autoImplement: true,
      ...runner,
    }, requestProjectId);
  });
  if (!res) return false;
  if (res.dispatchError?.code === "node_paused") {
    useUiStore.getState().showToastKey("error.nodeApprovedPaused", undefined, true);
    return true;
  }
  if (res.run && res.target) {
    recordStartedRun(reqId, res.run, res.target, "implement", {
      projectId: requestProjectId,
      requestStartedAt,
    });
  } else {
    // 兼容尚未支持 autoImplement 的旧服务端或远程节点：退回浏览器侧补发实施调度。
    await triggerActiveRun(reqId, "implement", { projectId: requestProjectId });
  }
  return true;
}

export function getRequirementArchiveDisabledReason(
  hub: HubStateResponse | undefined,
  projectId: string | null,
): "archive.loading" | "archive.offline" | "archive.unsupported" | null {
  if (!hub) return "archive.loading";
  if (!hub.hubMode) return null;
  const project = hub.projects.find((item) => item.id === (projectId ?? hub.activeProjectId));
  if (!project) return "archive.unsupported";
  if (!project.nodeId || project.nodeId === "local") return null;
  const node = hub.nodes?.find((item) => item.nodeId === project.nodeId);
  if (!node?.connected) return "archive.offline";
  return node.managementReady && node.capabilities?.includes("requirement.archive.v1")
    ? null
    : "archive.unsupported";
}

export function useRequirementsQuery(activeProjectId: string | null, scope: Scope, enabled: boolean) {
  const fetchScope = scope === "decisions" ? "all" : scope;
  return useQuery({
    queryKey: queryKeys.requirements(activeProjectId, fetchScope),
    queryFn: async ({ signal, queryKey: [, projectId] }) => {
      const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
      const project = hub?.projects.find((item) => item.id === projectId);
      // Older remote nodes exclude archives from all; archive.v1 supports their separate history query.
      const includeHistory = fetchScope === "all" && project?.nodeId && project.nodeId !== "local" &&
        getRequirementArchiveDisabledReason(hub, projectId) === null;
      if (!includeHistory) return api.listRequirements(projectId, fetchScope, signal);
      const [list, history] = await Promise.all([
        api.listRequirements(projectId, fetchScope, signal),
        api.listRequirements(projectId, "archived", signal),
      ]);
      const items = new Map(list.items.map((item) => [item.id, item]));
      for (const item of history.items) {
        const current = items.get(item.id);
        if (!current || item.revision > current.revision) items.set(item.id, item);
      }
      return { ...list, items: [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)) };
    },
    enabled,
  });
}

export function isRequirementNotFoundError(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === "not_found";
}

export function useRequirementQuery(activeProjectId: string | null, id: string | null) {
  return useQuery({
    queryKey: queryKeys.requirement(activeProjectId, id),
    queryFn: ({ signal, queryKey: [, projectId, requirementId] }) => api.getRequirement(projectId, requirementId!, signal),
    enabled: Boolean(id),
  });
}

export function useDiffQuery(activeProjectId: string | null, id: string | null, enabled: boolean, live = false) {
  return useQuery({
    queryKey: queryKeys.diff(activeProjectId, id, live),
    queryFn: ({ signal, queryKey: [, projectId, requirementId, mode] }) =>
      api.getDiff(projectId, requirementId!, { live: mode === "live" }, signal),
    enabled: Boolean(id && enabled),
  });
}

export function useDeliveryQuery(activeProjectId: string | null, id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.delivery(activeProjectId, id),
    queryFn: ({ signal, queryKey: [, projectId, requirementId] }) => api.getDelivery(projectId, requirementId!, signal),
    enabled: Boolean(id && enabled),
  });
}

export function usePreviewQuery(activeProjectId: string | null, id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.preview(activeProjectId, id),
    queryFn: ({ signal, queryKey: [, projectId, requirementId] }) =>
      api.getRequirementPreview(projectId, requirementId!, signal),
    enabled: Boolean(id && enabled),
  });
}

export async function triggerActiveRun(
  reqId: string,
  action: AgentAction,
  opts?: {
    projectId?: string | null;
    message?: string;
    anchor?: string;
    anchorIds?: string[];
    adoptDiscussionId?: string;
    mode?: "ask" | "refine";
    useFallback?: boolean;
    forceFreshSession?: boolean;
    runnerActionKey?: AgentAction;
    /** 默认 true；创建后启动运行时可传 false，避免抽屉展示当前选中项而非新需求。 */
    openDrawer?: boolean;
  },
): Promise<boolean> {
  const requestProjectId = opts?.projectId !== undefined ? opts.projectId : useUiStore.getState().activeProjectId;
  const isAsk = action === "ask";
  if (isAsk ? guardRequirementAskLock(reqId, requestProjectId) : guardRequirementRunLock(reqId, requestProjectId)) return false;
  const scope = resolveRunScope(requestProjectId);
  const runner = resolveActiveRunnerSelection(reqId, action, {
    projectId: requestProjectId,
    runnerActionKey: opts?.runnerActionKey,
  });

  let requestStartedAt = 0;
  const res = await runBusy(async () => {
    // 产生请求副作用前读取最新运行状态，防住延迟回调与并发入口。
    if (isAsk ? guardRequirementAskLock(reqId, requestProjectId) : guardRequirementRunLock(reqId, requestProjectId)) return null;
    requestStartedAt = Date.now();
    return api.startAgentRun(reqId, {
      action,
      harness: runner.harness,
      model: runner.model,
      reasoningEffort: runner.reasoningEffort,
      message: opts?.message,
      anchor: opts?.anchor,
      anchorIds: opts?.anchorIds,
      adoptDiscussionId: opts?.adoptDiscussionId,
      mode: opts?.mode,
      useFallback: opts?.useFallback,
      forceFreshSession: opts?.forceFreshSession,
    }, requestProjectId);
  });

  if (res) {
    recordStartedRun(reqId, res.run, res.target, action, {
      projectId: requestProjectId,
      requestStartedAt,
      openDrawer: opts?.openDrawer,
    });
    if (isAsk && opts?.message?.trim()) {
      useStreamStore.getState().recordAskPrompt(res.run.id, {
        reqId,
        message: opts.message.trim(),
        anchor: opts.anchor,
        forceFreshSession: opts.forceFreshSession,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      });
    }
    return true;
  }
  return false;
}

export async function executeVerify(id: string, body: Parameters<typeof api.verify>[1]) {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.verify(id, body, requestProjectId);
    return out;
  });
}

export async function captureUiScreenshots(id: string, label?: string) {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.captureScreenshots(id, label, requestProjectId);

    return out;
  });
}

/** Uploads human/agent-supplied scenario screenshots (PNG base64) as one scenario batch. */
export async function uploadScenarioScreenshots(
  id: string,
  shots: Parameters<typeof api.attachScenarioScreenshots>[1],
) {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(id)) return null;
  return runBusy(async () => {
    if (guardRequirementRunLock(id)) return null;
    const out = await api.attachScenarioScreenshots(id, shots, requestProjectId);

    return out;
  });
}

export async function dispatchFixFromReview(
  detail: RequirementDetail,
  opts?: { selectedFindingIds?: string[] },
): Promise<void> {
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const report = detail.state.reviewReport;
  const feedback = report
    ? formatReviewFixFeedback(report, opts?.selectedFindingIds)
    : "请根据最新跨模型 Code Review 意见定位修复问题，并重跑全量验证。";
  await triggerActiveRun(id, "fix", { message: feedback });
}

export async function setRequirementTierAction(
  detail: RequirementDetail,
  tier: RequirementTier,
  opts?: { reason?: string; dispatchFix?: boolean },
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.setRequirementTier(id, {
      tier,
      expectedRevision: detail.state.revision,
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.dispatchFix ? { dispatchFix: true } : {}),
    }, requestProjectId);
  });
  if (!res) return;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: id,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "fix",
    });
  } else {
    ui.showToastKey(tier === "sota" ? "toast.tierSota" : "toast.tierStandard", { id });
  }

}

export async function syncSandboxBaseAction(
  reqId: string,
  options: { fetchRemote?: boolean } = {},
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(reqId)) return false;
  const ui = useUiStore.getState();
  const res = await runBusy(() =>
    api.syncSandboxBase(reqId, { fetchRemote: options.fetchRemote !== false }, requestProjectId),
  );
  if (!res) return false;

  if (res.upToDate) {
    ui.showToastKey("toast.sandboxUpToDate", { id: reqId });
    return true;
  }
  if (res.synced) {
    if (res.reopenedForReverify) {
      if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === reqId && useUiStore.getState().modal?.kind === "deliver") {
        useUiStore.getState().closeModal();
      }
      ui.showToastKey("toast.sandboxSyncedReverify", { id: reqId });
    } else if (res.detail.state.stage === "done") {
      ui.showToastKey("toast.sandboxSyncedReady", { id: reqId });
    } else {
      ui.showToastKey("toast.sandboxSynced", { id: reqId });
    }
    return true;
  }
  ui.showToastKey("toast.sandboxConflicts", { count: res.conflictFiles.length }, true);
  return false;
}

export function notifyCascadeSyncResults(results?: CascadeSyncItemResult[]): void {
  if (!results || results.length === 0) return;
  const ui = useUiStore.getState();
  const synced = results.filter((r) => r.status === "synced");
  const drifted = results.filter((r) => r.status === "drifted");
  const conflicted = results.filter((r) => r.status === "conflict");
  if (conflicted.length > 0) {
    ui.showToastKey(
      "home.cascadeConflict",
      {
        synced: synced.length,
        conflicts: conflicted.map((c) => c.requirementId).join(", "),
      },
      true,
    );
  } else if (drifted.length > 0) {
    ui.showToastKey("home.cascadeDrifted", {
      synced: synced.length,
      drifted: drifted.map((d) => d.requirementId).join(", "),
    });
  } else if (synced.length > 0) {
    ui.showToastKey("home.cascadeSynced", {
      count: synced.length,
      ids: synced.map((s) => s.requirementId).join(", "),
    });
  }
}

export async function dispatchSyncBaseWithAgent(
  detail: RequirementDetail,
  drift: SandboxDriftInfo,
): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const ui = useUiStore.getState();
  const conflicts = drift.conflictFiles.slice(0, 8).join(", ");
  const targetLabel = drift.targetRef ?? drift.mainHead.slice(0, 7);
  const msg =
    `当前工作目录是需求 ${id} 的隔离 Worktree 沙箱分支 ${drift.branch}（当前基线 ${drift.baseHead.slice(0, 7)}），落后主干目标 ${targetLabel} 共 ${drift.behindCount} 个提交` +
    (conflicts ? `，真实冲突文件：${conflicts}` : "") +
    `。本次任务仅聚焦同步主干与解决合并冲突，切勿重复返工已通过的功能或已过期的旧审查意见。同步步骤：\n` +
    `1. 检查 git status：若存在未提交业务/测试改动，使用 git add -u 与显式业务文件路径暂存后 git commit -m "chore(${id}): wip before base sync"（或 git stash）保存当前进度；严禁提交 node_modules 或临时目录；\n` +
    `2. 执行 git merge --no-edit ${drift.mainHead}，手工解决冲突并保留当前需求全部功能与主干新增改动，完成后提交合并（若 stash 过请 pop）；\n` +
    `3. 运行 wb verify ${id} --all。`;
  const scope = resolveRunScope();
  const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
  const project = queryClient.getQueryData<ProjectInfoResponse>(queryKeys.project(scope.projectId));
  const drafts = useDraftStore.getState().runnerOverrides;
  const override = drafts.fix;
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const choice = activeRunnerChoice(
    selectedRunnerKey,
    resolveEffectiveRouting(project),
    "fix",
    selectedEffort,
    detail.state.tier ?? "standard",
  );
  const effortCap = getModelEffortCapability(hub?.harnesses ?? [], choice.harness, choice.model);
  const effectiveEffort =
    effortCap.mode === "configurable"
      ? choice.effort && effortCap.efforts.includes(choice.effort)
        ? choice.effort
        : undefined
      : undefined;

  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.syncResolveSandbox(id, {
      approveFirst: detail.state.stage === "planning" && Boolean(detail.state.designHash),
      expectedRevision: detail.state.revision,
      harness: selectedRunnerKey ? choice.harness : undefined,
      model: selectedRunnerKey ? choice.model : undefined,
      reasoningEffort: effectiveEffort,
      message: msg,
    }, requestProjectId);
  });
  if (!res) return;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted({
      ...res.run,
      requirementId: id,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
    }, requestStartedAt);
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "fix",
    });
  }

}

export async function reviseDecisionsAndDispatch(
  id: string,
  input: {
    selections: Array<{ id: string; selectedOptionId?: string | null; customAnswer?: string | null }>;
    expectedRevision: number;
    dispatchAgent?: boolean;
  },
): Promise<boolean> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(id)) return false;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.reviseDecisions(id, input, requestProjectId);
  });
  if (!res) return false;
  if (res.run && res.target) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: id,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
  }

  ui.showToastKey("decisions.revisedToast");
  return true;
}

export async function dispatchDesignReview(reqId: string): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  if (guardRequirementRunLock(reqId)) return;
  const scope = resolveRunScope();
  const ui = useUiStore.getState();
  let requestStartedAt = 0;
  const res = await runBusy(() => {
    requestStartedAt = Date.now();
    return api.triggerDesignReview(reqId, undefined, requestProjectId);
  });
  if (res) {
    useStreamStore.getState().setRunStarted(
      {
        ...res.run,
        requirementId: reqId,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectRoot ? { root: scope.projectRoot } : {}),
      },
      requestStartedAt,
    );
    ui.setDrawerOpen(true);
    ui.setDrawerTab("console");
    ui.showToastKey("toast.runStarted", {
      target: `${res.target.harness}/${res.target.model}${res.target.reasoningEffort ? ` [${res.target.reasoningEffort}]` : ""}`,
      action: "review",
    });

  }
}

export async function reviseFromDesignReview(detail: RequirementDetail): Promise<void> {
  const requestProjectId = useUiStore.getState().activeProjectId;
  const id = detail.state.id;
  if (guardRequirementRunLock(id)) return;
  const report = detail.state.designReviewReport;
  if (!report) return;
  const lines: string[] = [
    `请结合独立异构方案评审（${report.reviewerHarness}/${report.reviewerModel} · ${report.verdict}）的意见修订技术方案：`,
    `核心结论：${report.summary}`,
  ];
  if (report.findings && report.findings.length > 0) {
    lines.push("", "待修订方案要点：");
    for (const f of report.findings.slice(0, 12)) {
      lines.push(`- [${f.severity}] ${f.id} ${f.title}${f.detail ? `：${f.detail}` : ""}`);
      if (f.suggestion) lines.push(`  建议：${f.suggestion}`);
    }
  }
  const feedback = lines.join("\n").slice(0, 1950);
  const res = await runBusy(() =>
    api.requestChanges(id, {
      feedback,
      expectedRevision: detail.state.revision,
    }, requestProjectId),
  );
  if (res) {
    await triggerActiveRun(id, "design", { message: feedback, projectId: requestProjectId });
  }
}
