import { useMemo } from "react";
import type { ApprovalDecision, PendingApprovalItem } from "../../core/types.ts";
import { ApiClientError, api, type RunTraceResponse } from "../api.ts";
import {
  findActiveAskRun,
  findActiveThreadRun,
  findLockingRequirementRun,
  matchesRequirementRunScope,
  resolveRequirementRunScope,
} from "../state.ts";
import { useStreamStore, type ActiveRunItem, type LastAskErrorItem } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { resolveRunScope } from "./client.ts";
import { useHubStateQuery, useProjectQuery } from "./hub.ts";

/** 命令式读取最新运行状态，用于请求与组合流程在产生副作用前复查。 */
export function findRequirementLockingRun(requirementId: string, projectId?: string | null): ActiveRunItem | null {
  return (
    findLockingRequirementRun(Object.values(useStreamStore.getState().activeRuns), requirementId, resolveRunScope(projectId)) ??
    null
  );
}

export function guardRequirementRunLock(requirementId: string, projectId?: string | null): boolean {
  if (!findRequirementLockingRun(requirementId, projectId)) return false;
  useUiStore.getState().showToastKey("toast.agentRunning", undefined, true);
  return true;
}

/** 非阻塞审查专用：仅当存在非只读 review 的写任务（design/implement/fix）运行时才加锁。 */
export function findRequirementWriteLockRun(requirementId: string, projectId?: string | null): ActiveRunItem | null {
  const run = findRequirementLockingRun(requirementId, projectId);
  if (!run || run.action === "review") return null;
  return run;
}

export function guardRequirementWriteLock(requirementId: string, projectId?: string | null): boolean {
  if (!findRequirementWriteLockRun(requirementId, projectId)) return false;
  useUiStore.getState().showToastKey("toast.agentRunning", undefined, true);
  return true;
}

/** 命令式读取当前需求独立的只读研讨（ask）运行状态。 */
export function findRequirementAskRun(requirementId: string, projectId?: string | null): ActiveRunItem | null {
  return (
    findActiveAskRun(Object.values(useStreamStore.getState().activeRuns), requirementId, resolveRunScope(projectId)) ??
    null
  );
}

export function guardRequirementAskLock(requirementId: string, projectId?: string | null): boolean {
  if (!findRequirementAskRun(requirementId, projectId)) return false;
  useUiStore.getState().showToastKey("toast.askRunning", undefined, true);
  return true;
}

/** 详情页及其弹窗共用的响应式运行期限制判定（主任务轨，不含 ask）。 */
export function useRequirementRunLock(requirementId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    return findLockingRequirementRun(Object.values(activeRuns), requirementId, scope) ?? null;
  }, [activeRuns, requirementId, scope]);
}

/** 右侧研讨区专用的响应式只读探讨（ask）运行判定，与主任务轨完全独立。 */
export function useRequirementAskRun(requirementId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    return findActiveAskRun(Object.values(activeRuns), requirementId, scope) ?? null;
  }, [activeRuns, requirementId, scope]);
}

/** 右侧研讨区专用的响应式 ask 失败/取消状态，按当前项目作用域严格隔离。 */
export function useRequirementAskError(requirementId: string | null): LastAskErrorItem | null {
  const lastAskErrorByReq = useStreamStore((s) => s.lastAskErrorByReq);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!requirementId) return null;
    for (const item of Object.values(lastAskErrorByReq)) {
      if (!item || (item.reqId && item.reqId !== requirementId)) continue;
      if (matchesRequirementRunScope(item, scope)) return item;
    }
    return null;
  }, [lastAskErrorByReq, requirementId, scope]);
}

export function findActiveProjectThreadRun(threadId: string | null, projectId?: string | null): ActiveRunItem | null {
  if (!threadId) return null;
  return (
    findActiveThreadRun(Object.values(useStreamStore.getState().activeRuns), threadId, resolveRunScope(projectId)) ??
    null
  );
}

export function useThreadRun(threadId: string | null): ActiveRunItem | null {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!threadId) return null;
    return findActiveThreadRun(Object.values(activeRuns), threadId, scope) ?? null;
  }, [activeRuns, threadId, scope]);
}

export function useThreadRunError(threadId: string | null): LastAskErrorItem | null {
  const lastThreadErrorByThread = useStreamStore((s) => s.lastThreadErrorByThread);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const projectKey = activeProjectId ?? hub?.activeProjectId ?? null;
  const { data: project } = useProjectQuery(projectKey);
  const scope = useMemo(
    () =>
      resolveRequirementRunScope({
        activeProjectId,
        hubActiveProjectId: hub?.activeProjectId,
        projectRoot: project?.root,
        projects: hub?.projects,
      }),
    [activeProjectId, hub?.activeProjectId, hub?.projects, project?.root],
  );
  return useMemo(() => {
    if (!threadId) return null;
    for (const item of Object.values(lastThreadErrorByThread)) {
      if (!item || (item.threadId && item.threadId !== threadId)) continue;
      if (matchesRequirementRunScope(item, scope)) return item;
    }
    return null;
  }, [lastThreadErrorByThread, threadId, scope]);
}

const traceHydrationInFlight = new Map<string, Promise<void>>();
const logHydrationInFlight = new Map<string, Promise<void>>();

function resolveRequestProjectId(projectId?: string | null): string | null | undefined {
  return projectId !== undefined ? projectId : useUiStore.getState().activeProjectId;
}

export async function hydrateRunLog(reqId: string, runId: string, force = false, projectId?: string | null): Promise<void> {
  if (!reqId || !runId) return;
  const stream = useStreamStore.getState();
  if (!force && stream.logHydrated[runId]) return;
  const existing = logHydrationInFlight.get(runId);
  if (existing) return existing;
  const requestProjectId = resolveRequestProjectId(projectId);
  const task = (async () => {
    try {
      for (;;) {
        const before = useStreamStore.getState();
        const version = before.runDataVersions[runId] ?? 0;
        const logBefore = before.liveRunLogs[runId] ?? "";
        const res = await api.getAgentRunLog(reqId, runId, requestProjectId);
        const currentState = useStreamStore.getState();
        const current = currentState.liveRunLogs[runId] ?? "";
        const extendsSnapshot = current.startsWith(res.log);
        const unmatchedChunks = current !== logBefore && !extendsSnapshot && !res.log.startsWith(current);
        const hydrated = (currentState.runDataVersions[runId] ?? 0) === version && !unmatchedChunks;
        currentState.setRunLogFull(runId, extendsSnapshot ? current : res.log, hydrated);
        if (hydrated || useUiStore.getState().selectedId !== reqId) return;
        // A skipped chunk or a non-prefix live tail raced with the snapshot.
        // The authoritative prefix is now installed; fetch the missing tail.
      }
    } catch {
      // A failed snapshot must not mark known-incomplete data as hydrated.
    } finally {
      logHydrationInFlight.delete(runId);
    }
  })();
  logHydrationInFlight.set(runId, task);
  return task;
}

function hydrateTrace(
  runId: string,
  incremental: boolean,
  fetchPage: (afterSeq: number) => Promise<RunTraceResponse>,
  isVisible: () => boolean,
): Promise<void> {
  const existing = traceHydrationInFlight.get(runId);
  if (existing) return existing;
  const task = (async () => {
    try {
      for (;;) {
        const stream = useStreamStore.getState();
        const version = stream.runDataVersions[runId] ?? 0;
        const prev = stream.runTraces[runId];
        // Live events can advance lastSeq past a skipped range. Only a complete
        // hydrated trace is a safe starting point for incremental recovery.
        let afterSeq = incremental && prev?.hydrated ? prev.lastSeq : 0;
        for (;;) {
          const res = await fetchPage(afterSeq);
          const current = useStreamStore.getState();
          const complete = !res.hasMore;
          current.applyTraceSnapshot(runId, res, complete && (current.runDataVersions[runId] ?? 0) === version);
          if (complete) break;
          if (res.events.length === 0 || res.nextSeq <= afterSeq) return;
          afterSeq = res.nextSeq;
        }
        if ((useStreamStore.getState().runDataVersions[runId] ?? 0) === version || !isVisible()) return;
      }
    } catch {
      // Keep incomplete traces stale so reopening the pane can recover them.
    } finally {
      traceHydrationInFlight.delete(runId);
    }
  })();
  traceHydrationInFlight.set(runId, task);
  return task;
}

export async function hydrateRunTrace(reqId: string, runId: string, incremental = false, projectId?: string | null): Promise<void> {
  if (!reqId || !runId) return;
  const requestProjectId = resolveRequestProjectId(projectId);
  return hydrateTrace(
    runId,
    incremental,
    (afterSeq) => api.getAgentRunTrace(reqId, runId, afterSeq, 2000, requestProjectId),
    () => useUiStore.getState().selectedId === reqId,
  );
}

export async function hydrateThreadRunTrace(threadId: string, runId: string, incremental = false, projectId?: string | null): Promise<void> {
  if (!threadId || !runId) return;
  const requestProjectId = resolveRequestProjectId(projectId);
  return hydrateTrace(
    runId,
    incremental,
    (afterSeq) => api.getThreadRunTrace(threadId, runId, afterSeq, 2000, requestProjectId),
    () => true,
  );
}

export async function steerRequirementRunAction(
  reqId: string,
  runId: string,
  text: string,
  projectId?: string | null,
): Promise<{ ok: boolean }> {
  const clean = text.trim();
  if (!reqId || !runId || !clean) return { ok: false };
  const requestProjectId = resolveRequestProjectId(projectId);
  try {
    await api.steerRequirementRun(reqId, runId, clean, requestProjectId);
    return { ok: true };
  } catch (err) {
    useUiStore.getState().showToastError(err);
    return { ok: false };
  }
}

let pendingApprovalsInFlight: Promise<void> | null = null;

export function hydratePendingApprovals(): Promise<void> {
  if (pendingApprovalsInFlight) return pendingApprovalsInFlight;
  const snapshotStartedAt = Date.now();
  pendingApprovalsInFlight = api
    .listPendingApprovals({ scope: "all" })
    .then((res) => {
      useStreamStore.getState().syncPendingApprovals(res.approvals, snapshotStartedAt);
    })
    .catch(() => {
      // 审批快照拉取失败不清空已有实时状态，等待下次同步。
    })
    .finally(() => {
      pendingApprovalsInFlight = null;
    });
  return pendingApprovalsInFlight;
}

export async function resolveRunApprovalAction(
  item: Pick<PendingApprovalItem, "approvalId" | "runId" | "ruleKey" | "projectId">,
  decision: ApprovalDecision,
  reason?: string,
): Promise<{ ok: boolean; conflict?: boolean }> {
  const trimmedReason = reason?.trim();
  try {
    const res = await api.resolveRunApproval(
      item.runId,
      item.approvalId,
      { decision, ...(trimmedReason ? { reason: trimmedReason } : {}) },
      item.projectId,
    );
    const stream = useStreamStore.getState();
    const resolvedIds =
      Array.isArray(res.resolvedApprovalIds) && res.resolvedApprovalIds.length > 0
        ? res.resolvedApprovalIds
        : [item.approvalId];
    for (const resolvedId of resolvedIds) {
      stream.resolvePendingApproval(item.runId, resolvedId);
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof ApiClientError && err.code === "revision_conflict") {
      useStreamStore.getState().resolvePendingApproval(item.runId, item.approvalId);
      void hydratePendingApprovals();
      useUiStore.getState().showToastError(err);
      return { ok: false, conflict: true };
    }
    useUiStore.getState().showToastError(err);
    return { ok: false };
  }
}
