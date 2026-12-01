import type { Dispatch, SetStateAction } from "react";
import type { diffLines } from "diff";
import type { AgentRunRecord, RequirementDetail, RunContextSnapshot } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { formatBytes, formatTokenCount } from "../../state.ts";
import { CompositionBar } from "../Charts.tsx";
import { MarkdownView } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { handoffModeLabel } from "./presentation.ts";

export type ContextSubView = "diff" | "handoff" | "prompt";

interface AuditContextProps {
  language: UiLanguage;
  ctxLoading: boolean;
  snapshot: RunContextSnapshot | null | undefined;
  d: RequirementDetail;
  contextView: ContextSubView;
  setContextView: Dispatch<SetStateAction<ContextSubView>>;
  parentRun: AgentRunRecord | null;
  handoffDiffChunks: ReturnType<typeof diffLines> | null;
}

export function renderAuditContext({ language, ctxLoading, snapshot, d, contextView, setContextView, parentRun, handoffDiffChunks }: AuditContextProps) {
  return (
        <div className="audit-context-pane" data-testid="inspector-pane-context">
          {ctxLoading && !snapshot ? (
            <div className="muted xs">{t(language, "common.loading")}</div>
          ) : !snapshot ? (
            <div className="audit-section-card">
              <Alert variant="warning" className="mb-2.5">
                <AlertDescription>{t(language, "audit.currentDocumentsNotice")}</AlertDescription>
              </Alert>
              {d.handoffMarkdown || d.designMarkdown || d.specMarkdown ? (
                <ScrollArea className="audit-context-scroll h-auto" data-testid="context-current-documents" overscrollContain>
                  <MarkdownView markdown={d.handoffMarkdown || d.designMarkdown || d.specMarkdown} />
                </ScrollArea>
              ) : <p className="muted">{t(language, "audit.noContextSnapshot")}</p>}
            </div>
          ) : (
            <>
              <div className="audit-kv-grid">
                <div>
                  <span className="muted xs">{t(language, "audit.handoffMode")}</span>
                  <div className="xs"><strong>{handoffModeLabel(language, snapshot.handoffMode)}</strong></div>
                </div>
                <div>
                  <span className="muted xs">{t(language, "audit.dispatchReason")}</span>
                  <div className="xs"><strong>{snapshot.dispatchReason}</strong></div>
                </div>
                <div>
                  <span className="muted xs">{t(language, "audit.promptFootprint")}</span>
                  <div className="xs">
                    <strong>
                      ~{formatTokenCount(snapshot.promptEstTokens)} tok ({formatBytes(snapshot.promptBytes)})
                    </strong>
                  </div>
                </div>
                {snapshot.resumedSessionId && (
                  <div>
                    <span className="muted xs">{t(language, "audit.resumedSession")}</span>
                    <div className="xs"><code>{snapshot.resumedSessionId}</code></div>
                  </div>
                )}
              </div>

              {snapshot.routeCandidates.length > 0 && (
                <div className="audit-route-candidates">
                  <div className="muted xs" style={{ marginBottom: 4 }}>{t(language, "audit.routeCandidates")}</div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {snapshot.routeCandidates.map((cand, idx) => {
                      const isPicked =
                        cand.harness === snapshot.selectedTarget.harness &&
                        cand.model === snapshot.selectedTarget.model;
                      return (
                        <Badge
                          key={`${cand.harness}-${cand.model}-${idx}`}
                          size="sm"
                          variant={isPicked ? "success" : "secondary"}
                        >
                          {cand.harness}/{cand.model}
                          {cand.reasoningEffort ? ` (${cand.reasoningEffort})` : ""}
                          {!isPicked && cand.skippedReason ? ` · ${cand.skippedReason}` : ""}
                        </Badge>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ marginTop: 10 }}>
                <div className="muted xs" style={{ marginBottom: 6 }}>{t(language, "audit.handoffComposition")}</div>
                <CompositionBar
                  sections={snapshot.sections}
                  totalBytes={snapshot.handoffTotalBytes}
                  budgetBytes={snapshot.handoffBudgetBytes}
                />
                <div className="audit-section-table">
                  {snapshot.sections.map((s) => (
                    <div key={s.key} className="audit-section-row xs">
                      <span>{s.label}</span>
                      <span className="muted">
                        ~{formatTokenCount(s.estTokens)} tok · {formatBytes(s.finalBytes)}
                        {s.truncated && (
                          <Badge size="sm" variant="warning" className="ms-1.5">
                            {t(language, "audit.trimmedFrom", { raw: formatBytes(s.rawBytes) })}
                          </Badge>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="audit-context-view-bar">
                <SegmentedControl
                  size="sm"
                  render={
                    <RadioGroupPrimitive
                      className="flex items-center"
                      value={contextView}
                      onValueChange={(next) => next && setContextView(next as ContextSubView)}
                    />
                  }
                >
                  <SegmentedControlItem render={<RadioPrimitive.Root value="handoff" />}>
                    {t(language, "audit.viewHandoffMd")}
                  </SegmentedControlItem>
                  <SegmentedControlItem render={<RadioPrimitive.Root value="prompt" />}>
                    {t(language, "audit.viewFullPrompt")}
                  </SegmentedControlItem>
                  {parentRun && (
                    <SegmentedControlItem render={<RadioPrimitive.Root value="diff" data-testid="handoff-diff-btn" />}>
                      {t(language, "audit.viewHandoffDiff")}
                    </SegmentedControlItem>
                  )}
                </SegmentedControl>
              </div>

              {contextView === "handoff" && (
                <ScrollArea className="audit-context-scroll h-auto" data-testid="context-handoff-md" overscrollContain>
                  <MarkdownView markdown={snapshot.handoffMarkdown} />
                </ScrollArea>
              )}
              {contextView === "prompt" && (
                <ScrollArea className="audit-context-code-scroll h-auto" overscrollContain>
                  <pre className="audit-context-pre" data-testid="context-full-prompt">
                    {snapshot.promptText}
                  </pre>
                </ScrollArea>
              )}
              {contextView === "diff" && (
                <div className="audit-context-diff" data-testid="context-handoff-diff">
                  {!handoffDiffChunks ? (
                    <div className="muted xs">{t(language, "audit.noParentContextDiff")}</div>
                  ) : (
                    <ScrollArea className="audit-context-code-scroll h-auto" overscrollContain>
                      <pre className="audit-diff-pre">
                        {handoffDiffChunks.map((part, idx) => (
                          <span
                            key={idx}
                            className={part.added ? "diff-add" : part.removed ? "diff-del" : "diff-ctx"}
                          >
                            {part.value}
                          </span>
                        ))}
                      </pre>
                    </ScrollArea>
                  )}
                </div>
              )}
            </>
          )}
        </div>
  );
}
