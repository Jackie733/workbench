import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import type { DecisionItem, RequirementDetail } from "../../../core/types.ts";
import { canDirectApproveWithDecisions } from "../../state.ts";
import { api } from "../../api.ts";
import { t, translateRef } from "../../i18n.ts";
import {
  approveAndImplement,
  guardRequirementRunLock,
  reviseDecisionsAndDispatch,
} from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { type ConfirmApproval } from "./shared.tsx";

export function InlineDecisionCard({
  d,
  runLocked,
  confirmApproval,
  compact = false,
}: {
  d: RequirementDetail;
  runLocked: boolean;
  confirmApproval: ConfirmApproval;
  compact?: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const { state: s } = d;
  const pending = s.pendingDecisions ?? [];

  const dirtyCustomRef = useRef<Set<string>>(new Set());
  const lastReqIdRef = useRef<string>(s.id);
  const [activeIdx, setActiveIdx] = useState(0);

  const [drafts, setDrafts] = useState<
    Record<string, { selectedOptionId: string | null; customAnswer: string }>
  >(() => {
    const init: Record<string, { selectedOptionId: string | null; customAnswer: string }> = {};
    for (const item of pending) {
      init[item.id] = {
        selectedOptionId: item.selectedOptionId ?? null,
        customAnswer: item.customAnswer ?? "",
      };
    }
    return init;
  });

  useEffect(() => {
    const isNewReq = lastReqIdRef.current !== s.id;
    if (isNewReq) {
      lastReqIdRef.current = s.id;
      dirtyCustomRef.current.clear();
      setActiveIdx(0);
    }
    setDrafts((prev) => {
      const next: Record<string, { selectedOptionId: string | null; customAnswer: string }> = {};
      for (const item of s.pendingDecisions ?? []) {
        if (!isNewReq && dirtyCustomRef.current.has(item.id) && prev[item.id]) {
          next[item.id] = prev[item.id]!;
        } else {
          next[item.id] = {
            selectedOptionId: item.selectedOptionId ?? null,
            customAnswer: item.customAnswer ?? "",
          };
        }
      }
      return next;
    });
  }, [s.id, s.revision]);

  if (s.stage !== "planning" || pending.length === 0) return null;

  const toSelections = (map: typeof drafts) =>
    pending.map((item) => {
      const cur = map[item.id];
      const custom = cur?.customAnswer?.trim() || "";
      return {
        id: item.id,
        selectedOptionId: custom ? null : (cur?.selectedOptionId ?? null),
        customAnswer: custom || null,
      };
    });

  const mergedPending: DecisionItem[] = pending.map((item) => {
    const cur = drafts[item.id];
    const custom = cur?.customAnswer?.trim() || "";
    return {
      ...item,
      selectedOptionId: custom ? null : (cur?.selectedOptionId ?? null),
      customAnswer: custom || null,
    };
  });
  const directCheck = canDirectApproveWithDecisions({ ...s, pendingDecisions: mergedPending });

  const persistDrafts = async (nextMap: typeof drafts) => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id)) return;
    try {
      await api.saveDecisions(s.id, {
        selections: toSelections(nextMap),
      }, requestProjectId);

    } catch {
      // Passive autosave; explicit submit/approve still sends the full draft selections.
    }
  };

  const selectPresetOption = (decisionId: string, optionId: string) => {
    dirtyCustomRef.current.delete(decisionId);
    const nextMap = {
      ...drafts,
      [decisionId]: { selectedOptionId: optionId, customAnswer: "" },
    };
    setDrafts(nextMap);
    void persistDrafts(nextMap);
  };

  const updateCustomAnswer = (decisionId: string, val: string) => {
    dirtyCustomRef.current.add(decisionId);
    setDrafts((prev) => ({
      ...prev,
      [decisionId]: {
        selectedOptionId: val.trim() ? null : (prev[decisionId]?.selectedOptionId ?? null),
        customAnswer: val,
      },
    }));
  };

  const handleDirectApprove = async (resetSandbox: boolean) => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(s.id) || !directCheck.allowed) return;
    const ok = await approveAndImplement(s.id, {
      expectedRevision: s.revision,
      decisionSelections: toSelections(drafts),
      ...(resetSandbox ? { resetSandbox: true } : {}),
    }, { projectId: requestProjectId });
    if (ok && useUiStore.getState().activeProjectId === requestProjectId && useUiStore.getState().selectedId === s.id) {
      dirtyCustomRef.current.clear();
    }
  };

  const handleSubmitAndRevise = async () => {
    const ok = await reviseDecisionsAndDispatch(s.id, {
      selections: toSelections(drafts),
      expectedRevision: s.revision,
      dispatchAgent: true,
    });
    if (ok) {
      dirtyCustomRef.current.clear();
    }
  };

  const unresolvedRefineCount = (s.discussions ?? []).filter((disc) => disc.mode === "refine" && !disc.resolved).length;

  const safeActiveIdx = Math.min(activeIdx, Math.max(0, pending.length - 1));
  const visiblePending = compact && pending.length > 1 ? [pending[safeActiveIdx]!] : pending;

  return (
    <section className={`decision-panel ${compact ? "is-compact" : ""}`} data-testid="decision-card">
      {!compact && (
        <div className="doc-section-head mb-2">
          <div>
            <h3>{t(language, "decisions.cardTitle", { count: pending.length })}</h3>
            <div className="muted xs mt-0.5">{t(language, "decisions.cardSubtitle")}</div>
          </div>
        </div>
      )}

      {compact && pending.length > 1 && (
        <div className="tray-q-tabs" role="tablist">
          {pending.map((item, idx) => {
            const cur = drafts[item.id];
            const answered = Boolean(cur?.selectedOptionId || cur?.customAnswer?.trim());
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={idx === safeActiveIdx}
                className={`tray-q-tab ${idx === safeActiveIdx ? "active" : ""}`}
                onClick={() => setActiveIdx(idx)}
              >
                <span>{item.id}</span>
                {answered && <Icon icon={Check} size={14} className="text-success-foreground" />}
              </button>
            );
          })}
        </div>
      )}

      <div className={compact ? "decision-compact-scroll" : undefined}>
        {visiblePending.map((item) => {
          const cur = drafts[item.id] ?? { selectedOptionId: null, customAnswer: "" };
          const hasCustom = cur.customAnswer.trim().length > 0;
          return (
            <div
              key={item.id}
              data-testid={`decision-item-${item.id}`}
              className="decision-item-row"
            >
              <div className="flex items-start gap-2">
                <Badge variant="warning" size="sm">
                  {item.id}
                </Badge>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-medium">{item.question}</div>
                  {item.context && <div className="muted xs mt-0.5">{item.context}</div>}
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                {item.options.map((opt) => {
                  const selected = !hasCustom && cur.selectedOptionId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={busy || runLocked}
                      data-testid={`decision-option-${item.id}-${opt.id}`}
                      aria-pressed={selected}
                      className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                        selected
                          ? "border-primary bg-primary/6 font-medium"
                          : "border-transparent bg-background/80 hover:border-border hover:bg-background"
                      }`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => selectPresetOption(item.id, opt.id)}
                    >
                      <span
                        className={`mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border ${
                          selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/50"
                        }`}
                      >
                        {selected && <Icon icon={Check} size={14} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 flex-wrap">
                          <span>{opt.label}</span>
                          {opt.recommended && (
                            <Badge variant="info" size="sm">
                              {t(language, "decisions.recommended")}
                            </Badge>
                          )}
                        </span>
                        {opt.description && <span className="block muted mt-0.5 font-normal">{opt.description}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "decisions.customLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid={`decision-custom-${item.id}`}
                  disabled={busy || runLocked}
                  value={cur.customAnswer}
                  placeholder={t(language, "decisions.customPlaceholder")}
                  onChange={(e) => updateCustomAnswer(item.id, e.target.value)}
                  onBlur={() => {
                    if (cur.customAnswer.trim() !== (item.customAnswer ?? "")) {
                      void persistDrafts(drafts);
                    }
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className={compact ? "decision-compact-footer" : "mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-3"}>
        <div className="muted xs" data-testid="decision-direct-hint">
          {!directCheck.allowed
            ? translateRef(language, directCheck.reasonKey, directCheck.reason ?? "")
            : unresolvedRefineCount > 0
              ? t(language, "decisions.unresolvedAnnotationsHint", { count: unresolvedRefineCount })
              : ""}
        </div>
        <div className="flex flex-wrap gap-2">
          <AsyncButton
            size="sm"
            variant="outline"
            type="button"
            data-testid="decision-revise-btn"
            disabled={busy || runLocked}
            onMouseDown={(e) => e.preventDefault()}
            onAction={handleSubmitAndRevise}
          >
            {t(language, "decisions.submitRevise")}
          </AsyncButton>
          <AsyncButton
            size="sm"
            type="button"
            data-testid="decision-direct-approve-btn"
            disabled={busy || runLocked || !directCheck.allowed}
            title={!directCheck.allowed ? translateRef(language, directCheck.reasonKey, directCheck.reason ?? "") : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onAction={() => confirmApproval(t(language, "decisions.directApprove"), handleDirectApprove)}
          >
            {t(language, "decisions.directApprove")}
          </AsyncButton>
        </div>
      </div>
    </section>
  );
}
