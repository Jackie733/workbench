import type { RequirementDetail } from "../../../core/types.ts";
import { api, screenshotUrl } from "../../api.ts";
import { t, translateRef } from "../../i18n.ts";
import { guardRequirementRunLock, runBusy } from "../../queries.ts";
import { COVERAGE_META, isManualChecklistCriterion } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { BANNER_ACTION_ICONS, COVERAGE_ICONS, Icon } from "../Icon.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";

export function ManualChecksChecklistCard({
  d,
  runLocked,
  testId = "manual-checks-card",
  compact = false,
}: {
  d: RequirementDetail;
  runLocked: boolean;
  testId?: string;
  compact?: boolean;
}) {
  const language = useUiStore((st) => st.language);
  const busy = useUiStore((st) => st.busy);
  const showToastKey = useUiStore((st) => st.showToastKey);
  const s = d.state;
  const items = d.validity.coverage.items.filter((item) => isManualChecklistCriterion(item.criterion));
  const latestShotBatch =
    s.screenshotBatches && s.screenshotBatches.length > 0
      ? s.screenshotBatches[s.screenshotBatches.length - 1]
      : null;
  if (items.length === 0) return null;

  const passedCount = items.filter((item) => item.state === "passed").length;
  const content = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="min-w-0 flex items-center gap-2 flex-wrap">
          <h4 className="text-[13px] font-semibold text-foreground flex items-center gap-1.5 m-0">
            <Icon icon={BANNER_ACTION_ICONS.focus_manual_checks} size={14} className="text-muted-foreground" />
            <span>{t(language, "accept.manualChecksTitle")}</span>
          </h4>
          <span className="text-xs text-muted-foreground tabular-nums">
            {passedCount}/{items.length}
          </span>
        </div>
        {latestShotBatch && latestShotBatch.shots.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {t(language, "accept.manualChecksViewScreenshots")} ·{" "}
            {t(language, "accept.screenshotsCount", { count: latestShotBatch.shots.length })}
          </span>
        )}
      </div>
      <p className="text-[13px] text-muted-foreground mt-0 mb-2">{t(language, "accept.manualChecksHint")}</p>

      <div className="manual-check-list">
        {items.map((item) => {
          const passed = item.state === "passed";
          const stateLabel = passed
            ? t(language, "spec.manualVerified")
            : item.state === "stale"
              ? t(language, "accept.manualStateStale")
              : item.state === "unverified"
                ? t(language, "accept.manualStateUnverified")
                : COVERAGE_META[item.state].labels[language];
          const stateTone =
            passed
              ? "success"
              : item.state === "stale" || item.state === "unavailable"
                ? "warning"
                : item.state === "failed"
                  ? "error"
                  : "secondary";
          return (
            <div
              key={item.criterion.id}
              className="manual-check-row"
              data-testid={`${testId}-row-${item.criterion.id}`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                  <span className={`status-dot ${stateTone === "secondary" ? "" : stateTone}`} aria-hidden="true" />
                  <span className="req-id font-medium">{item.criterion.id}</span>
                  <span className="text-foreground font-medium [overflow-wrap:anywhere]">
                    {item.criterion.description}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    · {item.criterion.required ? t(language, "common.required") : t(language, "common.reference")}
                  </span>
                  <Badge variant={stateTone} size="sm">
                    <Icon icon={COVERAGE_ICONS[item.state]} size={14} /> {stateLabel}
                  </Badge>
                </div>
                {item.criterion.steps?.trim() && (
                  <div className="text-[13px] text-muted-foreground mt-1 pl-3.5 [overflow-wrap:anywhere]">
                    <span className="font-medium text-foreground/80">{t(language, "spec.manualStepsLabel")}</span>
                    <span className="whitespace-pre-wrap">{item.criterion.steps}</span>
                  </div>
                )}
                {(item.reason || item.reasonKey) && (
                  <div className="text-[12.5px] text-warning-foreground mt-1 pl-3.5 [overflow-wrap:anywhere]">
                    {translateRef(language, item.reasonKey, item.reason ?? "", item.reasonParams)}
                  </div>
                )}
              </div>
              {s.stage === "coding" && (
                <AsyncButton
                  size="xs"
                  variant={passed ? "secondary" : "outline"}
                  type="button"
                  data-testid={`${testId}-toggle-${item.criterion.id}`}
                  aria-pressed={passed}
                  disabled={busy || runLocked}
                  onAction={async () => {
                    const requestProjectId = useUiStore.getState().activeProjectId;
                    if (guardRequirementRunLock(s.id)) return;
                    const out = await runBusy(() =>
                      api.setManualCheck(s.id, {
                        criterionId: item.criterion.id,
                        checked: !passed,
                        expectedRevision: s.revision,
                      }, requestProjectId),
                    );
                    if (out) {
                      showToastKey("spec.manualCheckSaved");
                    }
                  }}
                >
                  {passed ? t(language, "spec.manualVerified") : t(language, "spec.manualMarkVerified")}
                </AsyncButton>
              )}
            </div>
          );
        })}
      </div>

      {!compact && latestShotBatch && latestShotBatch.shots.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-3">
          {latestShotBatch.shots.slice(0, 4).map((shot) => (
            <a
              key={shot.id}
              href={screenshotUrl(s.id, shot.id)}
              target="_blank"
              rel="noreferrer"
              className="block"
              title={shot.label}
            >
              <img
                src={screenshotUrl(s.id, shot.id)}
                alt={shot.label}
                className="h-14 w-24 rounded-md border object-cover"
              />
            </a>
          ))}
        </div>
      )}
    </>
  );

  if (compact) {
    return (
      <div className="acceptance-subband" data-testid={testId}>
        {content}
      </div>
    );
  }

  return (
    <section className="doc-section" data-testid={testId}>
      {content}
    </section>
  );
}
