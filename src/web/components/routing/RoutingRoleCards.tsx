import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import {
  ROUTING_ROLES,
  type HarnessId,
  type ModelTarget,
  type ReasoningEffort,
  type RoleRouteRule,
  type RoutingConfig,
  type RoutingRole,
} from "../../../hub/types.ts";
import type { HubStateResponse } from "../../api.ts";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { effortLabel, getModelEffortCapability, parseRunnerKey } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Button } from "../ui/button.tsx";
import { RoutingModelPicker } from "../ui/RoutingModelPicker.tsx";
import { SimpleSelect } from "../ui/select.tsx";

const MAX_FALLBACKS = 6;
const sectionCard = "min-w-0 space-y-3 rounded-xl border bg-background p-4";

const ROLE_META: Record<RoutingRole, { labelKey: MessageKey; descKey: MessageKey }> = {
  defaultLead: {
    labelKey: "routing.role.defaultLead",
    descKey: "routing.role.defaultLeadDesc",
  },
  sotaLead: {
    labelKey: "routing.role.sotaLead",
    descKey: "routing.role.sotaLeadDesc",
  },
  reviewer: {
    labelKey: "routing.role.reviewer",
    descKey: "routing.role.reviewerDesc",
  },
};

function resolveKeptEffort(
  harnesses: HubStateResponse["harnesses"],
  harnessId: string,
  modelId: string,
  prevEffort?: ReasoningEffort,
): ReasoningEffort | undefined {
  if (!prevEffort) return undefined;
  const cap = getModelEffortCapability(harnesses, harnessId, modelId);
  return cap.mode === "configurable" && cap.efforts.includes(prevEffort) ? prevEffort : undefined;
}

function pickNextFallbackTarget(
  harnesses: HubStateResponse["harnesses"],
  role: RoutingRole,
  rule: RoleRouteRule,
  firstInstalledTarget: () => ModelTarget,
): ModelTarget {
  const existing = [rule.primary, ...rule.fallbacks];
  const usedKeys = new Set(existing.map((item) => `${item.harness}::${item.model}`));
  const usedHarnesses = new Set<HarnessId>(existing.map((item) => item.harness));

  let chosen: ModelTarget | null = null;
  for (const h of harnesses) {
    if (!h.installed || usedHarnesses.has(h.id)) continue;
    const candidate = h.models.find((m) => !m.isLegacy && m.id !== "Auto" && m.id !== "Fast") ?? h.models[0];
    if (candidate) {
      chosen = { harness: h.id, model: candidate.id };
      break;
    }
  }

  if (!chosen) {
    for (const h of harnesses) {
      if (!h.installed) continue;
      const candidate =
        h.models.find((m) => !m.isLegacy && m.id !== "Auto" && m.id !== "Fast" && !usedKeys.has(`${h.id}::${m.id}`)) ??
        h.models.find((m) => !usedKeys.has(`${h.id}::${m.id}`));
      if (candidate) {
        chosen = { harness: h.id, model: candidate.id };
        break;
      }
    }
  }

  const target = chosen ?? firstInstalledTarget();
  if (role === "sotaLead") {
    const cap = getModelEffortCapability(harnesses, target.harness, target.model);
    if (cap.mode === "configurable") {
      const preferred = rule.primary.reasoningEffort;
      if (preferred && cap.efforts.includes(preferred)) {
        return { ...target, reasoningEffort: preferred };
      }
      if (cap.efforts.includes("high")) {
        return { ...target, reasoningEffort: "high" };
      }
    }
  }
  return target;
}

function EffortControl({
  harnesses,
  harness,
  model,
  value,
  onChange,
  testId,
  title,
  language,
}: {
  harnesses: HubStateResponse["harnesses"];
  harness: HarnessId;
  model: string;
  value?: ReasoningEffort;
  onChange: (next?: ReasoningEffort) => void;
  testId: string;
  title: string;
  language: UiLanguage;
}) {
  const effortCap = getModelEffortCapability(harnesses, harness, model);
  const efforts = effortCap.efforts;
  const lockedEffort = effortCap.defaultEffort ?? efforts[0];
  const lockedLabel = t(language, "routing.effortLockedLabel", {
    effort: lockedEffort ? effortLabel(language, lockedEffort) : t(language, "routing.effortBuiltin"),
  });

  if (effortCap.mode === "configurable") {
    return (
      <SimpleSelect
        size="sm"
        className="w-full min-w-0 font-mono sm:w-[140px]"
        data-testid={testId}
        title={title}
        value={value && efforts.includes(value) ? value : ""}
        onValueChange={(next) => onChange((next || undefined) as ReasoningEffort | undefined)}
        options={[
          {
            value: "",
            label: `${t(language, "routing.defaultEffort")}${
              effortCap.defaultEffort ? ` (${effortLabel(language, effortCap.defaultEffort)})` : ""
            }`,
          },
          ...efforts.map((eff) => ({
            value: eff,
            label: effortLabel(language, eff),
          })),
        ]}
      />
    );
  }

  if (effortCap.mode === "locked") {
    return (
      <span
        className="inline-flex h-7 w-full items-center justify-center overflow-hidden rounded-md border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground sm:w-[140px]"
        data-testid={`${testId}-locked`}
        title={`${lockedLabel} · ${t(language, "routing.effortLockedTitle")}`}
      >
        <span className="min-w-0 truncate">{lockedLabel}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex h-7 w-full items-center justify-center overflow-hidden rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground sm:w-[140px]"
      data-testid={`${testId}-unsupported`}
      title={t(language, "routing.effortUnsupportedTitle")}
    >
      <span className="min-w-0 truncate">{t(language, "routing.effortUnsupportedLabel")}</span>
    </span>
  );
}

export function RoutingRoleCards({
  cfg,
  harnesses,
  language,
  updateDraft,
  firstInstalledTarget,
}: {
  cfg: RoutingConfig;
  harnesses: HubStateResponse["harnesses"];
  language: UiLanguage;
  updateDraft: (updater: (base: RoutingConfig) => RoutingConfig) => void;
  firstInstalledTarget: () => ModelTarget;
}) {
  return (
    <div className="grid gap-3" data-testid="routing-roles-list">
      {ROUTING_ROLES.map((role) => {
        const rule = cfg[role];
        const selectedVal = `${rule.primary.harness}::${rule.primary.model}`;
        const atFallbackLimit = rule.fallbacks.length >= MAX_FALLBACKS;

        return (
          <div key={role} className={sectionCard} data-testid={`routing-role-${role}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold">{t(language, ROLE_META[role].labelKey)}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">{t(language, ROLE_META[role].descKey)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {t(language, "routing.fallbackCount", { count: rule.fallbacks.length, max: MAX_FALLBACKS })}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  data-testid={`add-fallback-${role}`}
                  disabled={atFallbackLimit}
                  title={
                    atFallbackLimit ? t(language, "routing.fallbackLimitReached", { max: MAX_FALLBACKS }) : undefined
                  }
                  onClick={() => {
                    updateDraft((base) => {
                      const prevRule = base[role];
                      if (prevRule.fallbacks.length >= MAX_FALLBACKS) return base;
                      const fb = pickNextFallbackTarget(harnesses, role, prevRule, firstInstalledTarget);
                      return {
                        ...base,
                        [role]: {
                          ...prevRule,
                          fallbacks: [...prevRule.fallbacks, fb],
                        },
                      };
                    });
                  }}
                >
                  <Icon icon={Plus} size={14} />
                  {t(language, "routing.addFallback")}
                </Button>
              </div>
            </div>

            <div className="divide-y divide-border/60 rounded-lg border bg-muted/20">
              <div className="grid grid-cols-[44px_minmax(0,1fr)] items-center gap-2 p-2.5 sm:grid-cols-[44px_minmax(0,1fr)_140px_76px]">
                <span className="inline-flex h-6 w-11 items-center justify-center rounded-md bg-primary/12 text-[11px] font-medium text-primary">
                  {t(language, "routing.primaryBadge")}
                </span>
                <RoutingModelPicker
                  testId={`route-select-${role}`}
                  harnesses={harnesses}
                  value={selectedVal}
                  ariaLabel={t(language, ROLE_META[role].labelKey)}
                  onChange={(key) => {
                    const parsed = parseRunnerKey(key);
                    if (!parsed) return;
                    updateDraft((base) => {
                      const prevRule = base[role];
                      const keepEffort = resolveKeptEffort(
                        harnesses,
                        parsed.harness,
                        parsed.model,
                        prevRule.primary.reasoningEffort,
                      );
                      return {
                        ...base,
                        [role]: {
                          ...prevRule,
                          primary: {
                            harness: parsed.harness as HarnessId,
                            model: parsed.model,
                            ...(keepEffort ? { reasoningEffort: keepEffort } : {}),
                          },
                        },
                      };
                    });
                  }}
                />
                <div className="col-span-2 sm:col-span-1">
                  <EffortControl
                    harnesses={harnesses}
                    harness={rule.primary.harness}
                    model={rule.primary.model}
                    value={rule.primary.reasoningEffort}
                    testId={`route-effort-${role}`}
                    title={t(language, "routing.effortTitle")}
                    language={language}
                    onChange={(eff) => {
                      updateDraft((base) => {
                        const prevRule = base[role];
                        const nextPrimary = { ...prevRule.primary };
                        if (eff) nextPrimary.reasoningEffort = eff;
                        else delete nextPrimary.reasoningEffort;
                        return {
                          ...base,
                          [role]: { ...prevRule, primary: nextPrimary },
                        };
                      });
                    }}
                  />
                </div>
                <div className="hidden sm:block" aria-hidden="true" />
              </div>

              {rule.fallbacks.length === 0 ? (
                <div className="px-3 py-2 text-xs text-muted-foreground">{t(language, "routing.noFallbacks")}</div>
              ) : (
                rule.fallbacks.map((fb, idx) => (
                  <div
                    key={`${role}-fb-${idx}`}
                    className="grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-2 p-2.5 sm:grid-cols-[44px_minmax(0,1fr)_140px_76px]"
                  >
                    <span className="inline-flex h-6 w-11 items-center justify-center rounded-md bg-muted font-mono text-[11px] text-muted-foreground">
                      {t(language, "routing.fallbackBadge", { index: idx + 1 })}
                    </span>
                    <RoutingModelPicker
                      testId={`route-fallback-${role}-${idx}`}
                      harnesses={harnesses}
                      value={`${fb.harness}::${fb.model}`}
                      ariaLabel={`${role} fallback ${idx + 1}`}
                      onChange={(key) => {
                        const parsed = parseRunnerKey(key);
                        if (!parsed) return;
                        updateDraft((base) => {
                          const prevRule = base[role];
                          const nextFbs = [...prevRule.fallbacks];
                          const prevFb = nextFbs[idx];
                          const keepEffort = resolveKeptEffort(
                            harnesses,
                            parsed.harness,
                            parsed.model,
                            prevFb?.reasoningEffort,
                          );
                          nextFbs[idx] = {
                            harness: parsed.harness as HarnessId,
                            model: parsed.model,
                            ...(keepEffort ? { reasoningEffort: keepEffort } : {}),
                          };
                          return {
                            ...base,
                            [role]: { ...prevRule, fallbacks: nextFbs },
                          };
                        });
                      }}
                    />
                    <div className="col-span-3 sm:col-span-1">
                      <EffortControl
                        harnesses={harnesses}
                        harness={fb.harness}
                        model={fb.model}
                        value={fb.reasoningEffort}
                        testId={`route-fallback-effort-${role}-${idx}`}
                        title={t(language, "routing.fallbackEffortTitle")}
                        language={language}
                        onChange={(eff) => {
                          updateDraft((base) => {
                            const prevRule = base[role];
                            const nextFbs = [...prevRule.fallbacks];
                            const target = nextFbs[idx];
                            if (!target) return base;
                            const nextTarget = { ...target };
                            if (eff) nextTarget.reasoningEffort = eff;
                            else delete nextTarget.reasoningEffort;
                            nextFbs[idx] = nextTarget;
                            return {
                              ...base,
                              [role]: { ...prevRule, fallbacks: nextFbs },
                            };
                          });
                        }}
                      />
                    </div>
                    <div className="col-start-3 row-start-1 flex items-center justify-end gap-0.5 sm:col-start-4 sm:row-start-1">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        disabled={idx === 0}
                        data-testid={`move-fallback-up-${role}-${idx}`}
                        aria-label={t(language, "routing.moveFallbackUp")}
                        title={t(language, "routing.moveFallbackUp")}
                        onClick={() => {
                          updateDraft((base) => {
                            const nextFbs = [...base[role].fallbacks];
                            if (idx <= 0 || idx >= nextFbs.length) return base;
                            const prevItem = nextFbs[idx - 1]!;
                            nextFbs[idx - 1] = nextFbs[idx]!;
                            nextFbs[idx] = prevItem;
                            return {
                              ...base,
                              [role]: { ...base[role], fallbacks: nextFbs },
                            };
                          });
                        }}
                      >
                        <Icon icon={ArrowUp} size={14} />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        disabled={idx === rule.fallbacks.length - 1}
                        data-testid={`move-fallback-down-${role}-${idx}`}
                        aria-label={t(language, "routing.moveFallbackDown")}
                        title={t(language, "routing.moveFallbackDown")}
                        onClick={() => {
                          updateDraft((base) => {
                            const nextFbs = [...base[role].fallbacks];
                            if (idx < 0 || idx >= nextFbs.length - 1) return base;
                            const nextItem = nextFbs[idx + 1]!;
                            nextFbs[idx + 1] = nextFbs[idx]!;
                            nextFbs[idx] = nextItem;
                            return {
                              ...base,
                              [role]: { ...base[role], fallbacks: nextFbs },
                            };
                          });
                        }}
                      >
                        <Icon icon={ArrowDown} size={14} />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        data-testid={`remove-fallback-${role}-${idx}`}
                        aria-label={t(language, "routing.removeFallback")}
                        title={t(language, "routing.removeFallback")}
                        onClick={() =>
                          updateDraft((base) => ({
                            ...base,
                            [role]: {
                              ...base[role],
                              fallbacks: base[role].fallbacks.filter((_, i) => i !== idx),
                            },
                          }))
                        }
                      >
                        <Icon icon={Trash2} size={14} />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
