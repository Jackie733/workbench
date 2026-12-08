import { create } from "zustand";
import type { PendingApprovalItem, PendingElicitationItem, RunTraceEvent } from "../../core/types.ts";
import type { LiveRunInfo } from "../api.ts";

export interface LiveDeltaState {
  thinking: string;
  text: string;
  updatedAt: number;
}

interface StreamStoreState {
  wsConnected: boolean;
  lastEventAt: number;
  activeRuns: Record<string, LiveRunInfo>;
  deltasByRun: Record<string, LiveDeltaState>;
  tracesByRun: Record<string, RunTraceEvent[]>;
  pendingApprovals: PendingApprovalItem[];
  pendingElicitations: PendingElicitationItem[];

  setWsConnected: (connected: boolean) => void;
  syncSnapshot: (input: {
    runs?: LiveRunInfo[];
    approvals?: PendingApprovalItem[];
    elicitations?: PendingElicitationItem[];
    snapshotAt?: number;
  }) => void;
  handleRunStarted: (run: LiveRunInfo, at: number) => void;
  handleRunEnded: (runId: string, at: number) => void;
  handleRunDelta: (runId: string, kind: "thinking" | "text", text: string, at: number) => void;
  handleRunTrace: (runId: string, event: RunTraceEvent, at: number) => void;
  handleApprovalPending: (item: PendingApprovalItem, at: number) => void;
  handleApprovalResolved: (approvalId: string, resolvedIds?: string[], at?: number) => void;
  handleElicitationPending: (item: PendingElicitationItem, at: number) => void;
  handleElicitationResolved: (elicitationId: string, at?: number) => void;
}

export const useStreamStore = create<StreamStoreState>((set) => ({
  wsConnected: false,
  lastEventAt: 0,
  activeRuns: {},
  deltasByRun: {},
  tracesByRun: {},
  pendingApprovals: [],
  pendingElicitations: [],

  setWsConnected: (wsConnected) => set({ wsConnected }),

  syncSnapshot: ({ runs, approvals, elicitations, snapshotAt = Date.now() }) =>
    set((state) => {
      // Timestamp guard: never let an older HTTP snapshot overwrite newer WS events.
      if (snapshotAt < state.lastEventAt) return state;
      const nextRuns = runs
        ? Object.fromEntries(runs.filter((r) => r.status === "running").map((r) => [r.id, r]))
        : state.activeRuns;
      return {
        activeRuns: nextRuns,
        ...(approvals ? { pendingApprovals: approvals } : {}),
        ...(elicitations ? { pendingElicitations: elicitations } : {}),
      };
    }),

  handleRunStarted: (run, at) =>
    set((state) => ({
      lastEventAt: Math.max(state.lastEventAt, at),
      activeRuns: { ...state.activeRuns, [run.id]: run },
      deltasByRun: { ...state.deltasByRun, [run.id]: { thinking: "", text: "", updatedAt: at } },
      tracesByRun: { ...state.tracesByRun, [run.id]: [] },
    })),

  handleRunEnded: (runId, at) =>
    set((state) => {
      const nextRuns = { ...state.activeRuns };
      delete nextRuns[runId];
      const nextDeltas = { ...state.deltasByRun };
      delete nextDeltas[runId];
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        activeRuns: nextRuns,
        deltasByRun: nextDeltas,
        pendingApprovals: state.pendingApprovals.filter((a) => a.runId !== runId),
        pendingElicitations: state.pendingElicitations.filter((e) => e.runId !== runId),
      };
    }),

  handleRunDelta: (runId, kind, text, at) =>
    set((state) => {
      const prev = state.deltasByRun[runId] ?? { thinking: "", text: "", updatedAt: 0 };
      const next: LiveDeltaState = {
        thinking: kind === "thinking" ? prev.thinking + text : prev.thinking,
        text: kind === "text" ? prev.text + text : prev.text,
        updatedAt: at,
      };
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        deltasByRun: { ...state.deltasByRun, [runId]: next },
      };
    }),

  handleRunTrace: (runId, event, at) =>
    set((state) => {
      const prev = state.tracesByRun[runId] ?? [];
      if (prev.length > 0 && prev[prev.length - 1]!.seq >= event.seq) {
        return state;
      }
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        tracesByRun: { ...state.tracesByRun, [runId]: [...prev.slice(-400), event] },
      };
    }),

  handleApprovalPending: (item, at) =>
    set((state) => ({
      lastEventAt: Math.max(state.lastEventAt, at),
      pendingApprovals: [
        ...state.pendingApprovals.filter((a) => a.approvalId !== item.approvalId),
        item,
      ],
    })),

  handleApprovalResolved: (approvalId, resolvedIds, at = Date.now()) =>
    set((state) => {
      const removeSet = new Set([approvalId, ...(resolvedIds ?? [])]);
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        pendingApprovals: state.pendingApprovals.filter((a) => !removeSet.has(a.approvalId)),
      };
    }),

  handleElicitationPending: (item, at) =>
    set((state) => ({
      lastEventAt: Math.max(state.lastEventAt, at),
      pendingElicitations: [
        ...state.pendingElicitations.filter((e) => e.elicitationId !== item.elicitationId),
        item,
      ],
    })),

  handleElicitationResolved: (elicitationId, at = Date.now()) =>
    set((state) => ({
      lastEventAt: Math.max(state.lastEventAt, at),
      pendingElicitations: state.pendingElicitations.filter((e) => e.elicitationId !== elicitationId),
    })),
}));
