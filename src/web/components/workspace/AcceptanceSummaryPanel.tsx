import { useState } from "react";
import { AlertTriangle, ChevronRight, ExternalLink, Play, RefreshCw, ShieldCheck, Square } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { api, screenshotUrl } from "../../api.ts";
import { t } from "../../i18n.ts";
import { handleBannerAction, quickAcceptAndDeliver, queryClient, queryKeys, useDiffQuery, usePreviewQuery, useRequirementRunLock } from "../../queries.ts";
import { isManualChecklistCriterion } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button, buttonVariants } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ManualChecksChecklistCard } from "./ManualChecksChecklistCard.tsx";
import { ScreenshotLightbox } from "./ScreenshotLightbox.tsx";
import { latestScenarioScreenshotBatch, screenshotBatchSource, screenshotPhaseBadge } from "./screenshotEvidence.ts";
import { ReviewVerifiedChecksList } from "./shared.tsx";

export function AcceptanceSummaryPanel({
  d,
  runLocked,
  onOpenDiff,
}: {
  d: RequirementDetail;
  runLocked: boolean;
  onOpenDiff: () => void;
}) {
  const language = useUiStore((st) => st.language);
  const activeProjectId = useUiStore((st) => st.activeProjectId);
  const busy = useUiStore((st) => st.busy);
  const setModal = useUiStore((st) => st.setModal);
  const [lightbox, setLightbox] = useState<{ batchId: string; index: number } | null>(null);
  const { data: diffData } = useDiffQuery(activeProjectId, d.state.id, true, false);
  const { data: previewData } = usePreviewQuery(activeProjectId, d.state.id, true);
  const activeLockRun = useRequirementRunLock(d.state.id);
  // Non-blocking review: a read-only background review run must never lock the human out of accepting.
  const writeLocked = Boolean(runLocked && (!activeLockRun || activeLockRun.action !== "review"));
  const s = d.state;
  const preview = previewData?.preview ?? null;
  const cov = d.validity.coverage;
  const rev = s.reviewReport;
  const revState = d.validity.reviewValidity.effectiveState;
  const tamperingSignals = diffData?.testTamperingSignals ?? [];
  const fileCount = diffData?.observation?.files.length ?? 0;
  const latestScenarioBatch = latestScenarioScreenshotBatch(
    s.screenshotBatches,
    d.validity.provenance.codeSnapshotHash,
  );
  const latestShotBatch =
    latestScenarioBatch ??
    (s.screenshotBatches && s.screenshotBatches.length > 0
      ? s.screenshotBatches[s.screenshotBatches.length - 1]
      : null);
  const showScreenshots = Boolean(s.uiRelated || (latestShotBatch && latestShotBatch.shots.length > 0));
  const activeLightboxBatch = lightbox
    ? (s.screenshotBatches ?? []).find((batch) => batch.id === lightbox.batchId) ?? null
    : null;
  const lightboxHasShots = Boolean(activeLightboxBatch && activeLightboxBatch.shots.length > 0);
  const manualItems = cov.items.filter((item) => isManualChecklistCriterion(item.criterion));
  const manualPending = d.validity.manualCheckPending ?? null;
  const blockingReview = rev?.verdict === "block" && (revState === "current" || revState === "stale");
  const reviewNeedsAttention = revState === "stale" || (revState === "current" && rev?.verdict !== "pass");
  const hasDanger = tamperingSignals.length > 0 || blockingReview;
  const readyForAcceptance = d.validity.acceptanceGate.ok && !manualPending && !reviewNeedsAttention && !hasDanger;
  const gateToneClass = hasDanger ? "is-danger" : readyForAcceptance ? "is-ready" : "is-warn";
  const manualPendingHint = manualPending
    ? t(language, "accept.manualChecksPendingHint", {
        count: manualPending.pendingItems.length,
        ids: manualPending.pendingIds.join(", "),
      })
    : null;

  const reviewLabel =
    rev && revState === "current"
      ? rev.verdict === "pass"
        ? t(language, "accept.reviewPassed")
        : rev.verdict === "block"
          ? t(language, "accept.reviewBlock")
          : t(language, "accept.reviewConcern")
      : revState === "stale"
        ? t(language, "accept.reviewStale")
        : t(language, "accept.reviewMissing");

  const reviewDotTone =
    rev && revState === "current"
      ? rev.verdict === "pass"
        ? "success"
        : rev.verdict === "block"
          ? "error"
          : "warning"
      : revState === "stale"
        ? "warning"
        : "";

  const covDotTone = d.validity.acceptanceGate.ok ? "success" : "warning";
  const diffDotTone = tamperingSignals.length > 0 ? "error" : fileCount > 0 ? "info" : "";

  const handleStartPreview = async () => {
    try {
      const res = await api.startRequirementPreview(s.id, activeProjectId);
      queryClient.setQueryData(queryKeys.preview(activeProjectId, s.id), res);
      if (res.preview.url) {
        useUiStore.getState().showToastKey("preview.startedToast", { url: res.preview.url });
      }
    } catch (err) {
      await queryClient.invalidateQueries({ queryKey: queryKeys.preview(activeProjectId, s.id) });
      useUiStore.getState().showToastError(err);
    }
  };

  const handleStopPreview = async () => {
    try {
      const res = await api.stopRequirementPreview(s.id, activeProjectId);
      queryClient.setQueryData(queryKeys.preview(activeProjectId, s.id), res);
      useUiStore.getState().showToastKey("preview.stoppedToast");
    } catch (err) {
      await queryClient.invalidateQueries({ queryKey: queryKeys.preview(activeProjectId, s.id) });
      useUiStore.getState().showToastError(err);
    }
  };

  const handleTouchPreview = async () => {
    try {
      const res = await api.touchRequirementPreview(s.id, activeProjectId);
      queryClient.setQueryData(queryKeys.preview(activeProjectId, s.id), res);
      if (res.touched) {
        useUiStore.getState().showToastKey("preview.keepaliveToast");
      }
    } catch (err) {
      await queryClient.invalidateQueries({ queryKey: queryKeys.preview(activeProjectId, s.id) });
      useUiStore.getState().showToastError(err);
    }
  };

  const isPreviewRunning = preview?.state === "running";
  const isLocalOnlyPreview = Boolean(previewData?.localOnly);

  return (
    <section
      className={`acceptance-gate ${gateToneClass}`}
      aria-label={t(language, "accept.panelTitle")}
      data-testid="acceptance-summary-panel"
    >
      <div className="acceptance-gate-head">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Icon icon={ShieldCheck} size={14} className="text-foreground shrink-0" />
          <h3 className="m-0 text-[13.5px] font-semibold tracking-tight">{t(language, "accept.panelTitle")}</h3>
          <Badge variant={hasDanger ? "error" : readyForAcceptance ? "success" : "warning"} size="sm">
            {t(language, blockingReview ? "accept.overrideRequired" : readyForAcceptance ? "accept.ready" : "accept.needsReview")}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {isPreviewRunning ? (
            <>
              {!isLocalOnlyPreview && preview?.url ? (
                <>
                  <a
                    href={preview.url}
                    target="_blank"
                    rel="noreferrer"
                    className={buttonVariants({ size: "xs", variant: "outline" })}
                    data-testid="preview-open-link"
                  >
                    <Icon icon={ExternalLink} size={14} />
                    {t(language, "preview.openLink")}
                  </a>
                  <AsyncButton
                    size="xs"
                    variant="ghost"
                    type="button"
                    data-testid="preview-keepalive-btn"
                    disabled={busy}
                    onAction={handleTouchPreview}
                  >
                    <Icon icon={RefreshCw} size={14} />
                    {t(language, "preview.keepaliveBtn")}
                  </AsyncButton>
                </>
              ) : (
                <Badge variant="secondary" size="sm" data-testid="preview-local-only-badge">
                  {t(language, "preview.localOnlyBadge")}
                </Badge>
              )}
              <AsyncButton
                size="xs"
                variant="ghost"
                type="button"
                data-testid="preview-stop-btn"
                disabled={busy}
                onAction={handleStopPreview}
              >
                <Icon icon={Square} size={14} />
                {t(language, "preview.stopBtn")}
              </AsyncButton>
            </>
          ) : isLocalOnlyPreview ? (
            <Badge variant="secondary" size="sm" data-testid="preview-local-only-badge">
              {t(language, "preview.localOnlyBadge")}
            </Badge>
          ) : previewData?.configured ? (
            <AsyncButton
              size="xs"
              variant="outline"
              type="button"
              data-testid="preview-start-btn"
              disabled={busy}
              onAction={handleStartPreview}
            >
              <Icon icon={Play} size={14} />
              {t(language, "preview.startBtn")}
            </AsyncButton>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              type="button"
              data-testid="preview-configure-btn"
              onClick={() => setModal({ kind: "routing", tab: "verification", draft: null })}
            >
              {t(language, "preview.configureBtn")}
            </Button>
          )}
          <Button size="xs" variant="ghost" type="button" onClick={onOpenDiff} data-testid="acceptance-view-diff-btn">
            {t(language, "accept.viewDiffBtn")}
          </Button>
          {readyForAcceptance && !hasDanger && (
            <AsyncButton
              size="xs"
              type="button"
              variant="default"
              data-testid="acceptance-quick-accept-deliver-btn"
              disabled={busy || writeLocked || !d.validity.acceptanceGate.ok || Boolean(manualPending)}
              onAction={() => quickAcceptAndDeliver(d)}
            >
              {t(language, "accept.quickAcceptDeliver")}
            </AsyncButton>
          )}
          <AsyncButton
            size="xs"
            type="button"
            variant={readyForAcceptance && !hasDanger ? "outline" : "default"}
            data-testid="acceptance-summary-accept-btn"
            disabled={busy || writeLocked || !d.validity.acceptanceGate.ok || Boolean(manualPending)}
            aria-describedby={manualPendingHint ? "acceptance-manual-pending-hint" : undefined}
            onAction={() => handleBannerAction(d, "accept")}
          >
            {t(language, "accept.exitAccept")}
          </AsyncButton>
        </div>
      </div>

      <div className="acceptance-metrics">
        <div className="acceptance-metric" data-testid="acceptance-credibility-card">
          <div className="text-xs text-muted-foreground">{t(language, "accept.credibilityTitle")}</div>
          <div className="flex items-start gap-1.5 text-[13.5px] font-semibold leading-snug tabular-nums">
            <span className={`status-dot mt-[5px] ${covDotTone}`} aria-hidden="true" />
            <span>{t(language, "accept.coverageLine", { passed: cov.requiredPassed, total: cov.requiredTotal })}</span>
          </div>
          {d.validity.baselineOnlyWarning && (
            <div data-testid="fast-track-baseline-warning" className="mt-1 flex items-start gap-1.5 text-xs leading-snug text-warning-foreground">
              <Icon icon={AlertTriangle} size={14} className="mt-0.5 shrink-0" />
              <span>{t(language, "accept.fastTrackBaselineWarn")}</span>
            </div>
          )}
        </div>

        <div className="acceptance-metric">
          <div className="text-xs text-muted-foreground">{t(language, "accept.reviewTitle")}</div>
          <div className="flex items-start gap-1.5 text-[13.5px] font-semibold leading-snug">
            <span className={`status-dot mt-[5px] ${reviewDotTone}`} aria-hidden="true" />
            <span>{reviewLabel}</span>
          </div>
          {rev && (
            <div className="text-xs text-muted-foreground font-mono truncate">
              {rev.reviewerHarness}/{rev.reviewerModel}
            </div>
          )}
        </div>

        <div className="acceptance-metric" data-testid="acceptance-diff-card">
          <div className="text-xs text-muted-foreground">{t(language, "accept.diffTitle")}</div>
          <div className="flex items-start gap-1.5 text-[13.5px] font-semibold leading-snug tabular-nums">
            <span className={`status-dot mt-[5px] ${diffDotTone}`} aria-hidden="true" />
            <span>{t(language, "accept.diffFilesCount", { count: fileCount })}</span>
          </div>
          {tamperingSignals.length > 0 && (
            <div data-testid="acceptance-tampering-warning" className="mt-1 flex items-start gap-1.5 text-xs leading-snug text-destructive-foreground">
              <Icon icon={AlertTriangle} size={14} className="mt-0.5 shrink-0" />
              <span>{t(language, "accept.tamperingWarn", { detail: tamperingSignals.join("；") })}</span>
            </div>
          )}
        </div>
      </div>

      {showScreenshots && (
        <div className="acceptance-subband space-y-2" data-testid="acceptance-screenshots-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold">{t(language, "accept.screenshotsTitle")}</span>
              {latestShotBatch && (
                <Badge
                  variant={screenshotBatchSource(latestShotBatch) === "scenario" ? "success" : "secondary"}
                  size="sm"
                  data-testid="acceptance-screenshot-source-badge"
                >
                  {t(
                    language,
                    screenshotBatchSource(latestShotBatch) === "scenario"
                      ? "shot.source.scenario"
                      : "shot.source.matrix",
                  )}
                </Badge>
              )}
              <span className="text-xs text-muted-foreground">
                {t(language, "accept.screenshotsCount", { count: latestShotBatch?.shots.length ?? 0 })}
              </span>
            </div>
          </div>
          {latestShotBatch && latestShotBatch.shots.length > 0 ? (
            <div className="flex flex-wrap gap-2.5">
              {latestShotBatch.shots.slice(0, 4).map((shot) => {
                const phaseLabel = screenshotPhaseBadge(language, shot.phase);
                return (
                  <button
                    key={shot.id}
                    type="button"
                    className="group relative block w-32 cursor-zoom-in overflow-hidden rounded-md border border-border bg-muted/30 p-0 text-left transition-colors hover:border-primary/50"
                    data-testid={`acceptance-screenshot-${shot.id}`}
                    title={shot.label}
                    aria-label={shot.label}
                    onClick={() => {
                      const shotIndex = latestShotBatch.shots.findIndex((item) => item.id === shot.id);
                      if (shotIndex >= 0) setLightbox({ batchId: latestShotBatch.id, index: shotIndex });
                    }}
                  >
                    <img
                      src={screenshotUrl(s.id, shot.id)}
                      alt={shot.label}
                      className="h-[72px] w-full object-cover object-top"
                    />
                    {phaseLabel && (
                      <Badge
                        variant={shot.phase === "before" ? "secondary" : "success"}
                        size="sm"
                        className="absolute left-1 top-1"
                        data-testid={`acceptance-shot-phase-${shot.id}`}
                      >
                        {phaseLabel}
                      </Badge>
                    )}
                    <div className="truncate px-1.5 py-1 text-xs text-muted-foreground group-hover:text-foreground">
                      {shot.label}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground" data-testid="acceptance-screenshot-empty">
              {t(language, "shot.scenarioEmpty")}
            </div>
          )}
        </div>
      )}

      {lightboxHasShots && lightbox && activeLightboxBatch && (
        <ScreenshotLightbox
          requirementId={s.id}
          batch={activeLightboxBatch}
          index={lightbox.index}
          onIndexChange={(next) => setLightbox((prev) => (prev ? { ...prev, index: next } : prev))}
          onClose={() => setLightbox(null)}
        />
      )}

      {preview && (preview.state === "running" || preview.state === "failed") && (
        <div
          className="acceptance-subband space-y-1.5 text-xs"
          data-testid="acceptance-preview-status"
        >
          {preview.state === "running" && preview.url ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="status-dot success shrink-0" aria-hidden="true" />
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono font-semibold text-primary underline underline-offset-2"
                >
                  {preview.url}
                </a>
                <span className="text-muted-foreground">
                  {t(language, "preview.runningHint", {
                    minutes: Math.max(1, Math.round(preview.idleTimeoutMs / 60_000)),
                  })}
                </span>
              </div>
            </div>
          ) : (
            <div className="space-y-1 text-destructive-foreground">
              <div className="flex items-center gap-1.5 font-medium">
                <Icon icon={AlertTriangle} size={14} className="shrink-0" />
                <span>{preview.error ?? t(language, "preview.failedTitle")}</span>
              </div>
              {preview.logTail && (
                <Collapsible className="text-xs text-muted-foreground">
                  <CollapsibleTrigger className="doc-detail-trigger">
                    <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
                    <span>{t(language, "preview.showLogs")}</span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted/50 p-2 font-mono text-xs whitespace-pre-wrap">
                      {preview.logTail}
                    </pre>
                  </CollapsiblePanel>
                </Collapsible>
              )}
            </div>
          )}
        </div>
      )}

      {rev?.verifiedChecks && rev.verifiedChecks.length > 0 && (
        <ReviewVerifiedChecksList
          checks={rev.verifiedChecks}
          language={language}
          testId="acceptance-verified-checks"
          compact
        />
      )}

      {manualItems.length > 0 && (
        <ManualChecksChecklistCard
          d={d}
          runLocked={runLocked}
          testId="acceptance-manual-checks-card"
          compact
        />
      )}

      {manualPendingHint && (
        <div
          className="acceptance-subband flex items-center gap-1.5 py-2 text-xs text-warning-foreground bg-warning/5"
          id="acceptance-manual-pending-hint"
          data-testid="acceptance-manual-pending-hint"
        >
          <Icon icon={AlertTriangle} size={14} className="shrink-0" />
          <span>{manualPendingHint}</span>
        </div>
      )}
    </section>
  );
}
