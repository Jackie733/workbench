import { memo, useEffect, useRef, useState } from "react";
import { BarChart3, Check, ChevronDown, ChevronRight, Loader2, Square, X } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t, type UiLanguage } from "../../i18n.ts";
import { cancelRun, hydrateRunLog, hydrateRunTrace, openRunAudit } from "../../queries.ts";
import { AGENT_RUN_TONE, formatDurationHuman, formatTokenCount } from "../../state.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { ConsoleOutput } from "../ConsoleOutput.tsx";
import { Icon } from "../Icon.tsx";
import { LiveTimer } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

const EMPTY_TRACE: never[] = [];

export const RunTrackItem = memo(function RunTrackItem({
  reqId,
  run,
  index,
  language,
  isFocused,
  focusNonce,
}: {
  reqId: string;
  run: AgentRunRecord;
  index: number;
  language: UiLanguage;
  isFocused: boolean;
  focusNonce: number;
}) {
  const liveRun = useStreamStore((s) => s.activeRuns[run.id]);
  const liveMetrics = useStreamStore((s) => s.liveRunMetrics[run.id]);
  const effectiveRun = liveRun ? (liveMetrics ? { ...liveRun, ...liveMetrics } : liveRun) : run;
  const isRunning = effectiveRun.status === "running";
  const [expanded, setExpanded] = useState(() => isRunning || effectiveRun.status === "failed");
  const rawLog = useStreamStore((s) => (expanded ? (s.liveRunLogs[run.id] ?? "") : ""));
  const trace = useStreamStore((s) => (expanded ? s.runTraces[run.id] : undefined));
  const traceEvents = trace?.events ?? EMPTY_TRACE;
  const traceHydrated = Boolean(trace?.hydrated);
  const logHydrated = useStreamStore((s) => (expanded ? Boolean(s.logHydrated[run.id]) : false));
  const [flashing, setFlashing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const handledFocusNonceRef = useRef(0);

  useEffect(() => {
    if (isRunning) {
      setExpanded(true);
    }
  }, [isRunning]);

  useEffect(() => {
    if (!isFocused || focusNonce === 0 || handledFocusNonceRef.current === focusNonce) return;
    handledFocusNonceRef.current = focusNonce;
    setExpanded(true);
    setFlashing(true);
    rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    const timer = window.setTimeout(() => setFlashing(false), 1600);
    return () => window.clearTimeout(timer);
  }, [isFocused, focusNonce]);

  useEffect(() => {
    if (!expanded) return;
    if (!traceHydrated) {
      void hydrateRunTrace(reqId, run.id, false);
    }
    if (!logHydrated) {
      void hydrateRunLog(reqId, run.id, false);
    }
  }, [expanded, logHydrated, reqId, run.id, traceHydrated]);

  const tone = AGENT_RUN_TONE[effectiveRun.status];
  const badgeVariant = tone === "danger" ? "error" : tone === "neutral" ? "secondary" : tone;
  const dotClass =
    effectiveRun.status === "running"
      ? "running"
      : effectiveRun.status === "succeeded"
        ? "ready"
        : effectiveRun.status === "failed"
          ? "approval-pending"
          : "";
  const durationLabel =
    effectiveRun.durationMs !== undefined && effectiveRun.durationMs > 0
      ? formatDurationHuman(effectiveRun.durationMs)
      : null;
  const totalTokens = effectiveRun.usage?.totalTokens ?? null;
  const actionLabel = formatAgentActionLabel(language, effectiveRun.action);
  const statusLabel = formatAgentStatusLabel(language, effectiveRun.status);

  return (
    <div
      ref={rootRef}
      className={`run-track ${flashing ? "flash-highlight" : ""}`}
      data-testid={`run-track-${run.id}`}
      data-run-status={effectiveRun.status}
    >
      <button
        type="button"
        className="run-track-summary"
        aria-expanded={expanded}
        aria-label={t(language, expanded ? "center.runTrackCollapse" : "center.runTrackExpand")}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="run-track-left">
          <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} className="shrink-0 text-muted-foreground" />
          <span className={`sb-dot ${dotClass}`} aria-hidden="true" />
          <span className="font-mono text-xs text-muted-foreground">#{index + 1}</span>
          <span className="font-medium text-foreground">{actionLabel}</span>
          <span className="truncate font-mono text-xs text-muted-foreground max-w-[260px]">
            {effectiveRun.harness}/{effectiveRun.model}
          </span>
          {effectiveRun.modelFallback && effectiveRun.effectiveModel && (
            <Badge size="sm" variant="warning">
              {t(language, "drawer.degraded", { model: effectiveRun.effectiveModel })}
            </Badge>
          )}
        </span>
        <span className="run-track-right">
          {isRunning ? (
            <LiveTimer startedAt={effectiveRun.startedAt} />
          ) : (
            durationLabel && <span className="text-xs text-muted-foreground tabular-nums">{durationLabel}</span>
          )}
          {totalTokens !== null && totalTokens > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">{formatTokenCount(totalTokens)} tok</span>
          )}
          <Badge size="sm" variant={badgeVariant}>
            <Icon
              icon={isRunning ? Loader2 : effectiveRun.status === "succeeded" ? Check : X}
              size={14}
              className={isRunning ? "spin" : undefined}
            />
            <span>{statusLabel}</span>
          </Badge>
        </span>
      </button>

      {expanded && (
        <div className="run-track-body">
          {effectiveRun.errorSummary && (
            <div className="text-xs text-destructive-foreground">
              {effectiveRun.errorSummary}
            </div>
          )}

          <div className="run-track-console-wrap">
            <ConsoleOutput
              runId={run.id}
              rawLog={rawLog}
              traceEvents={traceEvents}
              hasTrace={trace?.hasTrace}
              traceHydrated={traceHydrated}
              isRunning={isRunning}
              language={language}
              emptyText={t(language, isRunning ? "drawer.waiting" : "drawer.consoleEmpty")}
              compact
              trailingActions={
                <>
                  <Button
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                    data-testid={`run-track-audit-${run.id}`}
                    title={t(language, "center.runTrackAudit")}
                    aria-label={t(language, "center.runTrackAudit")}
                    onClick={() => void openRunAudit(reqId, run.id)}
                  >
                    <Icon icon={BarChart3} size={14} />
                  </Button>
                  {isRunning && (
                    <AsyncButton
                      size="icon-xs"
                      type="button"
                      variant="destructive-outline"
                      data-action="cancel-run"
                      data-testid="cancel-run-btn"
                      title={t(language, "drawer.stop")}
                      aria-label={t(language, "drawer.stop")}
                      onAction={() => cancelRun(reqId, run.id)}
                    >
                      <Icon icon={Square} size={14} />
                    </AsyncButton>
                  )}
                </>
              }
            />
          </div>
        </div>
      )}
    </div>
  );
});
