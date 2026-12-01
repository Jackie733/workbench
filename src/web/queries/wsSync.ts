import { useEffect } from "react";
import type { AgentAction, AgentRunRecord, RunTraceEvent } from "../../core/types.ts";
import { connectUiWebSocket, type HubStateResponse } from "../api.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys } from "./client.ts";
import { cacheProjectActivation, refreshHubStateAfterConnect } from "./hub.ts";
import { hydrateRunLog, hydrateRunTrace, hydrateThreadRunTrace } from "./runs.ts";

export type ReloadUiAction = "reload-now" | "defer";

function invalidateProjectScopedQueries(projectId?: string): void {
  if (!projectId) {
    void queryClient.invalidateQueries();
    return;
  }
  void queryClient.invalidateQueries({
    predicate: (query) => Array.isArray(query.queryKey) && query.queryKey.includes(projectId),
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
}

function invalidateRequirementScopedQueries(projectId: string | undefined, requirementIds: string[]): void {
  if (!projectId) {
    void queryClient.invalidateQueries();
    return;
  }
  if (requirementIds.length === 0) {
    invalidateProjectScopedQueries(projectId);
    return;
  }
  const ids = new Set(requirementIds);
  void queryClient.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey;
      if (!Array.isArray(key) || !key.includes(projectId)) return false;
      if (key[0] === "requirements") return true;
      // Parent details embed child summaries, including newly created children
      // that are not yet present in the cached parent.
      if (key[0] === "requirement" && key.length === 3) return true;
      if (key[0] !== "requirement" && key[0] !== "diff" && key[0] !== "delivery") return false;
      return key.some((part) => typeof part === "string" && ids.has(part));
    },
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
}

/** Detailed chunks are only accumulated for the selected requirement or live discussions. */
function isRunVisible(runId: string, requirementId: string, threadId: string): boolean {
  const ui = useUiStore.getState();
  const stream = useStreamStore.getState();
  // Thread discussions and ask runs are low-volume and their panes read live deltas.
  if (threadId || !requirementId) return true;
  if (stream.activeRuns[runId]?.action === "ask") return true;
  // The selected requirement is the visible scope. Keep its task output even if
  // the drawer is about to open, so the first chunks are never lost.
  return ui.selectedId === requirementId;
}

/**
 * 决定收到 `workbench.reload_ui` 后是立即热刷新还是暂缓。
 * 纯函数便于单测：手动触发的热重建优先；弹窗/忙碌/输入中一律暂缓，避免打断用户操作。
 */
export function resolveReloadUiAction(input: {
  manual: boolean;
  modalOpen: boolean;
  busy: boolean;
  activeTag?: string | null;
  contentEditable?: boolean;
}): ReloadUiAction {
  if (input.manual) return "reload-now";
  if (input.modalOpen || input.busy) return "defer";
  const tag = input.activeTag?.toUpperCase();
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return "defer";
  if (input.contentEditable === true) return "defer";
  return "reload-now";
}

export function useWorkbenchWsSync(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const finishedSeen = new Set<string>();

    let reloadTimer: ReturnType<typeof setTimeout> | undefined;

    const readReloadGate = (manual: boolean): ReloadUiAction => {
      const ui = useUiStore.getState();
      const active = typeof document !== "undefined" ? document.activeElement : null;
      return resolveReloadUiAction({
        manual,
        modalOpen: ui.modal !== null,
        busy: ui.busy,
        activeTag: active?.tagName,
        contentEditable: active instanceof HTMLElement ? active.isContentEditable : false,
      });
    };

    const deferReload = () => {
      if (reloadTimer !== undefined) {
        clearTimeout(reloadTimer);
        reloadTimer = undefined;
      }
      const ui = useUiStore.getState();
      ui.setPendingWebReload(true);
      ui.showReloadPendingToast();
    };

    const scheduleReload = (manual: boolean) => {
      const ui = useUiStore.getState();
      ui.setPendingWebReload(false);
      ui.dismissReloadPendingToast();
      clearTimeout(reloadTimer);
      ui.showToastKey("toast.reloadNow");
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        // 定时器内复核：180ms 内若用户打开弹窗或开始输入，则转为暂缓而不是打断。
        if (readReloadGate(manual) === "reload-now") {
          window.location.reload();
          return;
        }
        deferReload();
      }, 180);
    };

    const requestReload = (manual: boolean) => {
      if (readReloadGate(manual) === "reload-now") scheduleReload(manual);
      else deferReload();
    };

    const drainPendingReload = () => {
      if (!useUiStore.getState().pendingWebReload) return;
      if (reloadTimer !== undefined) return;
      if (readReloadGate(false) !== "reload-now") return;
      scheduleReload(false);
    };

    const unsubscribeReloadDrain = useUiStore.subscribe(drainPendingReload);
    const onFocusOut = () => drainPendingReload();
    if (typeof document !== "undefined") document.addEventListener("focusout", onFocusOut);

    const disconnect = connectUiWebSocket(
      (ev) => {
        const type = ev.type;
        if (type === "agent.run.started") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!runId) return;
          const rec: AgentRunRecord & { requirementId: string; threadId?: string; root?: string; projectId?: string } = {
            id: runId,
            requirementId: reqId,
            ...(threadId ? { threadId } : {}),
            ...(typeof ev.root === "string" ? { root: ev.root } : {}),
            ...(typeof ev.projectId === "string" ? { projectId: ev.projectId } : {}),
            action: (ev.action as AgentAction) ?? "design",
            harness: String(ev.harness ?? ""),
            model: String(ev.model ?? ""),
            status: "running",
            startedAt: typeof ev.at === "number" ? ev.at : Date.now(),
            endedAt: null,
            exitCode: null,
            durationMs: 0,
            logPath: "",
          };
          useStreamStore.getState().setRunStarted(rec);
          const projectId = typeof ev.projectId === "string" ? ev.projectId : undefined;
          if (threadId) {
            void queryClient.invalidateQueries({ queryKey: ["threads"] });
            void queryClient.invalidateQueries({ queryKey: ["thread"] });
          } else if (reqId) {
            invalidateRequirementScopedQueries(projectId, [reqId]);
          } else {
            void queryClient.invalidateQueries({ queryKey: ["requirement"] });
          }
          if (threadId || !reqId) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          }
          return;
        }

        if (type === "agent.run.output") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const chunk = typeof ev.chunk === "string" ? ev.chunk : "";
          if (!runId || !chunk) return;
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!isRunVisible(runId, reqId, threadId)) {
            useStreamStore.getState().markRunDataStale(runId);
            return;
          }
          useStreamStore.getState().appendRunLog(runId, chunk);
          return;
        }

        if (type === "agent.run.delta") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const channel = ev.channel === "thinking" ? "thinking" : ev.channel === "text" ? "text" : null;
          const delta = typeof ev.delta === "string" ? ev.delta : "";
          if (!runId || !channel || !delta) return;
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!isRunVisible(runId, reqId, threadId)) return;
          useStreamStore.getState().appendRunDelta(runId, channel, delta);
          return;
        }

        if (type === "agent.run.event") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const evtObj = ev.event;
          if (!runId || !evtObj || typeof evtObj !== "object") return;
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!isRunVisible(runId, reqId, threadId)) {
            useStreamStore.getState().markRunDataStale(runId);
            return;
          }
          useStreamStore.getState().pushTraceEvent(runId, evtObj as RunTraceEvent);
          return;
        }

        if (type === "agent.run.metrics") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const metricsObj = ev.metrics;
          if (!runId || !metricsObj || typeof metricsObj !== "object") return;
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!isRunVisible(runId, reqId, threadId)) return;
          useStreamStore.getState().updateLiveMetrics(runId, metricsObj as Partial<AgentRunRecord>);
          return;
        }

        if (type === "agent.run.finished") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          if (!runId) return;
          const streamState = useStreamStore.getState();
          const recordedPrompt = streamState.askPromptsByRun[runId];
          streamState.markRunFinished(runId);
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : recordedPrompt?.threadId ?? "";
          const action = ev.action as AgentAction | undefined;
          const status = ev.status as AgentRunRecord["status"] | undefined;
          const evProjectId = typeof ev.projectId === "string" ? ev.projectId : recordedPrompt?.projectId;
          const evRoot = typeof ev.root === "string" ? ev.root : recordedPrompt?.root;
          if (threadId) {
            if (status === "failed" || status === "cancelled") {
              useStreamStore.getState().setLastThreadError(threadId, {
                ...(reqId ? { reqId } : {}),
                threadId,
                runId,
                status,
                errorSummary: typeof ev.errorSummary === "string" ? ev.errorSummary : undefined,
                message: recordedPrompt?.message ?? "",
                anchor: recordedPrompt?.anchor,
                harness: typeof ev.harness === "string" ? ev.harness : undefined,
                model: typeof ev.model === "string" ? ev.model : undefined,
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
                at: typeof ev.at === "number" ? ev.at : Date.now(),
              });
            } else if (status === "succeeded") {
              useStreamStore.getState().setLastThreadError(threadId, null, {
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
              });
            }
            void hydrateThreadRunTrace(threadId, runId, true);
          } else if (action === "ask" && reqId) {
            if (status === "failed" || status === "cancelled") {
              useStreamStore.getState().setLastAskError(reqId, {
                reqId,
                runId,
                status,
                errorSummary: typeof ev.errorSummary === "string" ? ev.errorSummary : undefined,
                message: recordedPrompt?.message ?? "",
                anchor: recordedPrompt?.anchor,
                harness: typeof ev.harness === "string" ? ev.harness : undefined,
                model: typeof ev.model === "string" ? ev.model : undefined,
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
                at: typeof ev.at === "number" ? ev.at : Date.now(),
              });
            } else if (status === "succeeded") {
              useStreamStore.getState().setLastAskError(reqId, null, {
                ...(evProjectId ? { projectId: evProjectId } : {}),
                ...(evRoot ? { root: evRoot } : {}),
              });
            }
          }
          const uiState = useUiStore.getState();
          const viewingFinishedRun =
            !threadId &&
            (streamState.selectedRunByReq[reqId] === runId || uiState.inspectedRunId === runId);
          if (reqId && viewingFinishedRun) {
            void hydrateRunTrace(reqId, runId, true);
            void hydrateRunLog(reqId, runId, true);
          }
          if (!finishedSeen.has(runId)) {
            finishedSeen.add(runId);
            const status = ev.status as AgentRunRecord["status"] | undefined;
            const model = typeof ev.model === "string" ? ev.model : "";
            const ui = useUiStore.getState();
            const labelId = reqId || threadId;
            if (threadId && !reqId) {
              if (status === "failed") {
                ui.showToastKey(
                  ev.rateLimited ? "toast.runRateLimited" : "toast.runFailed",
                  { id: labelId, error: String(ev.errorSummary ?? "unknown") },
                  true,
                );
              }
            } else if (status === "succeeded") {
              if (ev.modelFallback === true) {
                ui.showToastKey("toast.runSucceededFallback", {
                  id: labelId,
                  model,
                  effective: String(ev.effectiveModel ?? "auto"),
                });
              } else {
                ui.showToastKey("toast.runSucceeded", { id: labelId, model });
              }
            } else if (status === "cancelled") {
              ui.showToastKey("toast.runCancelled", { id: labelId });
            } else if (ev.rateLimited) {
              ui.showToastKey("toast.runRateLimited", { id: labelId }, true);
            } else {
              ui.showToastKey(
                "toast.runFailed",
                { id: labelId, error: String(ev.errorSummary ?? "unknown") },
                true,
              );
            }
          }
          const projectId = typeof ev.projectId === "string" ? ev.projectId : undefined;
          if (threadId) {
            void queryClient.invalidateQueries({ queryKey: ["threads"] });
            void queryClient.invalidateQueries({ queryKey: ["thread"] });
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          } else if (reqId) {
            invalidateRequirementScopedQueries(projectId, [reqId]);
          } else {
            void queryClient.invalidateQueries({ queryKey: ["requirement"] });
            void queryClient.invalidateQueries({ queryKey: ["requirements"] });
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          }
          void queryClient.invalidateQueries({ queryKey: ["hub", "insights"] });
          return;
        }

        if (type === "workbench.reload_ui") {
          requestReload(ev.manual === true);
          return;
        }

        if (type === "hub.updated" && ev.reason === "project.activated") {
          const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
          if (typeof ev.projectId === "string" && typeof ev.at === "number" && hub?.projects.some((p) => p.id === ev.projectId)) {
            cacheProjectActivation(ev.projectId, ev.at);
          } else {
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
          }
          return;
        }

        if (type === "workbench.updated") {
          if (ev.reason !== "fs") {
            void queryClient.invalidateQueries();
            return;
          }
          const projectId = typeof ev.projectId === "string" ? ev.projectId : undefined;
          if (ev.scope === "requirements") {
            const requirementIds = Array.isArray(ev.requirementIds)
              ? ev.requirementIds.filter((id): id is string => typeof id === "string")
              : [];
            invalidateRequirementScopedQueries(projectId, requirementIds);
            return;
          }
          if (ev.scope === "project") {
            invalidateProjectScopedQueries(projectId);
            return;
          }
          void queryClient.invalidateQueries();
          return;
        }

        if (type === "hub.updated") {
          if (ev.reason === "projects.stats") {
            void queryClient.invalidateQueries({ queryKey: queryKeys.hubState });
            return;
          }
          void queryClient.invalidateQueries();
        }
      },
      {
        onConnected: () => {
          // 首次连接与重连都补拉运行快照；初始请求在途时也必须真实发出新请求。
          void refreshHubStateAfterConnect().catch(() => {
            void queryClient.refetchQueries({ queryKey: queryKeys.hubState, type: "active" }, { cancelRefetch: true });
          });
          void queryClient.refetchQueries({ queryKey: ["requirement"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["requirements"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["threads"], type: "active" }, { cancelRefetch: true });
          void queryClient.refetchQueries({ queryKey: ["thread"], type: "active" }, { cancelRefetch: true });
        },
        onReconnect: () => {
          void queryClient.invalidateQueries();
          const ui = useUiStore.getState();
          const stream = useStreamStore.getState();
          const reqId = ui.selectedId;
          if (reqId) {
            const runId =
              stream.selectedRunByReq[reqId] ??
              Object.values(stream.activeRuns).find((r) => r.requirementId === reqId)?.id ??
              ui.inspectedRunId;
            if (runId) {
              void hydrateRunTrace(reqId, runId, true);
              void hydrateRunLog(reqId, runId, true);
            }
          }
          const projKey = ui.activeProjectId || "__local__";
          const thrId = ui.activeThreadIdByProject[projKey];
          if (thrId) {
            const thrRun = Object.values(stream.activeRuns).find((r) => r.threadId === thrId);
            if (thrRun) {
              void hydrateThreadRunTrace(thrId, thrRun.id, true);
            }
          }
        },
      },
    );
    return () => {
      clearTimeout(reloadTimer);
      unsubscribeReloadDrain();
      if (typeof document !== "undefined") document.removeEventListener("focusout", onFocusOut);
      disconnect();
    };
  }, [enabled]);
}
