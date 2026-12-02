import { Check, CircleOff, Loader2, Terminal, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentRunRecord, RequirementDetail, TimelineEvent } from "../../../core/types.ts";
import { formatAgentActionLabel, formatAgentStatusLabel, t, type MessageKey } from "../../i18n.ts";
import { openHandoff, openRunConsole } from "../../queries.ts";
import { AGENT_RUN_TONE, formatDateTime, formatDurationHuman } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { mapRunToneToBadge } from "./presentation.ts";

type TimelineFilter = "all" | "agent" | "review" | "verify" | "system";

function timelineCategory(ev: TimelineEvent): TimelineFilter {
  if (ev.kind.startsWith("review_") || ev.kind === "design_review_submitted") return "review";
  if (ev.kind.startsWith("verification_") || ev.kind === "verified" || ev.kind === "manual_checked") return "verify";
  if (ev.kind === "agent_run_started" || ev.kind === "agent_run_finished" || ev.kind === "agent_handoff" || ev.actor === "agent") {
    return "agent";
  }
  return "system";
}

export function TimelineRunsTabInner({
  d,
  runs,
  hasQueryClient,
}: {
  d: RequirementDetail;
  runs: AgentRunRecord[];
  hasQueryClient: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const setInspectedRunId = useUiStore((s) => s.setInspectedRunId);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("all");

  const events = useMemo(() => {
    const rev = [...d.state.timeline].reverse();
    if (timelineFilter === "all") return rev;
    return rev.filter((ev) => timelineCategory(ev) === timelineFilter);
  }, [d.state.timeline, timelineFilter]);

  return (
    <div className="doc-flow">
      {runs.length > 0 && (
        <section className="doc-section">
          <div className="doc-section-head">
            <h3>{t(language, "timeline.runs")}</h3>
            <Button size="xs" variant="ghost" type="button" onClick={() => void openHandoff(d.state.id)}>
              {t(language, "timeline.viewHandoff")}
            </Button>
          </div>
          {runs.map((r) => (
            <div
              key={r.id}
              className="timeline-item"
              data-testid={`timeline-run-row-${r.id}`}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Badge size="sm" variant={mapRunToneToBadge(AGENT_RUN_TONE[r.status])}>
                  <Icon
                    icon={
                      r.status === "running"
                        ? Loader2
                        : r.status === "succeeded"
                          ? Check
                          : r.status === "cancelled"
                            ? CircleOff
                            : X
                    }
                    size={14}
                    className={r.status === "running" ? "spin" : undefined}
                  />{" "}
                  {formatAgentActionLabel(language, r.action)} · {formatAgentStatusLabel(language, r.status)}
                </Badge>
                <strong className="font-mono text-[12.5px]">
                  {r.harness} / {r.model}
                </strong>
                {r.modelFallback && r.effectiveModel && (
                  <Badge size="sm" variant="warning">
                    {t(language, "timeline.actual", { model: r.effectiveModel })}
                  </Badge>
                )}
                <span className="muted xs tabular-nums">
                  {formatDurationHuman(r.durationMs)}
                </span>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {hasQueryClient && (
                  <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    data-testid={`timeline-inspect-run-btn-${r.id}`}
                    onClick={() => {
                      setInspectedRunId(r.id);
                      setWorkspaceTab("audit");
                    }}
                  >
                    {t(language, "audit.inspectDetails")}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  data-testid={`view-run-output-btn-${r.id}`}
                  onClick={() => void openRunConsole(d.state.id, r.id)}
                >
                  {t(language, "timeline.viewOutput")}
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="doc-section">
        <div className="doc-section-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <h3>{t(language, "timeline.title")}</h3>
          <SegmentedControl
            size="sm"
            render={
              <RadioGroupPrimitive
                className="flex items-center"
                value={timelineFilter}
                onValueChange={(next) => next && setTimelineFilter(next as TimelineFilter)}
              />
            }
          >
            {(["all", "agent", "review", "verify", "system"] as const).map((f) => (
              <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                {t(language, `audit.timelineFilter.${f}` as MessageKey)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        <div className="timeline-rail">
          {events.map((ev, i) => {
            const cat = timelineCategory(ev);
            return (
              <div key={`${ev.at}-${i}`} className="timeline-item timeline-rail-item">
                <span className={`timeline-rail-dot tone-${cat}`} aria-hidden="true" />
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong className="text-[13px] font-medium">{ev.kind === "requirement_archived" ? t(language, "archive.timelineArchived") : ev.kind === "requirement_restored" ? t(language, "archive.timelineRestored") : ev.summary}</strong>
                    {ev.runId && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setInspectedRunId(ev.runId!);
                          void openRunConsole(d.state.id, ev.runId!);
                        }}
                      >
                        <Icon icon={Terminal} size={14} /> {ev.runId.slice(-6)}
                      </Button>
                    )}
                  </div>
                  <span className="muted text-xs tabular-nums">
                    {formatDateTime(ev.at, language)}
                  </span>
                </div>
                {ev.detail && (
                  <div className="muted text-xs mt-1">
                    {ev.detail}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
