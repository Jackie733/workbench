import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, CornerDownLeft, Loader2, X } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t, type UiLanguage } from "../../i18n.ts";
import { cancelRun, hydrateRunLog, hydrateRunTrace, openHandoff, openRunConsole, steerRequirementRunAction, triggerActiveRun } from "../../queries.ts";
import { AGENT_RUN_TONE, formatDurationHuman, formatPercent, formatTokenCount, formatUsd } from "../../state.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { ConsoleOutput } from "../ConsoleOutput.tsx";
import { Icon } from "../Icon.tsx";
import { LiveTimer } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { ApprovalInlineList } from "./ApprovalInlineCard.tsx";
import { useDrawerStream, type DrawerRunIds } from "./streamHooks.ts";

const EMPTY_APPROVALS: never[] = [];

export function DrawerConsolePane({
  reqId,
  agentRuns,
  taskRunId,
  askRunId,
  open,
  focusReady = true,
  language,
}: DrawerRunIds & {
  reqId: string;
  agentRuns?: readonly AgentRunRecord[];
  open: boolean;
  focusReady?: boolean;
  language: UiLanguage;
}) {
  const runs = useMemo(() => agentRuns ? [...agentRuns].reverse() : [], [agentRuns]);
  const explicitSelectedId = useDrawerStream(open, (s) => s.selectedRunByReq[reqId] ?? null);
  const activeRunId = taskRunId ?? askRunId;
  const validSelectedId = explicitSelectedId && (
    explicitSelectedId === taskRunId || explicitSelectedId === askRunId || runs.some((r) => r.id === explicitSelectedId)
  ) ? explicitSelectedId : null;
  const currentRunId = validSelectedId ?? taskRunId ?? runs[0]?.id ?? askRunId;
  const liveRun = useDrawerStream(open, (s) => currentRunId && (currentRunId === taskRunId || currentRunId === askRunId)
    ? s.activeRuns[currentRunId]
    : undefined);
  const liveMetrics = useDrawerStream(open, (s) => currentRunId ? s.liveRunMetrics[currentRunId] : undefined);
  const pendingApprovals = useDrawerStream(
    open,
    (s) => (currentRunId ? (s.pendingApprovalsByRun[currentRunId] ?? EMPTY_APPROVALS) : EMPTY_APPROVALS),
  );
  const baseRun = liveRun ?? runs.find((r) => r.id === currentRunId);
  const currentRun = baseRun ? (liveMetrics ? { ...baseRun, ...liveMetrics } : baseRun) : null;
  const steerMode = liveRun?.capabilities?.steerMode;
  const canSteer = Boolean(
    currentRun?.status === "running" &&
      (steerMode === "native_mid_turn" || steerMode === "cancel_and_continue"),
  );
  const steerDraft = useDraftStore((s) => s.consoleSteerDraftByReq[reqId] ?? "");
  const setConsoleSteerDraft = useDraftStore((s) => s.setConsoleSteerDraft);
  const setSteerDraft = (text: string) => setConsoleSteerDraft(reqId, text);
  const [steerSending, setSteerSending] = useState(false);
  const steerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const consoleSteerFocusNonce = useUiStore((s) => s.consoleSteerFocusNonce);

  useEffect(() => {
    if (!open || !focusReady || !canSteer || consoleSteerFocusNonce === 0) return;
    const frame = requestAnimationFrame(() => {
      steerInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, focusReady, canSteer, consoleSteerFocusNonce]);

  const handleSteerSubmit = async () => {
    const text = steerDraft.trim();
    if (!currentRun || !canSteer || steerSending || !text) return;
    setSteerSending(true);
    try {
      const res = await steerRequirementRunAction(reqId, currentRun.id, text);
      if (res.ok) {
        setSteerDraft("");
      }
    } finally {
      setSteerSending(false);
    }
  };

  return (
    <div className="drawer-body" data-testid="console-pane">
      <div className="console-toolbar">
        <Button
          size="xs"
          type="button"
          variant="ghost"
          data-action="open-handoff"
          data-testid="view-handoff-btn"
          onClick={() => void openHandoff(reqId)}
        >
          {t(language, "drawer.handoff")}
        </Button>
        {runs.length > 0 && (
          <SimpleSelect
            className="w-auto max-w-[260px] text-xs"
            data-testid="console-run-select"
            options={runs.map((r) => ({
              value: r.id,
              label: `${formatAgentActionLabel(language, r.action)} · ${r.harness}/${r.model}${
                r.modelFallback && r.effectiveModel
                  ? ` → ${t(language, "drawer.actual", { model: r.effectiveModel })}`
                  : ""
              } (${formatAgentStatusLabel(language, r.status)})`,
            }))}
            size="sm"
            value={currentRunId ?? ""}
            onValueChange={(next) => void openRunConsole(reqId, next)}
          />
        )}
      </div>

      {currentRun ? (
        <>
          {activeRunId && currentRun.id !== activeRunId && (
            <Alert variant="warning" className="console-historical-banner py-2 text-xs" data-testid="historical-run-banner">
              <AlertDescription className="flex w-full items-center justify-between gap-2 text-foreground">
                <span>{t(language, "drawer.viewingHistorical", { runId: currentRun.id })}</span>
                <Button
                  size="xs"
                  type="button"
                  variant="ghost"
                  data-testid="jump-to-live-run-btn"
                  onClick={() => void openRunConsole(reqId, activeRunId)}
                >
                  {t(language, "drawer.jumpToLive")}
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <div className="console-status-bar">
            <div className="console-status-info">
              {(() => {
                const tone = AGENT_RUN_TONE[currentRun.status];
                const badgeVariant = tone === "danger" ? "error" : tone === "neutral" ? "secondary" : tone;
                return (
                  <Badge variant={badgeVariant}>
                    <Icon
                      icon={
                        currentRun.status === "running"
                          ? Loader2
                          : currentRun.status === "succeeded"
                            ? Check
                            : X
                      }
                      size={14}
                      className={currentRun.status === "running" ? "spin" : undefined}
                    />{" "}
                    {formatAgentStatusLabel(language, currentRun.status)}
                  </Badge>
                );
              })()}
              <span className="xs">
                <strong>{currentRun.harness}</strong> · {currentRun.model}
              </span>
              {currentRun.modelFallback && currentRun.effectiveModel && (
                <Badge size="sm" variant="warning">
                  {t(language, "drawer.degraded", { model: currentRun.effectiveModel })}
                </Badge>
              )}
            </div>
            <div className="console-status-actions">
              {currentRun.status === "running" ? (
                <AsyncButton
                  key={`cancel-run:${currentRun.id}`}
                  size="xs"
                  type="button"
                  variant="destructive"
                  data-action="cancel-run"
                  data-testid="cancel-run-btn"
                  onAction={() => cancelRun(reqId, currentRun.id)}
                >
                  {t(language, "drawer.stop")}
                </AsyncButton>
              ) : currentRun.status === "failed" || currentRun.rateLimited ? (
                <AsyncButton
                  key={`retry-fallback:${currentRun.id}`}
                  size="xs"
                  type="button"
                  data-testid="retry-fallback-btn"
                  onAction={() => triggerActiveRun(reqId, currentRun.action, { useFallback: true })}
                >
                  {t(language, "drawer.retryFallback")}
                </AsyncButton>
              ) : null}
            </div>
          </div>
          {(currentRun.usage || currentRun.cost || currentRun.turnsCount !== undefined || currentRun.toolCallsCount !== undefined) && (
            <div className="console-telemetry-strip" data-testid="console-telemetry-strip">
              <span className="console-tel-chip">
                <span className="muted">{t(language, "audit.tokens")}:</span>{" "}
                <strong>{formatTokenCount(currentRun.usage?.totalTokens ?? 0)}</strong>
                {currentRun.usage && currentRun.usage.inputTokens > 0 && (
                  <span className="muted">
                    {" "}({t(language, "audit.cacheShort")} {formatPercent(currentRun.usage.cacheReadTokens / currentRun.usage.inputTokens)})
                  </span>
                )}
              </span>
              {currentRun.cost && (
                <span className="console-tel-chip">
                  <span className="muted">{currentRun.billingMode === "api" ? "API" : t(language, "audit.equivShort")}:</span>{" "}
                  <strong>{formatUsd(currentRun.billingMode === "api" ? currentRun.cost.apiCostUsd : currentRun.cost.equivalentCostUsd)}</strong>
                  {currentRun.quotaPool && <span className="muted"> · {currentRun.quotaPool}</span>}
                </span>
              )}
              <span className="console-tel-chip">
                <span className="muted">{t(language, "audit.turnsTools")}:</span>{" "}
                <strong>{currentRun.turnsCount ?? 0} / {currentRun.toolCallsCount ?? 0}</strong>
              </span>
              <span className="console-tel-chip">
                <span className="muted">{t(language, "audit.elapsed")}:</span>{" "}
                <strong>
                  {currentRun.status === "running"
                    ? <LiveTimer startedAt={currentRun.startedAt} />
                    : formatDurationHuman(currentRun.durationMs)}
                </strong>
              </span>
              {currentRun.peakContextTokens && currentRun.contextWindow ? (
                <span className="console-tel-chip">
                  <span className="muted">{t(language, "audit.ctxShort")}:</span>{" "}
                  <strong>{formatPercent(currentRun.peakContextTokens / currentRun.contextWindow)}</strong>
                </span>
              ) : null}
            </div>
          )}
          {currentRun.errorSummary && (
            <Alert variant="error" className="mb-2 text-xs">
              <Icon icon={AlertTriangle} size={14} />
              <AlertDescription className="text-foreground">{currentRun.errorSummary}</AlertDescription>
            </Alert>
          )}
          <ApprovalInlineList items={pendingApprovals} language={language} />
          <DrawerConsoleOutput
            active={open}
            reqId={reqId}
            runId={currentRun.id}
            isRunning={currentRun.status === "running"}
            emptyText={t(language, "drawer.waiting")}
          />
          {canSteer && (
            <form
              className="console-steer-bar"
              data-testid="console-steer-bar"
              data-steer-mode={steerMode}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSteerSubmit();
              }}
            >
              <div className="console-steer-input-wrap">
                <textarea
                  ref={steerInputRef}
                  rows={1}
                  className="console-steer-input"
                  data-testid="console-steer-input"
                  value={steerDraft}
                  disabled={steerSending}
                  placeholder={t(language, "drawer.steerPlaceholder")}
                  onChange={(e) => setSteerDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                      e.preventDefault();
                      void handleSteerSubmit();
                    }
                  }}
                />
                <Button
                  size="sm"
                  type="submit"
                  variant="default"
                  className="console-steer-submit"
                  data-testid="console-steer-submit-btn"
                  disabled={steerSending || !steerDraft.trim()}
                >
                  <Icon
                    icon={steerSending ? Loader2 : CornerDownLeft}
                    size={14}
                    className={steerSending ? "spin" : undefined}
                  />
                  <span>{t(language, "drawer.steerSend")}</span>
                </Button>
              </div>
            </form>
          )}
        </>
      ) : (
        <div className="py-8 text-center text-xs text-muted-foreground">
          {t(language, "drawer.consoleEmpty")}
        </div>
      )}
    </div>
  );
}

function DrawerConsoleOutput({ active, reqId, runId, isRunning, emptyText }: {
  active: boolean;
  reqId: string;
  runId: string;
  isRunning: boolean;
  emptyText: string;
}) {
  const rawLog = useDrawerStream(active, (s) => s.liveRunLogs[runId] ?? "");
  const logHydrated = useDrawerStream(active, (s) => Boolean(s.logHydrated[runId]));
  const trace = useDrawerStream(active, (s) => s.runTraces[runId]);
  const traceHydrated = Boolean(trace?.hydrated);

  useEffect(() => {
    if (!active) return;
    if (!logHydrated) void hydrateRunLog(reqId, runId, false);
    if (!traceHydrated) void hydrateRunTrace(reqId, runId, false);
  }, [active, reqId, runId, logHydrated, traceHydrated]);

  return (
    <ConsoleOutput
      runId={runId}
      rawLog={rawLog}
      traceEvents={trace?.events}
      hasTrace={trace?.hasTrace}
      traceHydrated={traceHydrated}
      isRunning={isRunning}
      emptyText={emptyText}
    />
  );
}
