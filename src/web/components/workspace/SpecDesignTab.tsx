import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Lock, Pencil, ShieldCheck, Trash2 } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { formatDateTime, t } from "../../i18n.ts";
import {
  dispatchDesignReview,
  guardRequirementRunLock,
  openRequirement,
  reviseFromDesignReview,
  runBusy,
} from "../../queries.ts";
import {
  getPendingRefineAnnotations,
  STAGE_META,
  VERDICT_META,
} from "../../state.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon, STAGE_ICONS, VERDICT_ICONS } from "../Icon.tsx";
import { MarkdownView } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { ReviewActionButton } from "../ui/ReviewActionButton.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
import { InlineDecisionCard } from "./InlineDecisionCard.tsx";
import { SpecReviewCard } from "./SpecReviewCard.tsx";
import {
  extractDesignSummary,
  mapTone,
  shouldCollapseDesignByDefault,
  type ConfirmApproval,
} from "./shared.tsx";
import { CriteriaCoverageSection } from "./CriteriaCoverageSection.tsx";
import { DesignDocumentSection } from "./DesignDocumentSection.tsx";
import { RequirementAttachmentsSection } from "./RequirementAttachmentsSection.tsx";

export function SpecDesignTab({
  activeProjectId,
  d,
  runLocked,
  confirmApproval,
  hideDecisionCard = false,
}: {
  activeProjectId: string | null;
  d: RequirementDetail;
  runLocked: boolean;
  confirmApproval: ConfirmApproval;
  hideDecisionCard?: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const designViewVersion = useUiStore((s) => s.designViewVersion);
  const designComparePrev = useUiStore((s) => s.designComparePrev);
  const designCompareText = useUiStore((s) => s.designCompareText);
  const setModal = useUiStore((s) => s.setModal);
  const showToast = useUiStore((s) => s.showToast);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const setMoreMenuOpen = useUiStore((s) => s.setMoreMenuOpen);
  const setDesignComparePrev = useUiStore((s) => s.setDesignComparePrev);
  const setDesignCompareText = useUiStore((s) => s.setDesignCompareText);
  const highlightedAnchor = useUiStore((s) => s.highlightedAnchor);
  const clearAnchorHighlight = useUiStore((s) => s.clearAnchorHighlight);
  const setDiscussDraft = useDraftStore((s) => s.setDiscussDraft);
  const setDiscussAnchor = useDraftStore((s) => s.setDiscussAnchor);
  const setThreadDraft = useDraftStore((s) => s.setThreadDraft);
  const setThreadAnchor = useDraftStore((s) => s.setThreadAnchor);
  const specContainerRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);
  const handledHighlightNonceRef = useRef<number>(0);
  const [selectionBar, setSelectionBar] = useState<{
    text: string;
    anchor: string;
    top: number;
    left: number;
  } | null>(null);

  const editingSpec = useDraftStore((s) => s.editingSpec) && !d.state.archivedAt;
  const specDraftTitle = useDraftStore((s) => s.specDraftTitle);
  const specDraftBody = useDraftStore((s) => s.specDraftBody);
  const specDraftCriteria = useDraftStore((s) => s.specDraftCriteria);
  const editingDesign = useDraftStore((s) => s.editingDesign) && !d.state.archivedAt;
  const designDraftBody = useDraftStore((s) => s.designDraftBody);
  const startEditSpec = useDraftStore((s) => s.startEditSpec);
  const cancelEditSpec = useDraftStore((s) => s.cancelEditSpec);
  const setSpecDraftTitle = useDraftStore((s) => s.setSpecDraftTitle);
  const setSpecDraftBody = useDraftStore((s) => s.setSpecDraftBody);
  const setSpecDraftCriteria = useDraftStore((s) => s.setSpecDraftCriteria);
  const startEditDesign = useDraftStore((s) => s.startEditDesign);
  const cancelEditDesign = useDraftStore((s) => s.cancelEditDesign);
  const setDesignDraftBody = useDraftStore((s) => s.setDesignDraftBody);

  const { state: s } = d;
  const activeVer = designViewVersion ?? s.designVersion;
  const isArchived = Boolean(s.archivedAt);
  const review = s.reviewReport;
  const designSummary = useMemo(() => extractDesignSummary(d.designMarkdown), [d.designMarkdown]);
  const collapseDesignByDefault = shouldCollapseDesignByDefault(designSummary);
  const [designBodyOverride, setDesignBodyOverride] = useState<boolean | null>(null);
  const designBodyExpanded = designBodyOverride ?? !collapseDesignByDefault;
  const [goalExpanded, setGoalExpanded] = useState(true);
  const [specBodyExpanded, setSpecBodyExpanded] = useState(true);
  const [designReviewExpanded, setDesignReviewExpanded] = useState(false);
  const [subReqsExpanded, setSubReqsExpanded] = useState(true);
  const goalLineCount = useMemo(
    () => (s.originalGoal ? s.originalGoal.split("\n").length : 0),
    [s.originalGoal],
  );
  const specLineCount = useMemo(
    () => (d.specMarkdown.trim() ? d.specMarkdown.trim().split(/\r?\n/).length : 0),
    [d.specMarkdown],
  );

  useEffect(() => {
    setDesignBodyOverride(null);
    setGoalExpanded(true);
    setSpecBodyExpanded(true);
    setDesignReviewExpanded(false);
    setSubReqsExpanded(true);
  }, [s.id]);

  useEffect(() => {
    if (editingSpec) {
      setSpecBodyExpanded(true);
    }
  }, [editingSpec]);

  useEffect(() => {
    if (editingDesign || designComparePrev) {
      setDesignBodyOverride(true);
    }
  }, [editingDesign, designComparePrev]);

  const openAnnotate = (anchor: string, initialMessage = "") => {
    setModal({ kind: "annotate_anchor", anchor, message: initialMessage, mode: "refine" });
  };

  const annotationCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of getPendingRefineAnnotations(s.discussions)) {
      if (!item.anchor) continue;
      counts[item.anchor] = (counts[item.anchor] ?? 0) + 1;
    }
    return counts;
  }, [s.discussions]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightedElRef.current?.classList.remove("anchor-jump-highlight");
      clearAnchorHighlight();
    };
  }, [clearAnchorHighlight]);

  useEffect(() => {
    if (!highlightedAnchor) return;
    if (highlightedAnchor.nonce <= handledHighlightNonceRef.current) return;
    if (highlightedAnchor.anchor.startsWith("spec.md") && !specBodyExpanded) {
      setSpecBodyExpanded(true);
      return;
    }
    if (highlightedAnchor.anchor.startsWith("design.md") && !designBodyExpanded) {
      setDesignBodyOverride(true);
      return;
    }
    const container = specContainerRef.current;
    if (!container) return;
    const targets = Array.from(container.querySelectorAll<HTMLElement>("[data-anchor-target]"));
    const targetAnchor = highlightedAnchor.anchor;
    const matched =
      targets.find((el) => el.dataset.anchorTarget === targetAnchor) ??
      targets.find((el) => targetAnchor.startsWith(`${el.dataset.anchorTarget}#`)) ??
      targets.find((el) => (el.dataset.anchorTarget ?? "").includes(targetAnchor));
    handledHighlightNonceRef.current = highlightedAnchor.nonce;
    if (!matched) {
      clearAnchorHighlight();
      return;
    }
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightedElRef.current?.classList.remove("anchor-jump-highlight");
    matched.scrollIntoView({ behavior: "smooth", block: "center" });
    matched.classList.remove("anchor-jump-highlight");
    void matched.offsetWidth;
    matched.classList.add("anchor-jump-highlight");
    highlightedElRef.current = matched;
    highlightTimerRef.current = setTimeout(() => {
      matched.classList.remove("anchor-jump-highlight");
      if (highlightedElRef.current === matched) highlightedElRef.current = null;
      highlightTimerRef.current = null;
      clearAnchorHighlight();
    }, 1800);
  }, [highlightedAnchor, clearAnchorHighlight, designBodyExpanded, specBodyExpanded]);

  useEffect(() => {
    const dismissSelectionBar = () => setSelectionBar(null);
    const onSelectionChange = () => {
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        setSelectionBar(null);
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 4 || text.length > 1200) {
        setSelectionBar(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const common = range.commonAncestorContainer;
      const el = common instanceof Element ? common : common.parentElement;
      const docEl = el?.closest<HTMLElement>("[data-annotatable-doc]");
      if (!docEl || !specContainerRef.current?.contains(docEl)) {
        setSelectionBar(null);
        return;
      }
      const docLabel = docEl.dataset.annotatableDoc ?? "design.md";
      const rows = Array.from(docEl.querySelectorAll<HTMLElement>("[data-anchor-target]"));
      const rect = range.getBoundingClientRect();
      let anchor = docLabel;
      for (const row of rows) {
        const rRect = row.getBoundingClientRect();
        if (rRect.top <= rect.top + 8 && row.dataset.anchorTarget) {
          anchor = row.dataset.anchorTarget;
        }
      }
      setSelectionBar({
        text,
        anchor,
        top: Math.max(56, rect.top - 40),
        left: Math.min(Math.max(16, rect.left + rect.width / 2), window.innerWidth - 180),
      });
    };
    document.addEventListener("mouseup", onSelectionChange);
    document.addEventListener("keyup", onSelectionChange);
    window.addEventListener("scroll", dismissSelectionBar, true);
    window.addEventListener("resize", dismissSelectionBar);
    return () => {
      document.removeEventListener("mouseup", onSelectionChange);
      document.removeEventListener("keyup", onSelectionChange);
      window.removeEventListener("scroll", dismissSelectionBar, true);
      window.removeEventListener("resize", dismissSelectionBar);
    };
  }, []);

  const canEditAttachments = !isArchived && s.acceptance === null && s.stage !== "done";
  const attachments = s.attachments ?? [];

  const addAttachments = async (metas: Array<{ id: string }>) => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (metas.length === 0) return;
    if (guardRequirementRunLock(s.id)) return;
    const res = await runBusy(async () => {
      const out = await api.addRequirementAttachments(s.id, {
        attachmentIds: metas.map((m) => m.id),
        expectedRevision: s.revision,
      }, requestProjectId);

      return out;
    });
    if (res) {
      showToastKey(
        metas.length === 1 ? "spec.addedAttachmentsOne" : "spec.addedAttachmentsOther",
        { count: metas.length },
      );
    }
  };

  const deleteAttachment = async (attId: string) => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    if (typeof window !== "undefined" && !window.confirm(t(useUiStore.getState().language, "spec.confirmDeleteAttachment"))) {
      return;
    }
    const res = await runBusy(async () => {
      const out = await api.deleteRequirementAttachment(s.id, attId, requestProjectId);

      return out;
    });
    if (res) showToastKey("spec.attachmentDeleted");
  };

  const saveSpec = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    const submittedDraft = useDraftStore.getState();
    const criteria = specDraftCriteria
      .filter((c) => c.description.trim().length > 0)
      .map((c) => ({
        id: c.id.trim() || undefined,
        description: c.description.trim(),
        required: c.required,
        ...(c.kind === "manual" ? { kind: "manual" as const } : {}),
        command: c.kind === "manual" ? undefined : c.command.trim() || undefined,
        ...(c.kind === "manual" && c.steps?.trim() ? { steps: c.steps.trim() } : {}),
      }));
    const res = await runBusy(async () => {
      const out = await api.updateSpec(s.id, {
        title: specDraftTitle,
        specMarkdown: specDraftBody,
        criteria,
        expectedRevision: s.revision,
      }, requestProjectId);
      const currentDraft = useDraftStore.getState();
      if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === s.id &&
          currentDraft.specDraftTitle === submittedDraft.specDraftTitle && currentDraft.specDraftBody === submittedDraft.specDraftBody && currentDraft.specDraftCriteria === submittedDraft.specDraftCriteria) cancelEditSpec();

      return out;
    });
    if (res) showToastKey("spec.savedSpec");
  };

  const saveDesign = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    const res = await runBusy(async () => {
      const out = await api.updateDesign(s.id, {
        designMarkdown: designDraftBody,
        expectedRevision: s.revision,
      }, requestProjectId);
      if (useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === s.id && useDraftStore.getState().designDraftBody === designDraftBody) {
        cancelEditDesign();
        setDesignComparePrev(false);
        setDesignCompareText(null);
      }

      return out;
    });
    if (res) showToastKey("spec.savedDesign");
  };

  const toggleDesignDiff = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (designComparePrev) {
      setDesignComparePrev(false);
      return;
    }
    if (!designCompareText) {
      const ver = designViewVersion ?? s.designVersion;
      const curr = ver === s.designVersion ? d.designMarkdown : (await api.getDesignHistory(s.id, ver, requestProjectId)).markdown;
      const prevVer = ver > 1 ? ver - 1 : ver;
      const prev = ver > 1 ? (await api.getDesignHistory(s.id, prevVer, requestProjectId)).markdown : curr;
      if (useUiStore.getState().activeProjectId !== requestProjectId || useUiStore.getState().selectedId !== s.id) return;
      setDesignCompareText({ prev, curr, prevVer, currVer: ver });
      setDesignComparePrev(true);
    } else {
      setDesignComparePrev(true);
    }
  };

  return (
    <div ref={specContainerRef}>
      {selectionBar && !isArchived && (
        <div
          className="selection-quick-bar"
          data-testid="selection-quick-bar"
          style={{ top: selectionBar.top, left: selectionBar.left }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="selection-quick-btn"
            data-testid="selection-ask-btn"
            onClick={() => {
              const quote = `> ${selectionBar.text.replace(/\r?\n+/g, "\n> ")}\n\n`;
              const draftState = useDraftStore.getState();
              const projKey = activeProjectId || "__local__";
              const existingThread = draftState.threadDraftByProject[projKey] ?? "";
              const existingReq = draftState.discussDraftByReq[s.id] ?? "";
              const nextThreadDraft = existingThread.trim() ? `${existingThread.trimEnd()}\n\n${quote}` : quote;
              const nextReqDraft = existingReq.trim() ? `${existingReq.trimEnd()}\n\n${quote}` : quote;
              setThreadAnchor(activeProjectId, { reqId: s.id, anchor: selectionBar.anchor });
              setThreadDraft(activeProjectId, nextThreadDraft);
              setDiscussAnchor(s.id, selectionBar.anchor);
              setDiscussDraft(s.id, nextReqDraft);
              setSelectionBar(null);
              window.getSelection()?.removeAllRanges();
              setTimeout(() => {
                const input = document.getElementById("discuss-input") as HTMLTextAreaElement | null;
                input?.focus();
              }, 60);
            }}
          >
            {t(language, "selection.askAi")}
          </button>
          <span className="selection-quick-sep" aria-hidden="true" />
          <button
            type="button"
            className="selection-quick-btn"
            data-testid="selection-annotate-btn"
            onClick={() => {
              const quote = `「${selectionBar.text.slice(0, 180)}」\n`;
              openAnnotate(selectionBar.anchor, quote);
              setSelectionBar(null);
              window.getSelection()?.removeAllRanges();
            }}
          >
            {t(language, "selection.addAnnotation")}
          </button>
        </div>
      )}
      {review && (
        <SpecReviewCard
          key={JSON.stringify([activeProjectId, s.id, review.id])}
          d={d}
          review={review}
          runLocked={runLocked}
        />
      )}

      {s.originalGoal && (
        <section className="goal-quote" data-testid="original-goal-card">
          <Collapsible open={goalExpanded} onOpenChange={setGoalExpanded} className="doc-collapsible">
            <div className="doc-section-head">
              <CollapsibleTrigger
                className="doc-collapsible-trigger"
                data-testid="toggle-original-goal-btn"
                aria-label={t(
                  language,
                  goalExpanded ? "spec.collapseOriginalGoal" : "spec.expandOriginalGoal",
                  { lines: goalLineCount },
                )}
              >
                <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
                <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t(language, "spec.originalGoalTitle")}
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <Icon icon={Lock} size={14} /> {t(language, "spec.frozen")}
                </span>
                {!goalExpanded && (
                  <span className="doc-collapsible-meta" data-testid="original-goal-collapsed">
                    {t(language, "spec.linesCount", { lines: goalLineCount })}
                  </span>
                )}
              </CollapsibleTrigger>
            </div>
            <CollapsiblePanel>
              <div
                className="pt-1.5 text-[13.5px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words"
                data-testid="original-goal-text"
              >
                {s.originalGoal}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </section>
      )}

      {!isArchived && !hideDecisionCard && <InlineDecisionCard d={d} runLocked={runLocked} confirmApproval={confirmApproval} />}

      {s.humanDecisions && s.humanDecisions.length > 0 && (
        <section className="adopted-decisions-bar" data-testid="adopted-decisions-card">
          <div className="text-xs font-semibold text-muted-foreground mb-1.5">
            {t(language, "decisions.adoptedTitle", { count: s.humanDecisions.length })}
          </div>
          <div className="flex flex-col gap-1.5 text-[12.5px]">
            {s.humanDecisions.map((dec) => (
              <div key={dec.id} className="flex flex-wrap items-baseline gap-1.5">
                <Badge variant="info" size="sm">{dec.id}</Badge>
                <span className="text-muted-foreground">{dec.question}</span>
                <span className="text-muted-foreground">→</span>
                <strong className="text-foreground">{dec.answer}</strong>
              </div>
            ))}
          </div>
        </section>
      )}

      {s.stage === "planning" && Boolean(s.designHash) && (
        <section
          className={`review-panel ${
            s.designReviewReport?.verdict === "block"
              ? "danger"
              : s.designReviewReport?.verdict === "concern"
                ? "warning"
                : s.designReviewReport?.verdict === "pass"
                  ? "success"
                  : ""
          }`}
          data-testid="design-review-card"
        >
          <div className="doc-section-head" style={{ marginBottom: s.designReviewReport ? 8 : 4 }}>
            <div className="flex items-center gap-2 flex-wrap">
              <h3>{t(language, "designReview.cardTitle")}</h3>
              {s.designReviewReport && (
                <>
                  <Badge
                    size="sm"
                    variant={
                      s.designReviewReport.verdict === "pass"
                        ? "success"
                        : s.designReviewReport.verdict === "block"
                          ? "error"
                          : "warning"
                    }
                    data-testid="design-review-verdict"
                  >
                    <Icon icon={VERDICT_ICONS[s.designReviewReport.verdict]} size={14} />{" "}
                    {VERDICT_META[s.designReviewReport.verdict].labels[language]}
                  </Badge>
                  {d.validity.designReviewValidity?.effectiveState === "stale" && (
                    <Badge size="sm" variant="warning" data-testid="design-review-stale-badge">
                      {t(language, "designReview.staleBadge")}
                    </Badge>
                  )}
                  <span className="muted xs font-mono">
                    {s.designReviewReport.reviewerHarness}/{s.designReviewReport.reviewerModel}
                  </span>
                </>
              )}
            </div>
            <div className="flex gap-1.5 flex-wrap">
              {s.designReviewReport && s.designReviewReport.verdict !== "pass" && (
                <AsyncButton
                  size="xs"
                  variant="default"
                  type="button"
                  data-testid="revise-from-design-review-btn"
                  disabled={busy || runLocked}
                  onAction={() => reviseFromDesignReview(d)}
                >
                  {t(language, "designReview.reviseBtn")}
                </AsyncButton>
              )}
              <ReviewActionButton
                label={t(language, "designReview.triggerBtn")}
                testId="dispatch-design-review-btn"
                size="xs"
                variant="outline"
                disabled={busy || runLocked}
                onAction={() => dispatchDesignReview(s.id)}
              />
            </div>
          </div>
          {!s.designReviewReport && (
            <div className="muted xs">{t(language, "designReview.autoReviseNote")}</div>
          )}
          {s.designReviewReport && (
            <>
              <div className="text-[14px] font-medium mb-2">{s.designReviewReport.summary}</div>
              {s.designReviewReport.verdict === "block" && (
                <div className="muted xs mb-2">{t(language, "designReview.nonBlockingNote")}</div>
              )}
              {s.designReviewReport.findings && s.designReviewReport.findings.length > 0 && (
                <div className="review-findings-list mb-2">
                  {s.designReviewReport.findings.map((f) => (
                    <div key={f.id} className="py-2 border-b border-border last:border-b-0 text-xs">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Badge variant={f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "secondary"} size="sm">
                          {f.severity}
                        </Badge>
                        <code className="text-muted-foreground">{f.id}</code>
                        <strong>{f.title}</strong>
                      </div>
                      {f.detail && <div className="muted mt-0.5">{f.detail}</div>}
                      {f.suggestion && <div className="muted mt-0.5">{t(language, "review.suggestionLabel")}{f.suggestion}</div>}
                    </div>
                  ))}
                </div>
              )}
              <Collapsible open={designReviewExpanded} onOpenChange={setDesignReviewExpanded}>
                <CollapsibleTrigger className="doc-detail-trigger">
                  <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
                  <span>{t(language, "designReview.expand")}</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <MarkdownView markdown={s.designReviewReport.markdown} className="md-body mt-2" />
                </CollapsiblePanel>
              </Collapsible>
            </>
          )}
        </section>
      )}

      {designSummary.summaryMarkdown && (
        <section className="design-summary-card" data-testid="design-human-summary">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t(language, "spec.designSummaryTitle")}
            </span>
          </div>
          <MarkdownView markdown={designSummary.summaryMarkdown} className="md-body" />
        </section>
      )}

      <section className="doc-section" data-testid="spec-doc-section">
        <Collapsible
          open={specBodyExpanded || editingSpec}
          onOpenChange={(next) => {
            if (!editingSpec) setSpecBodyExpanded(next);
          }}
          className="doc-collapsible"
        >
          <div className="doc-section-head">
            <CollapsibleTrigger
              className="doc-collapsible-trigger"
              data-testid="toggle-spec-body-btn"
              disabled={editingSpec}
              aria-label={t(
                language,
                specBodyExpanded || editingSpec ? "spec.collapseSpecBody" : "spec.expandSpecBody",
                { lines: specLineCount },
              )}
            >
              <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
              <h3>{t(language, "spec.title")}</h3>
              {!(specBodyExpanded || editingSpec) && specLineCount > 0 && (
                <span className="doc-collapsible-meta" data-testid="spec-body-collapsed">
                  {t(language, "spec.linesCount", { lines: specLineCount })}
                </span>
              )}
            </CollapsibleTrigger>
            <div className="doc-section-actions">
              {editingSpec ? (
                <div className="flex gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    type="button"
                    data-action="start-edit-spec"
                    onClick={() => cancelEditSpec()}
                  >
                    {t(language, "common.cancel")}
                  </Button>
                  <AsyncButton
                    size="xs"
                    type="button"
                    data-testid="save-spec-btn"
                    disabled={busy || runLocked}
                    onAction={saveSpec}
                  >
                    {t(language, "spec.save")}
                  </AsyncButton>
                </div>
              ) : (
                s.stage !== "done" &&
                s.stage !== "cancelled" && (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="inline-flex" tabIndex={runLocked ? 0 : undefined} />}
                    >
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        className="text-muted-foreground hover:text-foreground"
                        data-action="start-edit-spec"
                        aria-label={t(language, "spec.edit")}
                        disabled={runLocked}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          startEditSpec(
                            s.title,
                            d.specMarkdown,
                            s.criteria.map((c) => ({
                              id: c.id,
                              description: c.description,
                              required: c.required,
                              kind: c.kind,
                              command: c.command ?? "",
                              steps: c.steps ?? "",
                            })),
                          );
                        }}
                      >
                        <Icon icon={Pencil} size={14} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipPopup>{t(language, "spec.edit")}</TooltipPopup>
                  </Tooltip>
                )
              )}
            </div>
          </div>

          <CollapsiblePanel>
            <div className="doc-collapsible-body">
              {editingSpec ? (
                <div data-testid="spec-editor" className="flex flex-col gap-2">
                  <Input
                    id="spec-title-input"
                    value={specDraftTitle}
                    placeholder={t(language, "spec.titlePlaceholder")}
                    onChange={(e) => setSpecDraftTitle(e.target.value)}
                  />
                  <Textarea
                    id="spec-body-input"
                    value={specDraftBody}
                    onChange={(e) => setSpecDraftBody(e.target.value)}
                  />
                  <div style={{ marginTop: 6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                      <strong style={{ fontSize: 13 }}>{t(language, "spec.criteriaTitle")}</strong>
                      <Button
                        size="xs"
                        variant="outline"
                        type="button"
                        data-action="add-criterion"
                        onClick={() =>
                          setSpecDraftCriteria((prev) => [
                            ...prev,
                            { id: `AC-${prev.length + 1}`, description: "", required: true, command: "" },
                          ])
                        }
                      >
                        {t(language, "spec.addCriterion")}
                      </Button>
                    </div>
                    {specDraftCriteria.map((c, idx) => (
                      <div key={idx} className="crit-edit-row" data-criterion-idx={idx}>
                        <Input
                          size="sm"
                          data-crit-field="id"
                          value={c.id}
                          placeholder={`AC-${idx + 1}`}
                          onChange={(e) =>
                            setSpecDraftCriteria((prev) => {
                              const next = [...prev];
                              next[idx] = { ...next[idx]!, id: e.target.value };
                              return next;
                            })
                          }
                        />
                        <Input
                          size="sm"
                          data-crit-field="description"
                          value={c.description}
                          placeholder={t(language, "spec.descriptionPlaceholder")}
                          onChange={(e) =>
                            setSpecDraftCriteria((prev) => {
                              const next = [...prev];
                              next[idx] = { ...next[idx]!, description: e.target.value };
                              return next;
                            })
                          }
                        />
                        <Input
                          size="sm"
                          data-crit-field="command"
                          value={c.kind === "manual" ? (c.steps ?? "") : c.command}
                          placeholder={
                            c.kind === "manual"
                              ? t(language, "spec.stepsPlaceholder")
                              : t(language, "spec.commandPlaceholder")
                          }
                          onChange={(e) =>
                            setSpecDraftCriteria((prev) => {
                              const next = [...prev];
                              next[idx] =
                                c.kind === "manual"
                                  ? { ...next[idx]!, steps: e.target.value }
                                  : { ...next[idx]!, command: e.target.value };
                              return next;
                            })
                          }
                        />
                        <Label className="gap-1.5 text-xs whitespace-nowrap font-normal">
                          <Checkbox
                            checked={c.kind === "manual"}
                            onCheckedChange={(checked) =>
                              setSpecDraftCriteria((prev) => {
                                const next = [...prev];
                                next[idx] = checked
                                  ? { ...next[idx]!, kind: "manual" }
                                  : { ...next[idx]!, kind: "command", steps: undefined };
                                return next;
                              })
                            }
                          />
                          {t(language, "spec.manualKindLabel")}
                        </Label>
                        <Label className="gap-1.5 text-xs whitespace-nowrap font-normal">
                          <Checkbox
                            checked={c.required}
                            onCheckedChange={(checked) =>
                              setSpecDraftCriteria((prev) => {
                                const next = [...prev];
                                next[idx] = { ...next[idx]!, required: Boolean(checked) };
                                return next;
                              })
                            }
                          />
                          {t(language, "common.required")}
                        </Label>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                type="button"
                                className="text-muted-foreground hover:text-destructive-foreground"
                                aria-label={t(language, "common.delete")}
                                onClick={() => setSpecDraftCriteria((prev) => prev.filter((_, i) => i !== idx))}
                              />
                            }
                          >
                            <Icon icon={Trash2} size={14} />
                          </TooltipTrigger>
                          <TooltipPopup>{t(language, "common.delete")}</TooltipPopup>
                        </Tooltip>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <MarkdownView
                  markdown={d.specMarkdown}
                  annotatable={!isArchived}
                  docLabel="spec.md"
                  annotationCounts={annotationCounts}
                  onAnnotate={openAnnotate}
                />
              )}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </section>

      <RequirementAttachmentsSection
        reqId={s.id}
        attachments={attachments}
        canEditAttachments={canEditAttachments}
        language={language}
        busy={busy}
        runLocked={runLocked}
        addAttachments={addAttachments}
        deleteAttachment={deleteAttachment}
      />

      <CriteriaCoverageSection
        d={d}
        language={language}
        busy={busy}
        runLocked={runLocked}
        annotationCounts={annotationCounts}
        openAnnotate={openAnnotate}
        showToastKey={showToastKey}
      />

      <DesignDocumentSection
        d={d}
        language={language}
        busy={busy}
        runLocked={runLocked}
        activeVer={activeVer}
        lineCount={designSummary.lineCount}
        bodyExpanded={designBodyExpanded}
        onToggleBodyExpanded={() => setDesignBodyOverride(!designBodyExpanded)}
        annotationCounts={annotationCounts}
        openAnnotate={openAnnotate}
        toggleDesignDiff={toggleDesignDiff}
        saveDesign={saveDesign}
        editingDesign={editingDesign}
        designDraftBody={designDraftBody}
        startEditDesign={startEditDesign}
        cancelEditDesign={cancelEditDesign}
        setDesignDraftBody={setDesignDraftBody}
        designComparePrev={designComparePrev}
        designCompareText={designCompareText}
        setModal={setModal}
        setMoreMenuOpen={setMoreMenuOpen}
      />

      {d.subRequirements && d.subRequirements.length > 0 && (
        <section className="doc-section" data-testid="sub-requirements-card">
          <Collapsible open={subReqsExpanded} onOpenChange={setSubReqsExpanded} className="doc-collapsible">
            <div className="doc-section-head">
              <CollapsibleTrigger className="doc-collapsible-trigger">
                <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
                <h3>
                  {t(language, "spec.subReqsTitle", {
                    done: d.subRequirements.filter((child) => child.stage === "done" && child.completion?.status === "complete").length,
                    total: d.subRequirements.length,
                  })}
                </h3>
              </CollapsibleTrigger>
            </div>
            <CollapsiblePanel>
              <div className="doc-collapsible-body divide-y divide-border">
                {d.state.acceptance?.aggregate && (
                  <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground" data-testid="parent-closed-badge">
                    <Badge size="sm" variant="success">
                      <Icon icon={ShieldCheck} size={14} />
                      {t(language, "spec.parentClosedBadge", {
                        time: formatDateTime(language, d.state.acceptance.aggregate.completedAt),
                      })}
                    </Badge>
                  </div>
                )}
                {!d.state.acceptance?.aggregate &&
                  d.parentAggregate?.ready &&
                  d.state.stage !== "done" &&
                  d.state.stage !== "cancelled" && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 px-2 py-2"
                      data-testid="parent-complete-card"
                    >
                      <span className="text-[13px]">{t(language, "spec.parentReadyHint")}</span>
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        data-testid="parent-complete-card-btn"
                        disabled={busy || runLocked}
                        onClick={() => setModal({ kind: "parent_complete", note: "", runVerification: false })}
                      >
                        {t(language, "spec.parentCloseBtn")}
                      </Button>
                    </div>
                  )}
                {d.subRequirements.map((child) => {
                  const meta = STAGE_META[child.stage];
                  return (
                    <Button
                      key={child.id}
                      type="button"
                      variant="ghost"
                      data-testid={`sub-req-link-${child.id}`}
                      className="w-full justify-between rounded-md text-left px-2 py-2"
                      onClick={() => void openRequirement(child.id)}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <span className="req-id">{child.id}</span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {child.title}
                        </span>
                      </span>
                      <Badge size="sm" variant={mapTone(meta.tone)}>
                        <Icon icon={STAGE_ICONS[child.stage]} size={14} />
                        {meta.labels[language]}
                      </Badge>
                    </Button>
                  );
                })}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </section>
      )}
    </div>
  );
}
