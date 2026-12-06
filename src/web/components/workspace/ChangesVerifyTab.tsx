import { useState } from "react";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { t, translateRef } from "../../i18n.ts";
import {
  dispatchFixFromReview,
  executeVerify,
  handleBannerAction,
  toggleVerificationLog,
  useDiffQuery,
} from "../../queries.ts";
import { describeEvidenceContext, EVIDENCE_META, VERDICT_META } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { EVIDENCE_ICONS, Icon } from "../Icon.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { ManualChecksChecklistCard } from "./ManualChecksChecklistCard.tsx";
import { ScreenshotEvidenceSection } from "./ScreenshotEvidenceSection.tsx";
import { mapTone } from "./shared.tsx";

export function ChangesVerifyTab({
  d,
  runLocked,
  hideManualChecks = false,
}: {
  d: RequirementDetail;
  runLocked: boolean;
  hideManualChecks?: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const busy = useUiStore((s) => s.busy);
  const expandedLogs = useUiStore((s) => s.expandedLogs);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);

  const [manualCmd, setManualCmd] = useState("");
  const [manualCriteria, setManualCriteria] = useState("");

  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const { state: s, validity } = d;
  const review = s.reviewReport;
  const revValid = validity.reviewValidity;
  const isDone = s.stage === "done";
  const isTerminal = isDone || s.stage === "cancelled";
  const { data: diffRes } = useDiffQuery(activeProjectId, s.id, true, false);
  const diffObs = diffRes?.observation ?? diffRes?.changes ?? null;
  const evidenceSummary = describeEvidenceContext(validity, diffRes ?? null, language);

  const grouped = new Map<string, { command: string; latest: (typeof validity.verifications)[number] }>();
  for (const ev of validity.verifications) {
    grouped.set(ev.record.command, { command: ev.record.command, latest: ev });
  }
  const evCards = Array.from(grouped.values()).reverse();

  const runManualVerify = async () => {
    const command = manualCmd.trim();
    if (!command) {
      showToastKey("changes.enterCommand", undefined, true);
      return;
    }
    const cids = manualCriteria
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const res = await executeVerify(s.id, { command, criterionIds: cids });
    if (res) {
      showToastKey(res.runs[0]?.passed ? "changes.verifyPassed" : "changes.verifyFailed", undefined, !res.runs[0]?.passed);
    }
  };

  return (
    <>
      {review && !isDone && (review.verdict !== "pass" || revValid.effectiveState === "stale") && (
        <Alert
          variant={revValid.effectiveState === "stale" ? "warning" : VERDICT_META[review.verdict].tone === "danger" ? "error" : VERDICT_META[review.verdict].tone === "success" ? "success" : "warning"}
          data-testid="changes-review-callout"
          className="mb-3.5"
        >
          <Icon icon={AlertTriangle} size={14} />
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2.5 text-foreground">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 3 }}>
                <strong>
                  {revValid.effectiveState === "stale"
                    ? t(language, "review.calloutStale")
                    : t(language, "review.calloutWithVerdict", {
                        verdict: VERDICT_META[review.verdict].labels[language],
                      })}
                </strong>
                <span className="xs muted">
                  {review.reviewerHarness}/{review.reviewerModel}
                </span>
              </div>
              <div className="xs">{review.summary}</div>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {!s.archivedAt && revValid.effectiveState === "current" && review.verdict !== "pass" && (
                <AsyncButton
                  size="xs"
                  type="button"
                  disabled={busy || runLocked}
                  onAction={() => dispatchFixFromReview(d)}
                >
                  {t(language, "core.action.fixPerReview")}
                </AsyncButton>
              )}
              <Button
                size="xs"
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => setWorkspaceTab("spec")}
              >
                {t(language, "review.viewFull")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <section className="doc-section">
        <div className="doc-section-head">
          <h3>{t(language, "changes.evidenceTitle")}</h3>
          {s.criteria.some((c) => c.command) && s.stage !== "done" && s.stage !== "cancelled" && (
            <AsyncButton
              size="xs"
              type="button"
              data-testid="run-all-verifications-btn"
              disabled={busy || runLocked}
              onAction={() => handleBannerAction(d, "run_all_verifications")}
            >
              {t(language, "changes.runAll")}
            </AsyncButton>
          )}
        </div>

        {evCards.length === 0 ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            {t(language, "changes.noRuns")}
          </p>
        ) : (
          evCards.map(({ command, latest }) => {
            const meta = EVIDENCE_META[latest.effectiveState];
            const log = expandedLogs[latest.record.id];
            return (
              <div key={latest.record.id} className="evidence-card" data-testid={`ev-${latest.record.id}`}>
                <div className="evidence-head">
                  <div className="evidence-info">
                    <Badge variant={mapTone(meta.tone)}>
                      <Icon icon={EVIDENCE_ICONS[latest.effectiveState]} size={14} />{" "}
                      {meta.labels[language]}
                    </Badge>
                    <code className="evidence-command">{command}</code>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {latest.record.durationMs}ms ·{" "}
                      {t(language, "changes.criteriaLinked", {
                        ids: latest.record.criterionIds.join(", ") || t(language, "changes.criteriaNone"),
                      })}
                    </span>
                  </div>
                  <div className="evidence-actions">
                    <Button
                      size="xs"
                      variant="outline"
                      type="button"
                      data-action="toggle-log"
                      onClick={() => void toggleVerificationLog(s.id, latest.record.id)}
                    >
                      {t(language, log !== undefined ? "changes.hideLog" : "changes.viewOutput")}
                    </Button>
                    {!isTerminal && (
                      <AsyncButton
                        size="xs"
                        variant="outline"
                        type="button"
                        data-testid={`evidence-rerun-btn-${latest.record.id}`}
                        disabled={busy || runLocked}
                        onAction={() =>
                          executeVerify(s.id, { command, criterionIds: latest.record.criterionIds }).then((res) => {
                            if (res) {
                              showToastKey(
                                res.runs[0]?.passed ? "changes.verifyPassed" : "changes.verifyFailedShort",
                                undefined,
                                !res.runs[0]?.passed,
                              );
                            }
                          })
                        }
                      >
                        {t(language, "changes.rerun")}
                      </AsyncButton>
                    )}
                  </div>
                </div>
                {(latest.staleReason || latest.staleReasonKey) && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                    {translateRef(language, latest.staleReasonKey, latest.staleReason ?? "", latest.staleReasonParams)}
                  </div>
                )}
                {log !== undefined && <ScrollArea className="evidence-log-scroll h-auto" overscrollContain><pre className="evidence-log">{log || t(language, "changes.noOutput")}</pre></ScrollArea>}
              </div>
            );
          })
        )}

        {!isTerminal && (
          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <Input
              className="flex-[2] min-w-[180px]"
              id="manual-verify-cmd"
              placeholder={t(language, "changes.manualCmdPlaceholder")}
              value={manualCmd}
              onChange={(e) => setManualCmd(e.target.value)}
            />
            <Input
              className="flex-1 min-w-[120px]"
              id="manual-verify-criteria"
              placeholder={t(language, "changes.manualCriteriaPlaceholder")}
              value={manualCriteria}
              onChange={(e) => setManualCriteria(e.target.value)}
            />
            <AsyncButton
              variant="outline"
              type="button"
              data-testid="manual-verify-btn"
              disabled={busy || runLocked}
              onAction={runManualVerify}
            >
              {t(language, "changes.runVerify")}
            </AsyncButton>
          </div>
        )}
      </section>

      {/* REQ-028 F-4: when the acceptance overview is pinned above, its embedded
          manual checklist is authoritative; avoid rendering a duplicate list here. */}
      {!hideManualChecks && (
        <ManualChecksChecklistCard d={d} runLocked={runLocked} testId="changes-manual-checks-card" />
      )}

      <ScreenshotEvidenceSection d={d} runLocked={runLocked} />

      <section className="doc-section" data-testid="verify-diff-shortcut-card">
        <div className="doc-section-head mb-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3>{isDone ? t(language, "changes.diffTitleDone") : t(language, "changes.diffTitleLive")}</h3>
            {isDone && (
              <Badge size="sm" variant={evidenceSummary.tone === "success" ? "success" : "warning"}>
                <Icon icon={evidenceSummary.tone === "success" ? ShieldCheck : AlertTriangle} size={14} />{" "}
                {evidenceSummary.title}
              </Badge>
            )}
            {diffObs && diffObs.files.length > 0 && (
              <Badge size="sm" variant="secondary" className="tabular-nums">{diffObs.files.length}</Badge>
            )}
          </div>
          <div className="flex gap-1.5 flex-wrap">
            <Button
              size="xs"
              variant="ghost"
              type="button"
              data-testid="verify-dock-diff-btn"
              onClick={() => {
                setWorkspaceTab("diff");
                setDrawerOpen(true);
                setDrawerTab("diff");
              }}
            >
              {t(language, "accept.viewDiffBtn")}
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}
