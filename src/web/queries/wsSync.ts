import { compensateConnection, refreshForEvent, resolveEventProject } from "./event_updates.ts";
import { queryRefreshQueue, refreshQueries } from "./updates.ts";
import { useEffect } from "react";
import type { AgentAction, AgentRunRecord, DriverCapabilities, PendingApprovalItem, RunTraceEvent, SteerMode } from "../../core/types.ts";
import { connectUiWebSocket, type HubStateResponse } from "../api.ts";
import {
  isAttentionRequirementVisible,
  parseAttentionEvent,
  resolveAttentionDelivery,
  resolveAttentionProjectId,
} from "../notifications/attention.ts";
import { resolveCurrentDesktopNotificationAvailability } from "../notifications/desktop.ts";
import {
  attentionDeliveryKey,
  deliverAttentionSystemNotice,
  detectAttentionCoordinationMode,
} from "../notifications/delivery.ts";
import { createAttentionLeader } from "../notifications/leader.ts";
import { openAttentionRequirement } from "./requirement_navigation.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { queryClient, queryKeys } from "./client.ts";
import { cacheProjectActivation, refreshHubStateAfterConnect } from "./hub.ts";
import { hydratePendingApprovals, hydrateRunLog, hydrateRunTrace, hydrateThreadRunTrace } from "./runs.ts";

function parseDriverCapabilities(raw: unknown): DriverCapabilities | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const steerMode = rec.steerMode;
  if (steerMode !== "native_mid_turn" && steerMode !== "cancel_and_continue" && steerMode !== "none") {
    return undefined;
  }
  return {
    steerMode: steerMode as SteerMode,
    interactiveApproval: rec.interactiveApproval === true,
    tokenStreaming: rec.tokenStreaming === true,
    nativeResume: rec.nativeResume === true,
  };
}

export type ReloadUiAction = "reload-now" | "defer";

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
    const deliveredAttention = new Map<string, string>();
    const attentionInFlight = new Set<string>();
    const attentionCoordination = detectAttentionCoordinationMode();
    const attentionLeader = createAttentionLeader({
      coordinationReady: attentionCoordination !== "none",
    });
    let wsConnected = false;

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

    // Frame-batch high-frequency WS streaming frames (output/delta/event/metrics) into a single
    // Zustand store commit per animation frame to avoid 40-100 Hz full-tree React re-renders.
    let pendingLogs: Record<string, string> = {};
    let pendingDeltas: Record<string, { text?: string; thinking?: string }> = {};
    let pendingEvents: Record<string, RunTraceEvent[]> = {};
    let pendingMetrics: Record<string, Partial<AgentRunRecord>> = {};
    let hasPendingStreamBatch = false;
    let streamBatchTimer: ReturnType<typeof setTimeout> | null = null;
    let streamBatchRaf: number | null = null;

    const flushStreamFrames = () => {
      if (streamBatchTimer !== null) {
        clearTimeout(streamBatchTimer);
        streamBatchTimer = null;
      }
      if (streamBatchRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(streamBatchRaf);
        streamBatchRaf = null;
      }
      if (!hasPendingStreamBatch) return;
      hasPendingStreamBatch = false;
      const logs = pendingLogs;
      const deltas = pendingDeltas;
      const events = pendingEvents;
      const metrics = pendingMetrics;
      pendingLogs = {};
      pendingDeltas = {};
      pendingEvents = {};
      pendingMetrics = {};
      useStreamStore.getState().flushStreamBatch({ logs, deltas, events, metrics });
    };

    const scheduleStreamFlush = () => {
      hasPendingStreamBatch = true;
      if (streamBatchRaf !== null || streamBatchTimer !== null) return;
      if (typeof requestAnimationFrame === "function" && typeof document !== "undefined" && document.visibilityState === "visible") {
        streamBatchRaf = requestAnimationFrame(() => {
          streamBatchRaf = null;
          flushStreamFrames();
        });
      } else {
        streamBatchTimer = setTimeout(() => {
          streamBatchTimer = null;
          flushStreamFrames();
        }, 32);
      }
    };

    const disconnect = connectUiWebSocket(
      (ev) => {
        const type = ev.type;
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
          pendingLogs[runId] = (pendingLogs[runId] ?? "") + chunk;
          scheduleStreamFlush();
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
          const entry = (pendingDeltas[runId] ??= {});
          entry[channel] = (entry[channel] ?? "") + delta;
          scheduleStreamFlush();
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
          (pendingEvents[runId] ??= []).push(evtObj as RunTraceEvent);
          scheduleStreamFlush();
          return;
        }

        if (type === "agent.run.metrics") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const metricsObj = ev.metrics;
          if (!runId || !metricsObj || typeof metricsObj !== "object") return;
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!isRunVisible(runId, reqId, threadId)) return;
          pendingMetrics[runId] = { ...(pendingMetrics[runId] ?? {}), ...(metricsObj as Partial<AgentRunRecord>) };
          scheduleStreamFlush();
          return;
        }

        // Flush any buffered stream chunks before lifecycle/approval events to keep strict ordering.
        if (hasPendingStreamBatch) flushStreamFrames();
        if (type === "agent.run.started") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const reqId = typeof ev.requirementId === "string" ? ev.requirementId : "";
          const threadId = typeof ev.threadId === "string" ? ev.threadId : "";
          if (!runId) return;
          const capabilities = parseDriverCapabilities(ev.capabilities);
          const rec: AgentRunRecord & {
            requirementId: string;
            threadId?: string;
            root?: string;
            projectId?: string;
            capabilities?: DriverCapabilities;
          } = {
            id: runId,
            requirementId: reqId,
            ...(threadId ? { threadId } : {}),
            ...(typeof ev.root === "string" ? { root: ev.root } : {}),
            ...(typeof ev.projectId === "string" ? { projectId: ev.projectId } : {}),
            ...(capabilities ? { capabilities } : {}),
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
          refreshForEvent(ev);
          return;
        }

        if (type === "agent.run.steered") {
          // Trace bubble is driven uniformly by ordered `agent.run.event` (`user.steer`).
          return;
        }

        if (type === "agent.approval.requested") {
          const raw = ev.approval;
          if (!raw || typeof raw !== "object") return;
          const item = raw as PendingApprovalItem;
          if (!item.approvalId || !item.runId) return;
          const projectId =
            item.projectId ?? (typeof ev.projectId === "string" ? ev.projectId : undefined);
          useStreamStore.getState().upsertPendingApproval(
            projectId ? { ...item, projectId } : item,
            Date.now(),
          );
          return;
        }

        if (type === "agent.approval.resolved") {
          const runId = typeof ev.runId === "string" ? ev.runId : "";
          const approvalId = typeof ev.approvalId === "string" ? ev.approvalId : "";
          if (!approvalId) return;
          useStreamStore.getState().resolvePendingApproval(runId, approvalId);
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
          const eventProjectId = resolveEventProject({ ...ev, projectId: evProjectId, root: evRoot }, queryClient.getQueryData<HubStateResponse>(queryKeys.hubState));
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
            if (eventProjectId !== undefined) void hydrateThreadRunTrace(threadId, runId, true, eventProjectId);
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
          const viewingFinishedRun =
            !threadId &&
            (streamState.selectedRunByReq[reqId] === runId || useUiStore.getState().inspectedRunId === runId);
          if (reqId && viewingFinishedRun && eventProjectId !== undefined) {
            void hydrateRunTrace(reqId, runId, true, eventProjectId);
            void hydrateRunLog(reqId, runId, true, eventProjectId);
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
          refreshForEvent(ev);
          return;
        }

        if (type === "requirement.attention") {
          const notice = parseAttentionEvent(ev);
          if (!notice) return;
          const hub = queryClient.getQueryData<HubStateResponse>(queryKeys.hubState);
          const noticeProjectId = resolveAttentionProjectId(
            notice.projectId,
            notice.root,
            hub?.projects ?? [],
          );
          const projectKey = noticeProjectId ?? notice.projectId ?? notice.root ?? "local";
          refreshQueries({
            projectId: noticeProjectId ?? undefined,
            requirementIds: [notice.requirementId],
            areas: ["requirement", "requirements", "hub"],
          });

          const sessionKey = `${projectKey}:${notice.requirementId}`;
          const signature = notice.attention.signature;
          if (deliveredAttention.get(sessionKey) === signature) return;
          const deliveryKey = attentionDeliveryKey(projectKey, notice.requirementId, signature);
          // 上一次投递尚未结束时到达的重复帧直接忽略，避免同一事件并发认领。
          if (attentionInFlight.has(deliveryKey)) return;

          const ui = useUiStore.getState();
          const singleProject = hub !== undefined && !hub.hubMode;
          const visibilityProjectId =
            noticeProjectId ?? (singleProject ? (ui.activeProjectId ?? "__local__") : null);
          const sameDetailVisible = isAttentionRequirementVisible({
            mainView: ui.mainView,
            activeProjectId: ui.activeProjectId ?? "__local__",
            selectedId: ui.selectedId,
            projectId: visibilityProjectId,
            requirementId: notice.requirementId,
          });
          const leaderSnapshot = attentionLeader.refresh();
          const delivery = resolveAttentionDelivery({
            pageVisible: typeof document !== "undefined" && document.visibilityState === "visible",
            pageFocused: typeof document !== "undefined" && document.hasFocus(),
            sameDetailVisible,
            desktopReady: resolveCurrentDesktopNotificationAvailability() === "ready",
            connected: wsConnected,
            coordinationReady: leaderSnapshot.coordinationReady,
            anyVisibleFocusedPeer: leaderSnapshot.anyVisibleFocusedPeer,
          });

          const open = () => {
            void openAttentionRequirement(notice, noticeProjectId).catch((error) => {
              useUiStore.getState().showToastError(error);
            });
          };

          if (delivery === "none") {
            // 已打开详情被抑制时只记录本标签会话签名；不要写入系统通知投递确认。
            if (sameDetailVisible) deliveredAttention.set(sessionKey, signature);
            return;
          }

          if (delivery === "toast") {
            ui.showAttentionToast(notice, projectKey, open);
            deliveredAttention.set(sessionKey, signature);
            return;
          }

          attentionInFlight.add(deliveryKey);
          void (async () => {
            const showFallbackToast = () => {
              useUiStore.getState().showAttentionToast(notice, projectKey, open);
            };
            try {
              const result = await deliverAttentionSystemNotice({
                notice,
                language: useUiStore.getState().language,
                projectKey,
                isConnected: () => wsConnected,
                onOpen: open,
                onAsyncFailure: () => {
                  // 异步展示失败说明标记不可信；不提前记录签名，后续同签名事件可重试。
                  deliveredAttention.delete(sessionKey);
                  showFallbackToast();
                },
                onVisibleFallback: () => {
                  deliveredAttention.set(sessionKey, signature);
                  showFallbackToast();
                },
                leader: attentionLeader,
              });
              if (result === "delivered" || result === "already-delivered") {
                deliveredAttention.set(sessionKey, signature);
              } else if (result === "failed" || result === "unavailable") {
                // 系统通知同步失败或协调能力不可用：回退站内提醒，本标签视为已消费。
                deliveredAttention.set(sessionKey, signature);
                showFallbackToast();
              }
              // offline / deferred 交给在线标签或可见标签，本标签不弹 Toast、不记录签名。
            } catch {
              // 投递协调自身异常不得冒泡到 WebSocket 处理器，回退站内提醒。
              deliveredAttention.set(sessionKey, signature);
              showFallbackToast();
            } finally {
              attentionInFlight.delete(deliveryKey);
            }
          })();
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

        if (type === "workbench.updated" || type === "hub.updated") {
          refreshForEvent(ev);
        }
      },
      {
        onConnected: ({ reconnected }) => {
          wsConnected = true;
          attentionLeader.setConnected(true);
          // 首次连接与重连都补拉运行快照；初始请求在途时也必须真实发出新请求。
          void refreshHubStateAfterConnect().catch(() => {
            void queryClient.refetchQueries({ queryKey: queryKeys.hubState, type: "active" }, { cancelRefetch: true });
          });
          if (reconnected) {
            compensateConnection();
          }
        },
        onDisconnected: () => {
          wsConnected = false;
          attentionLeader.setConnected(false);
          flushStreamFrames();
          queryRefreshQueue.clear();
        },
        onReconnect: () => {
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
      flushStreamFrames();
      attentionLeader.dispose();
      unsubscribeReloadDrain();
      if (typeof document !== "undefined") document.removeEventListener("focusout", onFocusOut);
      queryRefreshQueue.clear();
      disconnect();
    };
  }, [enabled]);
}
