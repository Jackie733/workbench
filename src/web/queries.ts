import { QueryClient, useQuery } from "@tanstack/react-query";
import { api, type LiveRunInfo } from "./api.ts";
import { useStreamStore } from "./stores/streamStore.ts";
import type { PendingApprovalItem, PendingElicitationItem, RunTraceEvent } from "../core/types.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export const qk = {
  auth: ["auth"] as const,
  hub: ["hub"] as const,
  project: (projectId: string | null) => ["project", projectId ?? "__local__"] as const,
  tasks: (projectId: string | null, scope: string, q: string) => ["tasks", projectId ?? "__local__", scope, q] as const,
  task: (projectId: string | null, taskId: string | null) => ["task", projectId ?? "__local__", taskId ?? "__none__"] as const,
  taskDiff: (projectId: string | null, taskId: string | null) => ["taskDiff", projectId ?? "__local__", taskId ?? "__none__"] as const,
  taskFiles: (projectId: string | null, taskId: string | null, q: string) => ["taskFiles", projectId ?? "__local__", taskId ?? "__none__", q] as const,
};

export function useAuthQuery() {
  return useQuery({ queryKey: qk.auth, queryFn: () => api.authStatus() });
}

export function useHubStateQuery(enabled = true) {
  return useQuery({
    queryKey: qk.hub,
    enabled,
    queryFn: async () => {
      const startedAt = Date.now();
      const data = await api.hubState(false);
      useStreamStore.getState().syncSnapshot({
        runs: data.activeRuns,
        approvals: data.pendingApprovals,
        elicitations: data.pendingElicitations,
        snapshotAt: startedAt,
      });
      return data;
    },
  });
}

export function useProjectQuery(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.project(projectId),
    enabled,
    queryFn: async () => {
      const startedAt = Date.now();
      const data = await api.getProject(projectId);
      useStreamStore.getState().syncSnapshot({
        runs: data.activeRuns,
        approvals: data.pendingApprovals,
        elicitations: data.pendingElicitations,
        snapshotAt: startedAt,
      });
      return data;
    },
  });
}

export function useTasksQuery(projectId: string | null, scope: "open" | "closed" | "all", q: string, enabled = true) {
  return useQuery({
    queryKey: qk.tasks(projectId, scope, q),
    enabled,
    queryFn: () => api.listTasks(projectId, scope, q),
  });
}

export function useTaskDetailQuery(projectId: string | null, taskId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.task(projectId, taskId),
    enabled: enabled && Boolean(taskId),
    queryFn: () => api.getTask(taskId!, projectId),
  });
}

export function useTaskDiffQuery(projectId: string | null, taskId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.taskDiff(projectId, taskId),
    enabled: enabled && Boolean(taskId),
    queryFn: () => api.getTaskDiff(taskId!, projectId),
  });
}

export function useTaskFilesQuery(projectId: string | null, taskId: string | null, q: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.taskFiles(projectId, taskId, q),
    enabled: enabled && Boolean(taskId),
    staleTime: 5_000,
    queryFn: () => api.searchTaskFiles(taskId!, q, projectId),
  });
}

export function invalidateProjectTasks(projectId: string | null, taskId?: string | null): void {
  void queryClient.invalidateQueries({ queryKey: ["tasks"] });
  void queryClient.invalidateQueries({ queryKey: qk.hub });
  if (taskId) {
    if (projectId) {
      void queryClient.invalidateQueries({ queryKey: qk.task(projectId, taskId) });
      void queryClient.invalidateQueries({ queryKey: qk.taskDiff(projectId, taskId) });
    } else {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          (query.queryKey[0] === "task" || query.queryKey[0] === "taskDiff") && query.queryKey[2] === taskId,
      });
    }
  } else {
    void queryClient.invalidateQueries({ queryKey: ["task"] });
    void queryClient.invalidateQueries({ queryKey: ["taskDiff"] });
  }
}

export function connectWorkbenchWs(): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);

    ws.onopen = () => {
      useStreamStore.getState().setWsConnected(true);
      void queryClient.invalidateQueries({ queryKey: qk.hub });
    };

    ws.onmessage = (evt) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const at = typeof msg.at === "number" ? msg.at : Date.now();
      const store = useStreamStore.getState();

      switch (msg.type) {
        case "run.started":
          if (msg.run) store.handleRunStarted(msg.run as LiveRunInfo, at);
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "run.ended":
          if (typeof msg.run === "object" && msg.run && "id" in msg.run) {
            store.handleRunEnded(String((msg.run as { id: string }).id), at);
          }
          invalidateProjectTasks((msg.projectId as string | undefined) ?? null, msg.taskId as string | undefined);
          break;
        case "run.delta":
          if (typeof msg.runId === "string" && (msg.kind === "thinking" || msg.kind === "text") && typeof msg.text === "string") {
            store.handleRunDelta(msg.runId, msg.kind, msg.text, at);
          }
          break;
        case "run.trace":
          if (typeof msg.runId === "string" && msg.event) {
            store.handleRunTrace(msg.runId, msg.event as RunTraceEvent, at);
          }
          break;
        case "approval.pending":
          if (msg.item) store.handleApprovalPending(msg.item as PendingApprovalItem, at);
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "approval.resolved":
          if (typeof msg.approvalId === "string") {
            store.handleApprovalResolved(msg.approvalId, msg.resolvedApprovalIds as string[] | undefined, at);
          }
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "elicitation.pending":
          if (msg.item) store.handleElicitationPending(msg.item as PendingElicitationItem, at);
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "elicitation.resolved":
          if (typeof msg.elicitationId === "string") {
            store.handleElicitationResolved(msg.elicitationId, at);
          }
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "task.updated":
        case "task.deleted":
          invalidateProjectTasks((msg.projectId as string | undefined) ?? null, msg.taskId as string | undefined);
          break;
        case "project.updated":
        case "hub.updated":
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          void queryClient.invalidateQueries({ queryKey: ["project"] });
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          break;
        case "web.reload":
          window.location.reload();
          break;
      }
    };

    ws.onclose = () => {
      useStreamStore.getState().setWsConnected(false);
      if (!closed) {
        reconnectTimer = setTimeout(connect, 1500);
      }
    };
  };

  connect();
  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
  };
}
