import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Lock, RefreshCw } from "lucide-react";
import type {
  RequirementDetail,
  ScreenshotBatch,
  ScreenshotPhase,
  ScreenshotShot,
  ScreenshotSkipReasonCode,
} from "../../../core/types.ts";
import { screenshotUrl } from "../../api.ts";
import { t, type MessageKey } from "../../i18n.ts";
import { captureUiScreenshots, guardRequirementRunLock, uploadScenarioScreenshots } from "../../queries.ts";
import { formatDateTime } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { ModalShell } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";

function pluralScreenshots(language: "zh-CN" | "en", count: number): string {
  return count === 1 ? t(language, "shot.countOne", { count }) : t(language, "shot.countOther", { count });
}

const SCREENSHOT_PHASE_KEYS: Record<ScreenshotPhase, MessageKey> = {
  before: "shot.phase.before",
  after: "shot.phase.after",
  state: "shot.phase.state",
};

const SCREENSHOT_TRIGGER_KEYS: Record<ScreenshotBatch["trigger"], MessageKey> = {
  auto_submit: "shot.trigger.auto",
  manual: "shot.trigger.manual",
  agent_attach: "shot.trigger.agentAttach",
  auto_collect: "shot.trigger.autoCollect",
};

export function screenshotBatchSource(batch: ScreenshotBatch): "scenario" | "matrix" {
  return batch.source === "scenario" ? "scenario" : "matrix";
}

export function latestScenarioScreenshotBatch(
  batches: ScreenshotBatch[] | undefined,
  currentCodeSnapshotHash: string | null | undefined,
): ScreenshotBatch | null {
  const scenarios = (batches ?? []).filter(
    (batch) => screenshotBatchSource(batch) === "scenario" && batch.shots.length > 0,
  );
  const matching = currentCodeSnapshotHash
    ? scenarios.filter((batch) => batch.codeSnapshotHash === currentCodeSnapshotHash)
    : [];
  const pool = matching.length > 0 ? matching : scenarios;
  return pool.length > 0
    ? pool.reduce((latest, batch) => (batch.createdAt > latest.createdAt ? batch : latest))
    : null;
}

export function screenshotPhaseBadge(language: "zh-CN" | "en", phase: ScreenshotShot["phase"]): string | null {
  return phase ? t(language, SCREENSHOT_PHASE_KEYS[phase]) : null;
}

const SCREENSHOT_REASON_KEYS: Record<ScreenshotSkipReasonCode, MessageKey> = {
  browser_missing: "shot.reason.browser_missing",
  chrome_path_missing: "shot.reason.chrome_path_missing",
  puppeteer_path_missing: "shot.reason.puppeteer_path_missing",
  server_unavailable: "shot.reason.server_unavailable",
  browser_launch_failed: "shot.reason.browser_launch_failed",
  no_shots: "shot.reason.no_shots",
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("无法读取截图文件"));
    reader.readAsDataURL(file);
  });
}

export function ScreenshotEvidenceSection({ d, runLocked }: { d: RequirementDetail; runLocked: boolean }) {
  const language = useUiStore((s) => s.language);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const showToastError = useUiStore((s) => s.showToastError);
  const [capturing, setCapturing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [lightbox, setLightbox] = useState<{ batchId: string; index: number } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const isDone = d.state.stage === "done";
  const frozen = d.acceptanceSnapshot?.screenshots;
  const currentHash = d.validity.provenance.codeSnapshotHash;
  const batches = (frozen && frozen.length > 0 ? frozen : d.state.screenshotBatches ?? [])
    .slice()
    .sort((a, b) => {
      const sourceRank = (batch: ScreenshotBatch) => (screenshotBatchSource(batch) === "scenario" ? 0 : 1);
      const matchRank = (batch: ScreenshotBatch) => (currentHash && batch.codeSnapshotHash === currentHash ? 0 : 1);
      return sourceRank(a) - sourceRank(b) || matchRank(a) - matchRank(b) || b.createdAt - a.createdAt;
    });
  const hasScenario = batches.some(
    (batch) => screenshotBatchSource(batch) === "scenario" && batch.shots.length > 0,
  );
  const canCapture = d.state.stage === "coding";
  const activeBatch = lightbox ? batches.find((batch) => batch.id === lightbox.batchId) ?? null : null;
  const activeShot = activeBatch && lightbox ? activeBatch.shots[lightbox.index] ?? null : null;

  useEffect(() => {
    if (!lightbox || !activeBatch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLightbox(null);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setLightbox((prev) =>
          prev ? { ...prev, index: (prev.index - 1 + activeBatch.shots.length) % activeBatch.shots.length } : prev,
        );
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setLightbox((prev) => (prev ? { ...prev, index: (prev.index + 1) % activeBatch.shots.length } : prev));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox, activeBatch]);

  const recapture = async () => {
    if (capturing) return;
    if (guardRequirementRunLock(d.state.id)) return;
    setCapturing(true);
    try {
      const res = await captureUiScreenshots(d.state.id);
      if (res) {
        const capture = res.screenshotCapture;
        if (capture.status === "captured") {
          showToastKey("shot.updated", { count: capture.batch?.shots.length ?? 0 });
        } else if (capture.status === "partial") {
          showToastKey("shot.partial", { count: capture.batch?.shots.length ?? 0 }, true);
        } else {
          // 历史记录保留工作台生成的原文；当前操作只显示按界面语言本地化的提示。
          const reasonKey = capture.reasonCode ? SCREENSHOT_REASON_KEYS[capture.reasonCode] : undefined;
          showToastKey(
            reasonKey ?? "shot.skippedReason",
            reasonKey ? (capture.reasonParams ?? undefined) : undefined,
            true,
          );
        }
      }
    } finally {
      setCapturing(false);
    }
  };

  const uploadScreenshots = async (fileList: FileList | null) => {
    const files = Array.from(fileList ?? []).filter(
      (file) => file.type === "image/png" || file.name.toLowerCase().endsWith(".png"),
    );
    if (files.length === 0) {
      showToastKey("shot.uploadEmpty", undefined, true);
      return;
    }
    if (uploading) return;
    if (guardRequirementRunLock(d.state.id)) return;
    setUploading(true);
    try {
      const shots = await Promise.all(
        files.slice(0, 12).map(async (file) => ({
          label: file.name.replace(/\.png$/i, "") || "screenshot",
          dataBase64: await fileToBase64(file),
        })),
      );
      const res = await uploadScenarioScreenshots(d.state.id, shots);
      if (res) {
        showToastKey("shot.uploaded", { count: res.screenshotCapture.batch?.shots.length ?? shots.length });
      }
    } catch (error) {
      showToastError(error);
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = "";
    }
  };

  return (
    <section className="doc-section" data-testid="screenshot-section">
      <div className="doc-section-head">
        <div className="flex items-center gap-2 flex-wrap">
          <h3>{t(language, "shot.title")}</h3>
          {isDone && (
            <Badge size="sm" variant="success">
              <Icon icon={Lock} size={14} /> {t(language, "shot.frozen")}
            </Badge>
          )}
        </div>
        {canCapture && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <input
              ref={uploadInputRef}
              type="file"
              accept="image/png,.png"
              multiple
              hidden
              data-testid="screenshot-upload-input"
              onChange={(event) => void uploadScreenshots(event.target.files)}
            />
            <Button
              size="xs"
              variant="outline"
              type="button"
              data-testid="screenshot-upload-btn"
              disabled={uploading || runLocked}
              onClick={() => uploadInputRef.current?.click()}
            >
              {uploading ? t(language, "shot.uploading") : t(language, "shot.upload")}
            </Button>
            <AsyncButton
              size="xs"
              variant="ghost"
              type="button"
              data-testid="screenshot-recapture"
              disabled={capturing || runLocked}
              title={t(language, "shot.matrixHint")}
              onAction={recapture}
            >
              {capturing ? t(language, "shot.matrixCapturing") : t(language, "shot.matrixCapture")}
            </AsyncButton>
          </div>
        )}
      </div>

      {batches.length === 0 ? (
        <div className="space-y-1">
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            {isDone ? t(language, "shot.noneDone") : t(language, "shot.scenarioEmpty")}
          </p>
          {!isDone && (
            <p className="muted" style={{ fontSize: 12, margin: 0 }} data-testid="screenshot-upload-hint">
              {t(language, "shot.uploadHint")}
            </p>
          )}
        </div>
      ) : (
        <>
          {!hasScenario && !isDone && (
            <Alert variant="warning" className="mb-2 text-xs" data-testid="screenshot-scenario-missing">
              <Icon icon={AlertTriangle} size={14} />
              <AlertDescription className="text-foreground">
                {t(language, "shot.scenarioEmpty")}
              </AlertDescription>
            </Alert>
          )}
          {batches.map((batch) => {
            const fingerprintMatch = Boolean(currentHash && batch.codeSnapshotHash === currentHash);
            const source = screenshotBatchSource(batch);
            const statusMeta =
              batch.status === "captured"
                ? { label: t(language, "shot.status.captured"), tone: "success" as const }
                : batch.status === "partial"
                  ? { label: t(language, "shot.status.partial"), tone: "warning" as const }
                  : { label: t(language, "shot.status.skipped"), tone: "warning" as const };
            return (
              <div key={batch.id} className="screenshot-batch" data-testid={`screenshot-batch-${batch.id}`}>
                <div className="screenshot-batch-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Badge
                      variant={source === "scenario" ? "success" : "secondary"}
                      data-testid={`screenshot-source-badge-${batch.id}`}
                    >
                      {t(language, source === "scenario" ? "shot.source.scenario" : "shot.source.matrix")}
                    </Badge>
                    <Badge variant={statusMeta.tone}>
                      <Icon
                        icon={batch.status === "captured" ? CheckCircle2 : AlertTriangle}
                        size={14}
                      />{" "}
                      {statusMeta.label}
                    </Badge>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {formatDateTime(batch.createdAt, language)} ·{" "}
                      {t(language, SCREENSHOT_TRIGGER_KEYS[batch.trigger])}{" "}
                      · {pluralScreenshots(language, batch.shots.length)}
                    </span>
                    <Badge variant={fingerprintMatch ? "success" : "warning"} data-testid="screenshot-fingerprint-badge">
                      <Icon icon={fingerprintMatch ? Check : RefreshCw} size={14} />{" "}
                      {fingerprintMatch ? t(language, "shot.match") : t(language, "shot.stale")}
                    </Badge>
                  </div>
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    {batch.codeSnapshotHash.slice(0, 8)}
                  </span>
                </div>

                {source === "matrix" && (
                  <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }} data-testid={`screenshot-matrix-note-${batch.id}`}>
                    {t(language, "shot.matrixNote")}
                  </div>
                )}

                {batch.skipReason && (
                  <Alert variant="warning" className="my-2 text-xs" data-testid="screenshot-skip-reason">
                    <Icon icon={AlertTriangle} size={14} />
                    <AlertDescription className="text-foreground">{batch.skipReason}</AlertDescription>
                  </Alert>
                )}

                {batch.shots.length > 0 && (
                  <div className="screenshot-grid">
                    {batch.shots.map((shot, index) => {
                      const phaseLabel = screenshotPhaseBadge(language, shot.phase);
                      return (
                        <button
                          key={shot.id}
                          type="button"
                          className="screenshot-thumb"
                          data-testid={`shot-${shot.id}`}
                          onClick={() => setLightbox({ batchId: batch.id, index })}
                        >
                          <img src={screenshotUrl(d.state.id, shot.id)} alt={shot.label} loading="lazy" />
                          <div className="screenshot-thumb-meta">
                            <span style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                              {phaseLabel && (
                                <Badge
                                  variant={shot.phase === "before" ? "secondary" : "success"}
                                  size="sm"
                                  data-testid={`screenshot-phase-${shot.id}`}
                                >
                                  {phaseLabel}
                                </Badge>
                              )}
                              <span className="screenshot-thumb-label">{shot.label}</span>
                            </span>
                            {shot.description && (
                              <span
                                className="muted"
                                style={{ fontSize: 11 }}
                                data-testid={`screenshot-description-${shot.id}`}
                              >
                                {shot.description}
                              </span>
                            )}
                            <span className="muted" style={{ fontSize: 11 }}>
                              {shot.viewport} ·{" "}
                              {shot.theme === "dark" ? t(language, "shot.theme.dark") : t(language, "shot.theme.light")}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}

      {activeBatch && activeShot && lightbox && (
        <ModalShell wide hasExplicitTitle onClose={() => setLightbox(null)} testId="screenshot-lightbox">
          <DialogHeader>
            <DialogTitle className="text-base">{activeShot.label}</DialogTitle>
            <DialogDescription>
              {t(language, "shot.counter", {
                index: lightbox.index + 1,
                total: activeBatch.shots.length,
                viewport: activeShot.viewport,
                theme: activeShot.theme === "dark" ? t(language, "shot.theme.dark") : t(language, "shot.theme.light"),
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex items-center gap-2.5">
              <Button
                size="xs"
                variant="outline"
                type="button"
                data-testid="screenshot-lightbox-prev"
                onClick={() =>
                  setLightbox((prev) =>
                    prev
                      ? { ...prev, index: (prev.index - 1 + activeBatch.shots.length) % activeBatch.shots.length }
                      : prev,
                  )
                }
              >
                {t(language, "shot.prev")}
              </Button>
              <img
                className="screenshot-lightbox-image"
                data-testid="screenshot-lightbox-image"
                src={screenshotUrl(d.state.id, activeShot.id)}
                alt={activeShot.label}
              />
              <Button
                size="xs"
                variant="outline"
                type="button"
                data-testid="screenshot-lightbox-next"
                onClick={() =>
                  setLightbox((prev) =>
                    prev ? { ...prev, index: (prev.index + 1) % activeBatch.shots.length } : prev,
                  )
                }
              >
                {t(language, "shot.next")}
              </Button>
            </div>
            <div className="mt-3 space-y-1.5 text-xs" data-testid="screenshot-lightbox-meta">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">{t(language, "shot.sourceLabel")}</span>
                <Badge
                  variant={screenshotBatchSource(activeBatch) === "scenario" ? "success" : "secondary"}
                  size="sm"
                  data-testid="screenshot-lightbox-source"
                >
                  {t(
                    language,
                    screenshotBatchSource(activeBatch) === "scenario"
                      ? "shot.source.scenario"
                      : "shot.source.matrix",
                  )}
                </Badge>
                {activeShot.phase && (
                  <>
                    <span className="text-muted-foreground">{t(language, "shot.phaseLabel")}</span>
                    <Badge variant={activeShot.phase === "before" ? "secondary" : "success"} size="sm">
                      {t(language, SCREENSHOT_PHASE_KEYS[activeShot.phase])}
                    </Badge>
                  </>
                )}
              </div>
              <div data-testid="screenshot-lightbox-description">
                <span className="text-muted-foreground">{t(language, "shot.descriptionLabelWithColon")}</span>
                {activeShot.description || t(language, "shot.noDescription")}
              </div>
              {activeShot.criterionIds && activeShot.criterionIds.length > 0 && (
                <div data-testid="screenshot-lightbox-criteria">
                  <span className="text-muted-foreground">{t(language, "shot.criteriaLabelWithColon")}</span>
                  {activeShot.criterionIds.join(", ")}
                </div>
              )}
            </div>
          </DialogPanel>
        </ModalShell>
      )}
    </section>
  );
}
