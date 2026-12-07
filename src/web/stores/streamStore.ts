import { create } from "zustand";
import type {
  AgentRunRecord,
  DriverCapabilities,
  PendingApprovalItem,
  PendingElicitationItem,
  RunTraceEvent,
} from "../../core/types.ts";

export type ActiveRunItem = AgentRunRecord & {
  requirementId: string;
  threadId?: string;
  root?: string;
  projectId?: string;
  capabilities?: DriverCapabilities;
  waitingApprovalCount?: number;
};

export interface RunTraceState {
  events: RunTraceEvent[];
  lastSeq: number;
  hydrated: boolean;
  hasTrace: boolean;
  loading?: boolean;
}

export interface LiveStreamDelta {
  text: string;
  thinking: string;
}

export interface AskPromptRecord {
  reqId: string;
  threadId?: string;
  message: string;
  anchor?: string;
  forceFreshSession?: boolean;
  projectId?: string;
  root?: string;
}

export interface LastAskErrorItem {
  reqId?: string;
  threadId?: string;
  runId: string;
  status: "failed" | "cancelled";
  errorSummary?: string;
  message: string;
  anchor?: string;
  harness?: string;
  model?: string;
  projectId?: string;
  root?: string;
  at: number;
}

export interface StreamStoreState {
  activeRuns: Record<string, ActiveRunItem>;
  /** 已结束的运行编号；用于防止迟到的启动响应或旧 Hub 快照重新加锁。 */
  finishedRuns: Record<string, true>;
  /** 运行事件到达本地的时间；快照请求发出后才到达的事件不受旧快照影响。 */
  locallyStartedRuns: Record<string, number>;
  /** 已应用的最新快照请求时间；更早发出的快照不得回滚更新的状态。 */
  lastSnapshotStartedAt: number;
  /** 按 runId 分组的待处理人工审批卡片列表。 */
  pendingApprovalsByRun: Record<string, PendingApprovalItem[]>;
  /** 已解决或已取消的 approvalId 集合，防止迟到快照复活已处理卡片。 */
  resolvedApprovals: Record<string, true>;
  /** 实时 WS 收到审批请求的时间戳，用于快照回滚守卫。 */
  locallyRequestedApprovals: Record<string, number>;
  /** 已应用的最新待审批快照请求时间。 */
  lastApprovalsSnapshotStartedAt: number;
  /** 按 runId 分组的待回答交互提问卡片列表（ACP elicitation）。 */
  pendingElicitationsByRun: Record<string, PendingElicitationItem[]>;
  /** 已处理的 elicitationId 集合，防止迟到快照复活已处理卡片。 */
  resolvedElicitations: Record<string, true>;
  /** 实时 WS 收到提问的时间戳，用于快照回滚守卫。 */
  locallyRequestedElicitations: Record<string, number>;
  /** 已应用的最新待提问快照请求时间。 */
  lastElicitationsSnapshotStartedAt: number;
  liveRunLogs: Record<string, string>;
  /** 内存态 token 级流式增量缓冲（按 runId 隔离，收到对应完整 trace event 或 run 结束时自动清空）。 */
  liveStreamDeltas: Record<string, LiveStreamDelta>;
  /** 最近发起的 ask 提示词索引，用于在失败/中止时提供一键重试卡片。 */
  askPromptsByRun: Record<string, AskPromptRecord>;
  lastAskErrorByReq: Record<string, LastAskErrorItem | null>;
  lastThreadErrorByThread: Record<string, LastAskErrorItem | null>;
  logHydrated: Record<string, boolean>;
  /** Incremented for skipped data, including while an older hydration is in flight. */
  runDataVersions: Record<string, number>;
  runTraces: Record<string, RunTraceState>;
  liveRunMetrics: Record<string, Partial<AgentRunRecord>>;
  selectedRunByReq: Record<string, string | null>;

  syncActiveRuns: (runs: ActiveRunItem[], snapshotStartedAt?: number) => void;
  setRunStarted: (run: ActiveRunItem, requestStartedAt?: number) => void;
  syncPendingApprovals: (approvals: PendingApprovalItem[], snapshotStartedAt?: number) => void;
  upsertPendingApproval: (item: PendingApprovalItem, receivedAt?: number) => void;
  resolvePendingApproval: (runId: string, approvalId: string) => void;
  syncPendingElicitations: (elicitations: PendingElicitationItem[], snapshotStartedAt?: number) => void;
  upsertPendingElicitation: (item: PendingElicitationItem, receivedAt?: number) => void;
  resolvePendingElicitation: (runId: string, elicitationId: string) => void;
  appendRunLog: (runId: string, chunk: string) => void;
  appendRunDelta: (runId: string, channel: "text" | "thinking", delta: string) => void;
  clearRunDelta: (runId: string, channel?: "text" | "thinking") => void;
  recordAskPrompt: (runId: string, prompt: AskPromptRecord) => void;
  setLastAskError: (
    reqId: string,
    item: LastAskErrorItem | null,
    scope?: { projectId?: string; root?: string },
  ) => void;
  setLastThreadError: (
    threadId: string,
    item: LastAskErrorItem | null,
    scope?: { projectId?: string; root?: string },
  ) => void;
  setRunLogFull: (runId: string, log: string, hydrated?: boolean) => void;
  applyTraceSnapshot: (
    runId: string,
    res: { events: RunTraceEvent[]; nextSeq: number; hasTrace: boolean },
    hydrated?: boolean,
  ) => void;
  pushTraceEvent: (runId: string, ev: RunTraceEvent) => void;
  flushStreamBatch: (batch: {
    logs?: Record<string, string>;
    deltas?: Record<string, { text?: string; thinking?: string }>;
    events?: Record<string, RunTraceEvent[]>;
    metrics?: Record<string, Partial<AgentRunRecord>>;
  }) => void;
  markRunDataStale: (runId: string) => void;
  updateLiveMetrics: (runId: string, metrics: Partial<AgentRunRecord>) => void;
  markRunFinished: (runId: string) => void;
  setSelectedRunForReq: (reqId: string, runId: string | null) => void;
}

function makeAskErrorKey(reqId: string, projectId?: string, root?: string): string {
  return `${projectId || root || "local"}::${reqId}`;
}

function matchesAskErrorEntry(
  entry: LastAskErrorItem | null | undefined,
  targetId: string,
  scope?: { projectId?: string; root?: string },
  isThread = false,
): boolean {
  if (!entry) return false;
  const entryTargetId = isThread ? entry.threadId : entry.reqId;
  if (entryTargetId && entryTargetId !== targetId) return false;
  if (!scope || (!scope.projectId && !scope.root)) return true;
  if (scope.projectId && entry.projectId) return entry.projectId === scope.projectId;
  if (scope.root && entry.root) return entry.root === scope.root;
  return !entry.projectId && !entry.root;
}

function filterOutAskError(
  prev: Record<string, LastAskErrorItem | null>,
  targetId: string,
  scope?: { projectId?: string; root?: string },
  isThread = false,
): Record<string, LastAskErrorItem | null> {
  const next: Record<string, LastAskErrorItem | null> = {};
  const exactKey = makeAskErrorKey(targetId, scope?.projectId, scope?.root);
  for (const [k, v] of Object.entries(prev)) {
    if (k === exactKey || k === targetId || k.endsWith(`::${targetId}`)) {
      if (v && !matchesAskErrorEntry(v, targetId, scope, isThread)) {
        next[k] = v;
      }
      continue;
    }
    next[k] = v;
  }
  return next;
}

function mergeEventsSorted(existing: RunTraceEvent[], incoming: RunTraceEvent[]): RunTraceEvent[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, RunTraceEvent>();
  for (const ev of existing) bySeq.set(ev.seq, ev);
  for (const ev of incoming) bySeq.set(ev.seq, ev);
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export const useStreamStore = create<StreamStoreState>((set) => ({
  activeRuns: {},
  finishedRuns: {},
  locallyStartedRuns: {},
  lastSnapshotStartedAt: 0,
  pendingApprovalsByRun: {},
  resolvedApprovals: {},
  locallyRequestedApprovals: {},
  lastApprovalsSnapshotStartedAt: 0,
  pendingElicitationsByRun: {},
  resolvedElicitations: {},
  locallyRequestedElicitations: {},
  lastElicitationsSnapshotStartedAt: 0,
  liveRunLogs: {},
  liveStreamDeltas: {},
  askPromptsByRun: {},
  lastAskErrorByReq: {},
  lastThreadErrorByThread: {},
  logHydrated: {},
  runDataVersions: {},
  runTraces: {},
  liveRunMetrics: {},
  selectedRunByReq: {},

  syncActiveRuns: (runs, snapshotStartedAt = Date.now()) =>
    set((s) => {
      // 更早发出的快照可能晚到；不得用它回滚已经应用的新快照。
      if (snapshotStartedAt < s.lastSnapshotStartedAt) return s;
      const nextActive: Record<string, ActiveRunItem> = {};
      for (const r of runs) {
        // 旧快照可能仍包含已经结束的运行，结束标记优先于快照。
        if (s.finishedRuns[r.id]) continue;
        const liveMetrics = s.liveRunMetrics[r.id];
        const prevCaps = s.activeRuns[r.id]?.capabilities;
        const withCaps = !r.capabilities && prevCaps ? { ...r, capabilities: prevCaps } : r;
        nextActive[r.id] = liveMetrics ? { ...withCaps, ...liveMetrics } : withCaps;
      }
      const nextLocallyStarted: Record<string, number> = {};
      for (const [id, run] of Object.entries(s.activeRuns)) {
        if (nextActive[id] || s.finishedRuns[id]) continue;
        const receivedAt = s.locallyStartedRuns[id];
        // 快照请求发出后才观察到的运行事件不被该快照回滚。
        if (receivedAt !== undefined && receivedAt >= snapshotStartedAt) {
          nextActive[id] = run;
          nextLocallyStarted[id] = receivedAt;
        }
      }
      return {
        activeRuns: nextActive,
        locallyStartedRuns: nextLocallyStarted,
        lastSnapshotStartedAt: snapshotStartedAt,
      };
    }),

  setRunStarted: (run, requestStartedAt) =>
    set((s) => {
      // HTTP 调度响应可能晚于 WebSocket 结束事件；已结束的运行不再加锁。
      if (s.finishedRuns[run.id]) return s;
      // 调度请求之后发出并已应用的新快照不含该运行：迟到的响应不得重新加锁。
      if (requestStartedAt !== undefined && requestStartedAt < s.lastSnapshotStartedAt && !s.activeRuns[run.id]) {
        return s;
      }
      const hasPrimarySelected = Boolean(
        run.requirementId &&
          (s.selectedRunByReq[run.requirementId] ||
            Object.values(s.activeRuns).some((r) => r.requirementId === run.requirementId && r.action !== "ask")),
      );
      const shouldSelectRun = Boolean(run.requirementId) && (run.action !== "ask" || !hasPrimarySelected);
      const existingCaps = s.activeRuns[run.id]?.capabilities;
      const mergedRun: ActiveRunItem = !run.capabilities && existingCaps ? { ...run, capabilities: existingCaps } : run;
      return {
        activeRuns: { ...s.activeRuns, [run.id]: mergedRun },
        locallyStartedRuns: { ...s.locallyStartedRuns, [run.id]: Date.now() },
        liveRunLogs: { ...s.liveRunLogs, [run.id]: s.liveRunLogs[run.id] ?? "" },
        liveStreamDeltas: {
          ...s.liveStreamDeltas,
          [run.id]: s.liveStreamDeltas[run.id] ?? { text: "", thinking: "" },
        },
        runTraces: {
          ...s.runTraces,
          [run.id]: s.runTraces[run.id] ?? { events: [], lastSeq: 0, hydrated: false, hasTrace: true },
        },
        ...(shouldSelectRun ? { selectedRunByReq: { ...s.selectedRunByReq, [run.requirementId]: run.id } } : {}),
      };
    }),

  syncPendingApprovals: (approvals, snapshotStartedAt = Date.now()) =>
    set((s) => {
      if (snapshotStartedAt < s.lastApprovalsSnapshotStartedAt) return s;
      const byId = new Map<string, PendingApprovalItem>();
      for (const item of approvals) {
        if (s.resolvedApprovals[item.approvalId] || s.finishedRuns[item.runId]) continue;
        byId.set(item.approvalId, item);
      }
      const nextLocallyRequested: Record<string, number> = {};
      for (const list of Object.values(s.pendingApprovalsByRun)) {
        for (const existing of list) {
          if (s.resolvedApprovals[existing.approvalId] || s.finishedRuns[existing.runId]) continue;
          const receivedAt = s.locallyRequestedApprovals[existing.approvalId];
          if (receivedAt !== undefined && receivedAt >= snapshotStartedAt) {
            if (!byId.has(existing.approvalId)) {
              byId.set(existing.approvalId, existing);
            }
            nextLocallyRequested[existing.approvalId] = receivedAt;
          }
        }
      }
      const nextByRun: Record<string, PendingApprovalItem[]> = {};
      for (const item of byId.values()) {
        const arr = nextByRun[item.runId] ?? [];
        arr.push(item);
        nextByRun[item.runId] = arr;
      }
      for (const arr of Object.values(nextByRun)) {
        arr.sort((a, b) => a.requestedAt - b.requestedAt || a.approvalId.localeCompare(b.approvalId));
      }
      const nextActive: Record<string, ActiveRunItem> = {};
      for (const [runId, run] of Object.entries(s.activeRuns)) {
        nextActive[runId] = { ...run, waitingApprovalCount: nextByRun[runId]?.length ?? 0 };
      }
      return {
        pendingApprovalsByRun: nextByRun,
        locallyRequestedApprovals: nextLocallyRequested,
        lastApprovalsSnapshotStartedAt: snapshotStartedAt,
        activeRuns: nextActive,
      };
    }),

  upsertPendingApproval: (item, receivedAt = Date.now()) =>
    set((s) => {
      if (s.resolvedApprovals[item.approvalId] || s.finishedRuns[item.runId]) return s;
      const prevList = s.pendingApprovalsByRun[item.runId] ?? [];
      const filtered = prevList.filter((existing) => existing.approvalId !== item.approvalId);
      const nextList = [...filtered, item].sort(
        (a, b) => a.requestedAt - b.requestedAt || a.approvalId.localeCompare(b.approvalId),
      );
      const existingRun = s.activeRuns[item.runId];
      return {
        pendingApprovalsByRun: {
          ...s.pendingApprovalsByRun,
          [item.runId]: nextList,
        },
        locallyRequestedApprovals: {
          ...s.locallyRequestedApprovals,
          [item.approvalId]: receivedAt,
        },
        ...(existingRun
          ? {
              activeRuns: {
                ...s.activeRuns,
                [item.runId]: { ...existingRun, waitingApprovalCount: nextList.length },
              },
            }
          : {}),
      };
    }),

  resolvePendingApproval: (runId, approvalId) =>
    set((s) => {
      const nextResolved: Record<string, true> = { ...s.resolvedApprovals, [approvalId]: true };
      const nextLocallyRequested = { ...s.locallyRequestedApprovals };
      delete nextLocallyRequested[approvalId];
      const nextByRun: Record<string, PendingApprovalItem[]> = { ...s.pendingApprovalsByRun };
      const targetRunIds = runId ? [runId] : Object.keys(nextByRun);
      let nextActive = s.activeRuns;
      for (const rid of targetRunIds) {
        const list = nextByRun[rid];
        if (!list) continue;
        const filtered = list.filter((item) => item.approvalId !== approvalId);
        if (filtered.length === list.length) continue;
        if (filtered.length === 0) {
          delete nextByRun[rid];
        } else {
          nextByRun[rid] = filtered;
        }
        if (nextActive[rid]) {
          nextActive = {
            ...nextActive,
            [rid]: { ...nextActive[rid]!, waitingApprovalCount: filtered.length },
          };
        }
      }
      return {
        pendingApprovalsByRun: nextByRun,
        resolvedApprovals: nextResolved,
        locallyRequestedApprovals: nextLocallyRequested,
        activeRuns: nextActive,
      };
    }),

  syncPendingElicitations: (elicitations, snapshotStartedAt = Date.now()) =>
    set((s) => {
      if (snapshotStartedAt < s.lastElicitationsSnapshotStartedAt) return s;
      const byId = new Map<string, PendingElicitationItem>();
      for (const item of elicitations) {
        if (s.resolvedElicitations[item.elicitationId] || s.finishedRuns[item.runId]) continue;
        byId.set(item.elicitationId, item);
      }
      const nextLocallyRequested: Record<string, number> = {};
      for (const list of Object.values(s.pendingElicitationsByRun)) {
        for (const existing of list) {
          if (s.resolvedElicitations[existing.elicitationId] || s.finishedRuns[existing.runId]) continue;
          const receivedAt = s.locallyRequestedElicitations[existing.elicitationId];
          if (receivedAt !== undefined && receivedAt >= snapshotStartedAt) {
            if (!byId.has(existing.elicitationId)) {
              byId.set(existing.elicitationId, existing);
            }
            nextLocallyRequested[existing.elicitationId] = receivedAt;
          }
        }
      }
      const nextByRun: Record<string, PendingElicitationItem[]> = {};
      for (const item of byId.values()) {
        const arr = nextByRun[item.runId] ?? [];
        arr.push(item);
        nextByRun[item.runId] = arr;
      }
      for (const arr of Object.values(nextByRun)) {
        arr.sort((a, b) => a.requestedAt - b.requestedAt || a.elicitationId.localeCompare(b.elicitationId));
      }
      return {
        pendingElicitationsByRun: nextByRun,
        locallyRequestedElicitations: nextLocallyRequested,
        lastElicitationsSnapshotStartedAt: snapshotStartedAt,
      };
    }),

  upsertPendingElicitation: (item, receivedAt = Date.now()) =>
    set((s) => {
      if (s.resolvedElicitations[item.elicitationId] || s.finishedRuns[item.runId]) return s;
      const prevList = s.pendingElicitationsByRun[item.runId] ?? [];
      const filtered = prevList.filter((existing) => existing.elicitationId !== item.elicitationId);
      const nextList = [...filtered, item].sort(
        (a, b) => a.requestedAt - b.requestedAt || a.elicitationId.localeCompare(b.elicitationId),
      );
      return {
        pendingElicitationsByRun: {
          ...s.pendingElicitationsByRun,
          [item.runId]: nextList,
        },
        locallyRequestedElicitations: {
          ...s.locallyRequestedElicitations,
          [item.elicitationId]: receivedAt,
        },
      };
    }),

  resolvePendingElicitation: (runId, elicitationId) =>
    set((s) => {
      const nextResolved: Record<string, true> = { ...s.resolvedElicitations, [elicitationId]: true };
      const nextLocallyRequested = { ...s.locallyRequestedElicitations };
      delete nextLocallyRequested[elicitationId];
      const nextByRun: Record<string, PendingElicitationItem[]> = { ...s.pendingElicitationsByRun };
      const targetRunIds = runId ? [runId] : Object.keys(nextByRun);
      for (const rid of targetRunIds) {
        const list = nextByRun[rid];
        if (!list) continue;
        const filtered = list.filter((item) => item.elicitationId !== elicitationId);
        if (filtered.length === list.length) continue;
        if (filtered.length === 0) {
          delete nextByRun[rid];
        } else {
          nextByRun[rid] = filtered;
        }
      }
      return {
        pendingElicitationsByRun: nextByRun,
        resolvedElicitations: nextResolved,
        locallyRequestedElicitations: nextLocallyRequested,
      };
    }),

  appendRunLog: (runId, chunk) =>
    set((s) => ({
      liveRunLogs: {
        ...s.liveRunLogs,
        [runId]: (s.liveRunLogs[runId] ?? "") + chunk,
      },
    })),

  appendRunDelta: (runId, channel, delta) =>
    set((s) => {
      if (!delta) return s;
      const prev = s.liveStreamDeltas[runId] ?? { text: "", thinking: "" };
      return {
        liveStreamDeltas: {
          ...s.liveStreamDeltas,
          [runId]: {
            ...prev,
            [channel]: prev[channel] + delta,
          },
        },
      };
    }),

  clearRunDelta: (runId, channel) =>
    set((s) => {
      const prev = s.liveStreamDeltas[runId];
      if (!prev) return s;
      if (!channel) {
        const next = { ...s.liveStreamDeltas };
        delete next[runId];
        return { liveStreamDeltas: next };
      }
      if (!prev[channel]) return s;
      return {
        liveStreamDeltas: {
          ...s.liveStreamDeltas,
          [runId]: { ...prev, [channel]: "" },
        },
      };
    }),

  recordAskPrompt: (runId, prompt) =>
    set((s) => ({
      askPromptsByRun: { ...s.askPromptsByRun, [runId]: prompt },
      lastAskErrorByReq: prompt.reqId
        ? filterOutAskError(s.lastAskErrorByReq, prompt.reqId, {
            projectId: prompt.projectId,
            root: prompt.root,
          })
        : s.lastAskErrorByReq,
      lastThreadErrorByThread: prompt.threadId
        ? filterOutAskError(s.lastThreadErrorByThread, prompt.threadId, {
            projectId: prompt.projectId,
            root: prompt.root,
          }, true)
        : s.lastThreadErrorByThread,
    })),

  setLastAskError: (reqId, item, scope) =>
    set((s) => {
      const effectiveScope = {
        projectId: item?.projectId ?? scope?.projectId,
        root: item?.root ?? scope?.root,
      };
      const cleaned = filterOutAskError(s.lastAskErrorByReq, reqId, effectiveScope);
      if (!item) {
        return { lastAskErrorByReq: cleaned };
      }
      const key = makeAskErrorKey(reqId, effectiveScope.projectId, effectiveScope.root);
      return {
        lastAskErrorByReq: {
          ...cleaned,
          [key]: { ...item, reqId: item.reqId ?? reqId },
        },
      };
    }),

  setLastThreadError: (threadId, item, scope) =>
    set((s) => {
      const effectiveScope = {
        projectId: item?.projectId ?? scope?.projectId,
        root: item?.root ?? scope?.root,
      };
      const cleaned = filterOutAskError(s.lastThreadErrorByThread, threadId, effectiveScope, true);
      if (!item) {
        return { lastThreadErrorByThread: cleaned };
      }
      const key = makeAskErrorKey(threadId, effectiveScope.projectId, effectiveScope.root);
      return {
        lastThreadErrorByThread: {
          ...cleaned,
          [key]: { ...item, threadId: item.threadId ?? threadId },
        },
      };
    }),

  setRunLogFull: (runId, log, hydrated = true) =>
    set((s) => ({
      liveRunLogs: { ...s.liveRunLogs, [runId]: log },
      logHydrated: { ...s.logHydrated, [runId]: hydrated },
    })),

  applyTraceSnapshot: (runId, res, hydrated = true) =>
    set((s) => {
      const prev = s.runTraces[runId];
      // Run events are immutable; preserve live events received during the request.
      const merged = mergeEventsSorted(prev?.events ?? [], res.events);
      const maxSeq = merged.length > 0 ? merged[merged.length - 1]!.seq : 0;
      const lastSeq = Math.max(prev?.lastSeq ?? 0, res.nextSeq, maxSeq);
      return {
        runTraces: {
          ...s.runTraces,
          [runId]: {
            events: merged,
            lastSeq,
            hydrated,
            hasTrace: res.hasTrace || merged.length > 0,
            loading: false,
          },
        },
      };
    }),

  pushTraceEvent: (runId, ev) =>
    set((s) => {
      const prev = s.runTraces[runId] ?? { events: [], lastSeq: 0, hydrated: false, hasTrace: true };
      const lastEvent = prev.events[prev.events.length - 1];
      let nextEvents: RunTraceEvent[];
      if (!lastEvent || ev.seq > lastEvent.seq) {
        nextEvents = [...prev.events, ev];
      } else {
        if (prev.events.some((item) => item.seq === ev.seq)) return s;
        nextEvents = mergeEventsSorted(prev.events, [ev]);
      }
      const prevDelta = s.liveStreamDeltas[runId];
      const shouldClearText = ev.type === "assistant.message" && Boolean(prevDelta?.text);
      const shouldClearThinking = ev.type === "thinking" && Boolean(prevDelta?.thinking);
      return {
        runTraces: {
          ...s.runTraces,
          [runId]: {
            ...prev,
            events: nextEvents,
            lastSeq: Math.max(prev.lastSeq, ev.seq),
            hasTrace: true,
          },
        },
        ...(shouldClearText || shouldClearThinking
          ? {
              liveStreamDeltas: {
                ...s.liveStreamDeltas,
                [runId]: {
                  text: shouldClearText ? "" : (prevDelta?.text ?? ""),
                  thinking: shouldClearThinking ? "" : (prevDelta?.thinking ?? ""),
                },
              },
            }
          : {}),
      };
    }),

  flushStreamBatch: (batch) =>
    set((s) => {
      const hasLogs = batch.logs && Object.keys(batch.logs).length > 0;
      const hasDeltas = batch.deltas && Object.keys(batch.deltas).length > 0;
      const hasEvents = batch.events && Object.keys(batch.events).length > 0;
      const hasMetrics = batch.metrics && Object.keys(batch.metrics).length > 0;
      if (!hasLogs && !hasDeltas && !hasEvents && !hasMetrics) return s;

      let nextLogs = s.liveRunLogs;
      if (hasLogs) {
        nextLogs = { ...s.liveRunLogs };
        for (const [runId, chunk] of Object.entries(batch.logs!)) {
          if (chunk) nextLogs[runId] = (nextLogs[runId] ?? "") + chunk;
        }
      }

      let nextDeltas = s.liveStreamDeltas;
      if (hasDeltas) {
        nextDeltas = { ...s.liveStreamDeltas };
        for (const [runId, d] of Object.entries(batch.deltas!)) {
          const prev = nextDeltas[runId] ?? { text: "", thinking: "" };
          nextDeltas[runId] = {
            text: d.text ? prev.text + d.text : prev.text,
            thinking: d.thinking ? prev.thinking + d.thinking : prev.thinking,
          };
        }
      }

      let nextTraces = s.runTraces;
      if (hasEvents) {
        nextTraces = { ...s.runTraces };
        for (const [runId, incoming] of Object.entries(batch.events!)) {
          if (!incoming || incoming.length === 0) continue;
          const prev = nextTraces[runId] ?? { events: [], lastSeq: 0, hydrated: false, hasTrace: true };
          let lastSeq = prev.events.length > 0 ? prev.events[prev.events.length - 1]!.seq : 0;
          let strictlyIncreasing = true;
          for (const ev of incoming) {
            if (ev.seq <= lastSeq) {
              strictlyIncreasing = false;
              break;
            }
            lastSeq = ev.seq;
          }
          const nextEvents = strictlyIncreasing
            ? prev.events.concat(incoming)
            : mergeEventsSorted(prev.events, incoming);
          let clearText = false;
          let clearThinking = false;
          let maxEvSeq = prev.lastSeq;
          for (const ev of incoming) {
            if (ev.seq > maxEvSeq) maxEvSeq = ev.seq;
            if (ev.type === "assistant.message") clearText = true;
            if (ev.type === "thinking") clearThinking = true;
          }
          nextTraces[runId] = {
            ...prev,
            events: nextEvents,
            lastSeq: maxEvSeq,
            hasTrace: true,
          };
          if ((clearText || clearThinking) && nextDeltas[runId]) {
            if (nextDeltas === s.liveStreamDeltas) nextDeltas = { ...s.liveStreamDeltas };
            const curDelta = nextDeltas[runId]!;
            nextDeltas[runId] = {
              text: clearText ? "" : curDelta.text,
              thinking: clearThinking ? "" : curDelta.thinking,
            };
          }
        }
      }

      let nextMetrics = s.liveRunMetrics;
      if (hasMetrics) {
        nextMetrics = { ...s.liveRunMetrics };
        for (const [runId, m] of Object.entries(batch.metrics!)) {
          if (s.finishedRuns[runId]) continue;
          nextMetrics[runId] = { ...(nextMetrics[runId] ?? {}), ...m };
        }
      }

      return {
        ...(nextLogs !== s.liveRunLogs ? { liveRunLogs: nextLogs } : {}),
        ...(nextDeltas !== s.liveStreamDeltas ? { liveStreamDeltas: nextDeltas } : {}),
        ...(nextTraces !== s.runTraces ? { runTraces: nextTraces } : {}),
        ...(nextMetrics !== s.liveRunMetrics ? { liveRunMetrics: nextMetrics } : {}),
      };
    }),

  markRunDataStale: (runId) =>
    set((s) => {
      const trace = s.runTraces[runId];
      return {
        runDataVersions: { ...s.runDataVersions, [runId]: (s.runDataVersions[runId] ?? 0) + 1 },
        logHydrated: { ...s.logHydrated, [runId]: false },
        ...(trace
          ? { runTraces: { ...s.runTraces, [runId]: { ...trace, hydrated: false } } }
          : {}),
      };
    }),

  updateLiveMetrics: (runId, metrics) =>
    set((s) => {
      if (s.finishedRuns[runId]) return s;
      // Metrics change frequently; keep them out of activeRuns so the shell and
      // project list do not re-render on every sample. The drawer merges this map.
      return {
        liveRunMetrics: {
          ...s.liveRunMetrics,
          [runId]: { ...(s.liveRunMetrics[runId] ?? {}), ...metrics },
        },
      };
    }),

  markRunFinished: (runId) =>
    set((s) => {
      const nextActive = { ...s.activeRuns };
      delete nextActive[runId];
      const nextLocallyStarted = { ...s.locallyStartedRuns };
      delete nextLocallyStarted[runId];
      const nextDeltas = { ...s.liveStreamDeltas };
      delete nextDeltas[runId];
      const nextAskPrompts = { ...s.askPromptsByRun };
      delete nextAskPrompts[runId];
      const nextMetrics = { ...s.liveRunMetrics };
      delete nextMetrics[runId];
      const staleApprovals = s.pendingApprovalsByRun[runId];
      const nextPendingApprovals = { ...s.pendingApprovalsByRun };
      delete nextPendingApprovals[runId];
      let nextResolvedApprovals = s.resolvedApprovals;
      let nextLocallyRequested = s.locallyRequestedApprovals;
      if (staleApprovals && staleApprovals.length > 0) {
        nextResolvedApprovals = { ...s.resolvedApprovals };
        nextLocallyRequested = { ...s.locallyRequestedApprovals };
        for (const item of staleApprovals) {
          nextResolvedApprovals[item.approvalId] = true;
          delete nextLocallyRequested[item.approvalId];
        }
      }
      const staleElicitations = s.pendingElicitationsByRun[runId];
      const nextPendingElicitations = { ...s.pendingElicitationsByRun };
      delete nextPendingElicitations[runId];
      let nextResolvedElicitations = s.resolvedElicitations;
      let nextLocallyRequestedElicitations = s.locallyRequestedElicitations;
      if (staleElicitations && staleElicitations.length > 0) {
        nextResolvedElicitations = { ...s.resolvedElicitations };
        nextLocallyRequestedElicitations = { ...s.locallyRequestedElicitations };
        for (const item of staleElicitations) {
          nextResolvedElicitations[item.elicitationId] = true;
          delete nextLocallyRequestedElicitations[item.elicitationId];
        }
      }
      const nextFinished: Record<string, true> = { ...s.finishedRuns, [runId]: true };
      let nextLogs = s.liveRunLogs;
      let nextTraces = s.runTraces;
      let nextLogHydrated = s.logHydrated;
      let nextRunVersions = s.runDataVersions;

      // Bound retained finished run logs/traces to prevent unbounded memory growth in long sessions.
      const MAX_RETAINED_FINISHED_STREAMS = 8;
      const selectedIds = new Set(Object.values(s.selectedRunByReq).filter((v): v is string => Boolean(v)));
      const finishedLogIds = Object.keys(nextLogs).filter(
        (id) => id !== runId && !nextActive[id] && !selectedIds.has(id),
      );
      if (finishedLogIds.length > MAX_RETAINED_FINISHED_STREAMS) {
        nextLogs = { ...nextLogs };
        nextLogHydrated = { ...nextLogHydrated };
        nextRunVersions = { ...nextRunVersions };
        for (const oldId of finishedLogIds.slice(0, finishedLogIds.length - MAX_RETAINED_FINISHED_STREAMS)) {
          delete nextLogs[oldId];
          delete nextLogHydrated[oldId];
          delete nextRunVersions[oldId];
        }
      }
      const finishedTraceIds = Object.keys(nextTraces).filter(
        (id) => id !== runId && !nextActive[id] && !selectedIds.has(id),
      );
      if (finishedTraceIds.length > MAX_RETAINED_FINISHED_STREAMS) {
        nextTraces = { ...nextTraces };
        for (const oldId of finishedTraceIds.slice(0, finishedTraceIds.length - MAX_RETAINED_FINISHED_STREAMS)) {
          delete nextTraces[oldId];
        }
      }
      const resolvedKeys = Object.keys(nextResolvedApprovals);
      if (resolvedKeys.length > 500) {
        nextResolvedApprovals = { ...nextResolvedApprovals };
        for (const oldKey of resolvedKeys.slice(0, resolvedKeys.length - 500)) {
          delete nextResolvedApprovals[oldKey];
        }
      }

      return {
        activeRuns: nextActive,
        finishedRuns: nextFinished,
        locallyStartedRuns: nextLocallyStarted,
        pendingApprovalsByRun: nextPendingApprovals,
        resolvedApprovals: nextResolvedApprovals,
        locallyRequestedApprovals: nextLocallyRequested,
        pendingElicitationsByRun: nextPendingElicitations,
        resolvedElicitations: nextResolvedElicitations,
        locallyRequestedElicitations: nextLocallyRequestedElicitations,
        liveStreamDeltas: nextDeltas,
        askPromptsByRun: nextAskPrompts,
        liveRunMetrics: nextMetrics,
        ...(nextLogs !== s.liveRunLogs ? { liveRunLogs: nextLogs } : {}),
        ...(nextTraces !== s.runTraces ? { runTraces: nextTraces } : {}),
        ...(nextLogHydrated !== s.logHydrated ? { logHydrated: nextLogHydrated } : {}),
        ...(nextRunVersions !== s.runDataVersions ? { runDataVersions: nextRunVersions } : {}),
      };
    }),

  setSelectedRunForReq: (reqId, runId) =>
    set((s) => ({
      selectedRunByReq: { ...s.selectedRunByReq, [reqId]: runId },
    })),
}));
