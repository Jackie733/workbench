import { useState } from "react";
import { ChevronRight, FileDiff } from "lucide-react";
import type { RequirementDetail, ReviewReport } from "../../../core/types.ts";
import { t, translateRef } from "../../i18n.ts";
import { dispatchFixFromReview, handleBannerAction, triggerActiveRun } from "../../queries.ts";
import { VERDICT_META } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon, VERDICT_ICONS } from "../Icon.tsx";
import { MarkdownView } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Label } from "../ui/label.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
import { mapTone, ReviewVerifiedChecksList } from "./shared.tsx";

export function SpecReviewCard({
  d,
  review,
  runLocked,
}: {
  d: RequirementDetail;
  review: ReviewReport;
  runLocked: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const { state: s, validity } = d;
  const revValid = validity.reviewValidity;
  const isReviewCurrent = revValid.effectiveState === "current";
  const findings = review.findings ?? [];
  const [selectedFindingIds, setSelectedFindingIds] = useState(() => {
    const nonLowFindings = findings.filter((finding) => finding.severity !== "low");
    return (nonLowFindings.length > 0 ? nonLowFindings : findings).map((finding) => finding.id);
  });
  const [detailsOpen, setDetailsOpen] = useState(
    () => review.verdict !== "pass" && revValid.effectiveState === "current",
  );

  const toggleFinding = (fid: string) => {
    setSelectedFindingIds((prev) => (prev.includes(fid) ? prev.filter((x) => x !== fid) : [...prev, fid]));
  };

  return (
    <section className={`review-panel ${VERDICT_META[review.verdict].tone}`} data-testid="review-report-card">
      <div className="doc-section-head mb-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <h3>{t(language, "review.title")}</h3>
          <Badge variant={mapTone(VERDICT_META[review.verdict].tone)} size="sm">
            <Icon icon={VERDICT_ICONS[review.verdict]} size={14} />{" "}
            {VERDICT_META[review.verdict].labels[language]}
          </Badge>
          <Badge
            variant={revValid.effectiveState === "current" ? "info" : "warning"}
            size="sm"
            className="whitespace-normal text-left"
          >
            {revValid.effectiveState === "current"
              ? t(language, "review.currentValid")
              : translateRef(language, revValid.reasonKey, t(language, "review.stale"))}
          </Badge>
          <span className="muted xs font-mono">
            {review.reviewerHarness} · {review.reviewerModel}
          </span>
        </div>
        <div className="flex gap-1.5 flex-wrap">
          {s.stage !== "done" && s.stage !== "cancelled" && review.verdict !== "pass" && (
            <>
              <AsyncButton
                size="xs"
                variant={isReviewCurrent ? "default" : "outline"}
                type="button"
                data-testid="review-fix-btn"
                disabled={busy || runLocked}
                onAction={() =>
                  dispatchFixFromReview(d, {
                    selectedFindingIds: findings.length > 0 ? selectedFindingIds : undefined,
                  })
                }
              >
                {isReviewCurrent
                  ? findings.length > 0 && selectedFindingIds.length > 0
                    ? t(language, "review.fixSelected", { count: selectedFindingIds.length })
                    : t(language, "core.action.fixPerReview")
                  : t(language, "review.fixStale")}
              </AsyncButton>
              <AsyncButton
                size="xs"
                variant="outline"
                type="button"
                data-testid="review-reject-btn"
                disabled={busy || runLocked}
                onAction={() => handleBannerAction(d, "request_changes")}
              >
                {t(language, "core.action.sendBack")}
              </AsyncButton>
              {isReviewCurrent && validity.acceptanceGate.ok && (
                <AsyncButton
                  size="xs"
                  variant="outline"
                  type="button"
                  data-testid="review-override-accept-btn"
                  disabled={busy || runLocked}
                  onAction={() => handleBannerAction(d, "accept")}
                >
                  {review.verdict === "block"
                    ? t(language, "core.action.ignoreBlockAccept")
                    : t(language, "core.action.acceptRisk")}
                </AsyncButton>
              )}
            </>
          )}
          {!s.archivedAt && <>
          <AsyncButton
            size="xs"
            variant={!isReviewCurrent ? "default" : "ghost"}
            type="button"
            data-testid="review-rerun-btn"
            disabled={busy || runLocked}
            onAction={() => triggerActiveRun(s.id, "review")}
          >
            {t(language, "review.rerun")}
          </AsyncButton>
          <AsyncButton
            size="xs"
            variant="ghost"
            type="button"
            data-testid="review-fresh-rerun-btn"
            disabled={busy || runLocked}
            onAction={() => triggerActiveRun(s.id, "review", { forceFreshSession: true })}
          >
            {t(language, "review.freshRerun")}
          </AsyncButton>
          </>}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  type="button"
                  className="text-muted-foreground hover:text-foreground"
                  data-testid="review-compare-diff-btn"
                  aria-label={t(language, "changes.dockToDrawer")}
                  onClick={() => {
                    setWorkspaceTab("diff");
                    setDrawerOpen(true);
                  }}
                />
              }
            >
              <Icon icon={FileDiff} size={14} />
            </TooltipTrigger>
            <TooltipPopup>{t(language, "changes.dockToDrawer")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      <div className="text-[14px] font-medium mb-2.5" data-testid="review-summary">{review.summary}</div>

      {review.verifiedChecks && review.verifiedChecks.length > 0 && (
        <ReviewVerifiedChecksList
          checks={review.verifiedChecks}
          language={language}
          testId="review-verified-checks"
        />
      )}

      {findings.length > 0 && (
        <div className="review-findings-list" data-testid="review-findings-list">
          {findings.map((f) => {
            const checked = selectedFindingIds.includes(f.id);
            const sevTone = f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "secondary";
            const sevLabel =
              f.severity === "high"
                ? t(language, "review.severity.high")
                : f.severity === "medium"
                  ? t(language, "review.severity.medium")
                  : t(language, "review.severity.low");
            return (
              <Label key={f.id} className="review-finding-item w-full font-normal items-start">
                {s.stage !== "done" && review.verdict !== "pass" && (
                  <Checkbox
                    className="mt-0.5"
                    checked={checked}
                    onCheckedChange={() => toggleFinding(f.id)}
                  />
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge variant={sevTone} size="sm">{sevLabel}</Badge>
                    <code className="xs text-muted-foreground">{f.id}</code>
                    <strong className="text-[13.5px]">{f.title}</strong>
                    {f.criterionIds && f.criterionIds.length > 0 && (
                      <Badge variant="info" size="sm">{f.criterionIds.join(", ")}</Badge>
                    )}
                  </div>
                  {f.files && f.files.length > 0 && (
                    <div className="muted xs font-mono" style={{ marginTop: 2 }}>
                      {t(language, "review.filesLabel")}
                      {f.files.join(" · ")}
                    </div>
                  )}
                  {f.suggestion && (
                    <div className="muted xs" style={{ marginTop: 2 }}>
                      {t(language, "review.suggestionLabel")}
                      {f.suggestion}
                    </div>
                  )}
                </div>
              </Label>
            );
          })}
        </div>
      )}

      <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
        <CollapsibleTrigger className="doc-detail-trigger">
          <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
          <span>{t(language, "review.expand")}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <MarkdownView markdown={review.markdown} className="md-body mt-2" />
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
