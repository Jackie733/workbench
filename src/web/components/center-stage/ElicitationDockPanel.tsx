import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  Square,
  X,
} from "lucide-react";
import type {
  ElicitationField,
  ElicitationResponsePayload,
  PendingElicitationItem,
} from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { resolveRunElicitationAction } from "../../queries.ts";
import { Icon } from "../Icon.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

interface FieldDraft {
  value: string | number | boolean | string[] | undefined;
  customText: string;
}

function buildInitialDrafts(item: PendingElicitationItem): Record<string, FieldDraft> {
  const drafts: Record<string, FieldDraft> = {};
  for (const field of item.fields) {
    let defaultVal = field.defaultValue;
    if (defaultVal === undefined && field.kind === "multi_select") {
      defaultVal = [];
    }
    drafts[field.key] = {
      value: defaultVal,
      customText: "",
    };
  }
  return drafts;
}

function isFieldSatisfied(field: ElicitationField, draft: FieldDraft | undefined): boolean {
  if (!field.required) return true;
  if (!draft) return false;
  const custom = draft.customText.trim();
  switch (field.kind) {
    case "single_select":
      return (typeof draft.value === "string" && draft.value.length > 0) || Boolean(field.customFieldKey && custom);
    case "multi_select":
      return (Array.isArray(draft.value) && draft.value.length > 0) || Boolean(field.customFieldKey && custom);
    case "text":
      return typeof draft.value === "string" && draft.value.trim().length > 0;
    case "number":
      return typeof draft.value === "number" && Number.isFinite(draft.value);
    case "boolean":
      return typeof draft.value === "boolean";
  }
}

export function ElicitationDockPanel({
  items,
  language,
  onStopRun,
}: {
  items: readonly PendingElicitationItem[];
  language: UiLanguage;
  onStopRun?: () => Promise<unknown>;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [draftsById, setDraftsById] = useState<Record<string, Record<string, FieldDraft>>>({});
  const [submitting, setSubmitting] = useState<"accept" | "decline" | null>(null);

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(items.length - 1);
    }
  }, [activeIndex, items.length]);

  const item = items[Math.min(activeIndex, Math.max(0, items.length - 1))];

  useEffect(() => {
    if (!item) return;
    setDraftsById((prev) => {
      if (prev[item.elicitationId]) return prev;
      return { ...prev, [item.elicitationId]: buildInitialDrafts(item) };
    });
  }, [item]);

  const currentDrafts = useMemo(() => {
    if (!item) return {};
    return draftsById[item.elicitationId] ?? buildInitialDrafts(item);
  }, [draftsById, item]);

  if (!item) return null;

  const canSubmit = item.fields.every((field) => isFieldSatisfied(field, currentDrafts[field.key]));

  const updateField = (key: string, updater: (prev: FieldDraft) => FieldDraft) => {
    setDraftsById((prev) => {
      const base = prev[item.elicitationId] ?? buildInitialDrafts(item);
      const cur = base[key] ?? { value: undefined, customText: "" };
      return {
        ...prev,
        [item.elicitationId]: {
          ...base,
          [key]: updater(cur),
        },
      };
    });
  };

  const buildContent = (): Record<string, string | number | boolean | string[]> => {
    const content: Record<string, string | number | boolean | string[]> = {};
    for (const field of item.fields) {
      const draft = currentDrafts[field.key];
      if (!draft) continue;
      const custom = draft.customText.trim();
      if (field.kind === "single_select") {
        if (field.customFieldKey && custom) {
          content[field.customFieldKey] = custom;
          if (typeof draft.value === "string" && draft.value) {
            content[field.key] = draft.value;
          }
        } else if (typeof draft.value === "string" && draft.value) {
          content[field.key] = draft.value;
        }
      } else if (field.kind === "multi_select") {
        const selected = Array.isArray(draft.value) ? draft.value : [];
        if (selected.length > 0) content[field.key] = selected;
        if (field.customFieldKey && custom) content[field.customFieldKey] = custom;
      } else if (field.kind === "text") {
        if (typeof draft.value === "string" && draft.value.trim()) {
          content[field.key] = draft.value.trim();
        }
      } else if (field.kind === "number") {
        if (typeof draft.value === "number" && Number.isFinite(draft.value)) {
          content[field.key] = field.integer ? Math.round(draft.value) : draft.value;
        }
      } else if (field.kind === "boolean") {
        if (typeof draft.value === "boolean") {
          content[field.key] = draft.value;
        }
      }
    }
    return content;
  };

  const handleSubmit = async (action: "accept" | "decline") => {
    if (submitting) return;
    if (action === "accept" && !canSubmit) return;
    setSubmitting(action);
    try {
      const payload: ElicitationResponsePayload =
        action === "accept" ? { action: "accept", content: buildContent() } : { action: "decline" };
      await resolveRunElicitationAction(item, payload);
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div
      className="elicitation-dock-panel"
      data-testid="elicitation-dock-panel"
      data-elicitation-id={item.elicitationId}
    >
      <div className="elicitation-dock-head">
        <div className="elicitation-dock-head-left">
          <span className="elicitation-dock-pill">
            <Icon icon={HelpCircle} size={14} className="shrink-0" />
            <span>{t(language, "elicitation.badge")}</span>
            {items.length > 1 && <span className="elicitation-dock-count">{items.length}</span>}
          </span>
          <span className="elicitation-dock-title" title={item.message}>
            {item.message}
          </span>
        </div>

        <div className="elicitation-dock-head-right">
          {items.length > 1 && (
            <div className="approval-dock-pager">
              <Button
                size="icon-xs"
                type="button"
                variant="ghost"
                disabled={activeIndex <= 0}
                aria-label={t(language, "elicitation.prev")}
                onClick={() => setActiveIndex((idx) => Math.max(0, idx - 1))}
              >
                <Icon icon={ChevronLeft} size={14} />
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums">
                {activeIndex + 1}/{items.length}
              </span>
              <Button
                size="icon-xs"
                type="button"
                variant="ghost"
                disabled={activeIndex >= items.length - 1}
                aria-label={t(language, "elicitation.next")}
                onClick={() => setActiveIndex((idx) => Math.min(items.length - 1, idx + 1))}
              >
                <Icon icon={ChevronRight} size={14} />
              </Button>
            </div>
          )}

          {onStopRun && (
            <AsyncButton
              size="xs"
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive-foreground"
              data-testid="elicitation-stop-run-btn"
              onAction={onStopRun}
            >
              <Icon icon={Square} size={14} />
              <span>{t(language, "drawer.stop")}</span>
            </AsyncButton>
          )}
        </div>
      </div>

      <ScrollArea
        className="h-auto"
        scrollFade
        overscrollContain
        viewportProps={{ className: "max-h-[260px]" }}
      >
        <div className="elicitation-dock-body">
          {item.fields.map((field) => {
            const draft = currentDrafts[field.key] ?? { value: undefined, customText: "" };
            const showFieldTitle =
              item.fields.length > 1 || field.title.trim().toLowerCase() !== item.message.trim().toLowerCase();
            return (
              <div key={field.key} className="elicitation-field" data-testid={`elicitation-field-${field.key}`}>
                {showFieldTitle && (
                  <div className="elicitation-field-label">
                    <span>{field.title}</span>
                    {field.required && <span className="text-destructive-foreground">*</span>}
                  </div>
                )}
                {field.description && (
                  <p className="elicitation-field-desc">{field.description}</p>
                )}

                {(field.kind === "single_select" || field.kind === "multi_select") && field.options && (
                  <div className="elicitation-options">
                    {field.options.map((opt) => {
                      const isMulti = field.kind === "multi_select";
                      const selectedList = Array.isArray(draft.value) ? draft.value : [];
                      const isSelected = isMulti
                        ? selectedList.includes(opt.value)
                        : !draft.customText.trim() && draft.value === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={submitting !== null}
                          data-testid={`elicitation-opt-${field.key}-${opt.value}`}
                          className={`elicitation-option-btn ${isSelected ? "is-selected" : ""}`}
                          onClick={() => {
                            if (isMulti) {
                              updateField(field.key, (prev) => {
                                const arr = Array.isArray(prev.value) ? prev.value : [];
                                const next = arr.includes(opt.value)
                                  ? arr.filter((v) => v !== opt.value)
                                  : [...arr, opt.value];
                                return { ...prev, value: next };
                              });
                            } else {
                              updateField(field.key, () => ({ value: opt.value, customText: "" }));
                            }
                          }}
                        >
                          <span className={`elicitation-option-mark ${isMulti ? "is-multi" : ""}`}>
                            {isSelected && <Icon icon={Check} size={14} className="size-3" />}
                          </span>
                          <span className="min-w-0 flex-1 text-left">
                            <span className="elicitation-option-label">{opt.label}</span>
                            {opt.description && (
                              <span className="elicitation-option-desc">{opt.description}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {field.customFieldKey && (
                  <input
                    type="text"
                    className="elicitation-text-input"
                    value={draft.customText}
                    disabled={submitting !== null}
                    data-testid={`elicitation-custom-${field.key}`}
                    placeholder={field.customPlaceholder || t(language, "elicitation.customPlaceholder")}
                    onChange={(e) => {
                      const nextCustom = e.target.value;
                      updateField(field.key, (prev) => ({
                        value: field.kind === "single_select" && nextCustom.trim() ? undefined : prev.value,
                        customText: nextCustom,
                      }));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleSubmit("accept");
                      }
                    }}
                  />
                )}

                {field.kind === "text" && (
                  <input
                    type="text"
                    className="elicitation-text-input"
                    value={typeof draft.value === "string" ? draft.value : ""}
                    disabled={submitting !== null}
                    data-testid={`elicitation-input-${field.key}`}
                    placeholder={t(language, "elicitation.textPlaceholder")}
                    onChange={(e) => updateField(field.key, (prev) => ({ ...prev, value: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleSubmit("accept");
                      }
                    }}
                  />
                )}

                {field.kind === "number" && (
                  <input
                    type="number"
                    className="elicitation-text-input"
                    value={typeof draft.value === "number" ? String(draft.value) : ""}
                    min={field.minimum}
                    max={field.maximum}
                    step={field.integer ? 1 : "any"}
                    disabled={submitting !== null}
                    data-testid={`elicitation-input-${field.key}`}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      const num = raw === "" ? undefined : Number(raw);
                      updateField(field.key, (prev) => ({
                        ...prev,
                        value: num !== undefined && Number.isFinite(num) ? num : undefined,
                      }));
                    }}
                  />
                )}

                {field.kind === "boolean" && (
                  <div className="flex items-center gap-2">
                    <Button
                      size="xs"
                      type="button"
                      variant={draft.value === true ? "default" : "outline"}
                      disabled={submitting !== null}
                      onClick={() => updateField(field.key, (prev) => ({ ...prev, value: true }))}
                    >
                      {t(language, "elicitation.yes")}
                    </Button>
                    <Button
                      size="xs"
                      type="button"
                      variant={draft.value === false ? "default" : "outline"}
                      disabled={submitting !== null}
                      onClick={() => updateField(field.key, (prev) => ({ ...prev, value: false }))}
                    >
                      {t(language, "elicitation.no")}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </ScrollArea>

      <div className="elicitation-dock-footer">
        <Button
          size="xs"
          type="button"
          variant="default"
          data-testid="elicitation-submit-btn"
          disabled={submitting !== null || !canSubmit}
          loading={submitting === "accept"}
          onClick={() => void handleSubmit("accept")}
        >
          <Icon icon={Check} size={14} />
          <span>{t(language, "elicitation.submit")}</span>
        </Button>
        <Button
          size="xs"
          type="button"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          data-testid="elicitation-skip-btn"
          disabled={submitting !== null}
          loading={submitting === "decline"}
          onClick={() => void handleSubmit("decline")}
        >
          <Icon icon={X} size={14} />
          <span>{t(language, "elicitation.skip")}</span>
        </Button>
      </div>
    </div>
  );
}
