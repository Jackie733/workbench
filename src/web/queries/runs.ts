import { useMemo } from "react";
import { api } from "../api.ts";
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

export async function hydrateRunLog(reqId: string, runId: string, force = false, projectId?: string | null): Promise<void> {
  if (!reqId || !runId) return;
  const stream = useStreamStore.getState();
  if (!force && stream.logHydrated[runId]) return;
  const existing = logHydrationInFlight.get(runId);
  if (existing) return existing;
  const task = (async () => {
    const requestProjectId = projectId !== undefined ? projectId : useUiStore.getState().activeProjectId;
    try {
      const res = await api.getAgentRunLog(reqId, runId, requestProjectId);
      useStreamStore.getState().setRunLogFull(runId, res.log, true);
    } catch {
      // Mark hydrated when missing on disk so UI does not spin forever.
      const prev = useStreamStore.getState().liveRunLogs[runId] ?? "";
      useStreamStore.getState().setRunLogFull(runId, prev, true);
    } finally {
      logHydrationInFlight.delete(runId);
    }
  })();
  logHydrationInFlight.set(runId, task);
  return task;
}

export async function hydrateRunTrace(reqId: string, runId: string, incremental = false, projectId?: string | null): Promise<void> {
  if (!reqId || !runId) return;
  const inflightKey = `${runId}:${incremental ? "inc" : "full"}`;
  const existing = traceHydrationInFlight.get(inflightKey);
  if (existing) return existing;
  const task = (async () => {
    const requestProjectId = projectId !== undefined ? projectId : useUiStore.getState().activeProjectId;
    try {
      const stream = useStreamStore.getState();
      const prev = stream.runTraces[runId];
      let afterSeq = incremental && prev ? prev.lastSeq : 0;
      let append = incremental && Boolean(prev);
      for (let page = 0; page < 8; page += 1) {
        const res = await api.getAgentRunTrace(reqId, runId, afterSeq, 2000, requestProjectId);
        useStreamStore.getState().applyTraceSnapshot(runId, res, append);
        if (!res.hasMore || res.events.length === 0) break;
        afterSeq = res.nextSeq;
        append = true;
      }
    } catch {
      const prev = useStreamStore.getState().runTraces[runId];
      if (!prev) {
        useStreamStore.getState().applyTraceSnapshot(runId, { events: [], nextSeq: 0, hasTrace: false }, false);
      }
    } finally {
      traceHydrationInFlight.delete(inflightKey);
    }
  })();
  traceHydrationInFlight.set(inflightKey, task);
  return task;
}

export async function hydrateThreadRunTrace(threadId: string, runId: string, incremental = false, projectId?: string | null): Promise<void> {
  if (!threadId || !runId) return;
  const inflightKey = `thread:${threadId}:${runId}:${incremental ? "inc" : "full"}`;
  const existing = traceHydrationInFlight.get(inflightKey);
  if (existing) return existing;
  const task = (async () => {
    const requestProjectId = projectId !== undefined ? projectId : useUiStore.getState().activeProjectId;
    try {
      const stream = useStreamStore.getState();
      const prev = stream.runTraces[runId];
      let afterSeq = incremental && prev ? prev.lastSeq : 0;
      let append = incremental && Boolean(prev);
      for (let page = 0; page < 8; page += 1) {
        const res = await api.getThreadRunTrace(threadId, runId, afterSeq, 2000, requestProjectId);
        useStreamStore.getState().applyTraceSnapshot(runId, res, append);
        if (!res.hasMore || res.events.length === 0) break;
        afterSeq = res.nextSeq;
        append = true;
      }
    } catch {
      const prev = useStreamStore.getState().runTraces[runId];
      if (!prev) {
        useStreamStore.getState().applyTraceSnapshot(runId, { events: [], nextSeq: 0, hasTrace: false }, false);
      }
    } finally {
      traceHydrationInFlight.delete(inflightKey);
    }
  })();
  traceHydrationInFlight.set(inflightKey, task);
  return task;
}
