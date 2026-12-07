import { useState } from "react";
import { useUiStore } from "../../stores/uiStore.ts";
import { AlertTriangle, ChevronRight, MessageSquare, Play, ShieldCheck } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { t, translateRef, type UiLanguage } from "../../i18n.ts";
import { executeVerify, guardRequirementRunLock, runBusy } from "../../queries.ts";
import { COVERAGE_META, describeEvidenceContext } from "../../state.ts";
import type { UiStoreState } from "../../stores/uiStore.ts";
import { CALLOUT_TONE_ICONS, COVERAGE_ICONS, Icon } from "../Icon.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
import { mapTone } from "./shared.tsx";

export function CriteriaCoverageSection({
  d,
  language,
  busy,
  runLocked,
  annotationCounts,
  openAnnotate,
  showToastKey,
}: {
  d: RequirementDetail;
  language: UiLanguage;
  busy: boolean;
  runLocked: boolean;
  annotationCounts: Record<string, number>;
  openAnnotate: (anchor: string, initialMessage?: string) => void;
  showToastKey: UiStoreState["showToastKey"];
}) {
  const { state: s, validity } = d;
  const [expanded, setExpanded] = useState(true);

  return (
    <section className="doc-section">
      <Collapsible open={expanded} onOpenChange={setExpanded} className="doc-collapsible">
        <div className="doc-section-head">
          <CollapsibleTrigger className="doc-collapsible-trigger" data-testid="toggle-criteria-section-btn">
            <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
            <h3 className="tabular-nums">
              {t(language, "spec.criteriaHeading", {
                passed: validity.coverage.requiredPassed,
                total: validity.coverage.requiredTotal,
              })}
            </h3>
          </CollapsibleTrigger>
          {validity.evidenceContext !== "live" && (
            <Badge
              size="sm"
              variant={
                validity.evidenceContext === "accepted" || validity.evidenceContext === "aggregated"
                  ? "success"
                  : "warning"
              }
              data-testid="coverage-context-badge"
            >
              <Icon
                icon={
                  validity.evidenceContext === "accepted" || validity.evidenceContext === "aggregated"
                    ? ShieldCheck
                    : AlertTriangle
                }
                size={14}
              />{" "}
              {validity.evidenceContext === "aggregated"
                ? t(language, "spec.coverageAggregated")
                : validity.evidenceContext === "accepted"
                  ? t(language, "spec.coverageAccepted")
                  : t(language, "spec.coverageLegacy")}
            </Badge>
          )}
        </div>
        <CollapsiblePanel>
          <div className="doc-collapsible-body">
            {validity.evidenceContext !== "live" && (() => {
              const evInfo = describeEvidenceContext(validity, null, language);
              return (
                <Alert
                  variant={mapTone(evInfo.tone) === "error" ? "error" : evInfo.tone === "success" ? "success" : evInfo.tone === "warning" ? "warning" : "info"}
                  data-testid="evidence-provenance-banner"
                  className="mb-2.5 text-xs"
                >
                  <Icon icon={CALLOUT_TONE_ICONS[evInfo.tone]} size={14} />
                  <AlertTitle>{evInfo.title}</AlertTitle>
                  <AlertDescription className="text-foreground">
                    {evInfo.acceptedAtText && (
                      <span>{t(language, "spec.evidenceAcceptedAt", { time: evInfo.acceptedAtText })}</span>
                    )}
                    <div className="text-muted-foreground">{evInfo.provenanceText}</div>
                    {evInfo.unavailableReason && <div>{evInfo.unavailableReason}</div>}
                  </AlertDescription>
                </Alert>
              );
            })()}
            {validity.coverage.items.length === 0 ? (
              <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                {t(language, "spec.noCriteria")}
              </p>
            ) : (
              validity.coverage.items.map((item) => {
                const meta = COVERAGE_META[item.state];
                const critAnchor = t(language, "spec.criterionAnchor", { id: item.criterion.id });
                const critAnnotCount = annotationCounts[critAnchor] ?? 0;
                const runDisabled = busy || runLocked;
                return (
                  <div
                    key={item.criterion.id}
                    className="criteria-row"
                    data-testid={`crit-${item.criterion.id}`}
                    data-anchor-target={critAnchor}
                  >
                    <Badge variant={mapTone(meta.tone)}>
                      <Icon icon={COVERAGE_ICONS[item.state]} size={14} />
                      {meta.labels[language]}
                    </Badge>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                        <span className="req-id" style={{ marginRight: 6 }}>
                          {item.criterion.id}
                        </span>
                        {item.criterion.description}
                        <Badge variant="secondary" className="ms-1.5">
                          {item.criterion.required
                            ? t(language, "common.required")
                            : t(language, "common.reference")}
                        </Badge>
                        {(item.criterion.kind === "manual" || (!item.criterion.command && Boolean(item.criterion.steps))) && (
                          <Badge variant="info" className="ms-1.5">
                            {t(language, "spec.manualBadge")}
                          </Badge>
                        )}
                      </div>
                      {item.criterion.command && <div className="crit-cmd">{item.criterion.command}</div>}
                      {item.criterion.steps && (
                        <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                          <strong>{t(language, "spec.manualStepsLabel")}</strong>
                          {item.criterion.steps}
                        </div>
                      )}
                      {(item.reason || item.reasonKey) && (
                        <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                          {translateRef(language, item.reasonKey, item.reason ?? "", item.reasonParams)}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {!s.archivedAt && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size={critAnnotCount > 0 ? "xs" : "icon-xs"}
                                variant="ghost"
                                type="button"
                                className="text-muted-foreground hover:text-foreground"
                                data-action="annotate-anchor"
                                data-anchor={critAnchor}
                                aria-label={t(language, "spec.annotateTitle")}
                                onClick={() => openAnnotate(critAnchor)}
                              />
                            }
                          >
                            <Icon icon={MessageSquare} size={14} />
                            {critAnnotCount > 0 && <span className="md-annot-count">{critAnnotCount}</span>}
                          </TooltipTrigger>
                          <TooltipPopup>{t(language, "spec.annotateTitle")}</TooltipPopup>
                        </Tooltip>
                      )}
                      {!item.criterion.command && s.stage === "coding" && (
                        <AsyncButton
                          size="xs"
                          variant={item.state === "passed" ? "default" : "outline"}
                          type="button"
                          data-testid={`manual-check-${item.criterion.id}`}
                          disabled={runDisabled}
                          onAction={async () => {
                            const requestProjectId = useUiStore.getState().activeProjectId;
                            if (guardRequirementRunLock(s.id)) return;
                            const nextChecked = item.state !== "passed";
                            const out = await runBusy(() =>
                              api.setManualCheck(s.id, {
                                criterionId: item.criterion.id,
                                checked: nextChecked,
                                expectedRevision: s.revision,
                              }, requestProjectId),
                            );
                            if (out) {
                              showToastKey("spec.manualCheckSaved");
                            }
                          }}
                        >
                          {item.state === "passed"
                            ? t(language, "spec.manualVerified")
                            : t(language, "spec.manualMarkVerified")}
                        </AsyncButton>
                      )}
                      {item.criterion.command && s.stage !== "done" && s.stage !== "cancelled" && (
                        <Tooltip>
                          <TooltipTrigger
                            render={<span className="inline-flex" tabIndex={runDisabled ? 0 : undefined} />}
                          >
                            <AsyncButton
                              size="icon-xs"
                              variant="ghost"
                              type="button"
                              className="text-muted-foreground hover:text-foreground"
                              data-testid={`run-criterion-btn-${item.criterion.id}`}
                              aria-label={t(language, "spec.run")}
                              disabled={runDisabled}
                              onAction={() =>
                                executeVerify(s.id, {
                                  command: item.criterion.command!,
                                  criterionIds: [item.criterion.id],
                                }).then((res) => {
                                  if (res) {
                                    showToastKey(
                                      res.runs[0]?.passed ? "spec.verifiedPassed" : "spec.verifiedFailed",
                                      { id: item.criterion.id },
                                      !res.runs[0]?.passed,
                                    );
                                  }
                                })
                              }
                            >
                              <Icon icon={Play} size={14} />
                            </AsyncButton>
                          </TooltipTrigger>
                          <TooltipPopup>{t(language, "spec.run")}</TooltipPopup>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
