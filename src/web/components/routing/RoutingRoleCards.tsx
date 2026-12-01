import { Plus, Trash2 } from "lucide-react";
import { ROUTING_ROLES, type HarnessId, type ModelTarget, type ReasoningEffort, type RoutingConfig, type RoutingRole } from "../../../hub/types.ts";
import type { HubStateResponse } from "../../api.ts";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { effortLabel, getModelEffortCapability, parseRunnerKey } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Button } from "../ui/button.tsx";
import { RoutingModelPicker } from "../ui/RoutingModelPicker.tsx";
import { SimpleSelect } from "../ui/select.tsx";

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";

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
                    const effortCap = getModelEffortCapability(harnesses, rule.primary.harness, rule.primary.model);
                    const efforts = effortCap.efforts;
                    const lockedEffort = effortCap.defaultEffort ?? efforts[0];
                    const lockedLabel = t(language, "routing.effortLockedLabel", {
                      effort: lockedEffort ? effortLabel(language, lockedEffort) : t(language, "routing.effortBuiltin"),
                    });

                    return (
                      <div key={role} className={`${sectionCard} grid items-start gap-4 space-y-0 md:grid-cols-2`} data-testid={`routing-role-${role}`}>
                        <div className="grid min-w-0 gap-4">
                          <div className="space-y-1">
                            <h3 className="text-sm font-semibold">{t(language, ROLE_META[role].labelKey)}</h3>
                            <p className="text-xs leading-relaxed text-muted-foreground">{t(language, ROLE_META[role].descKey)}</p>
                          </div>
                          <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                            <RoutingModelPicker
                              testId={`route-select-${role}`}
                              harnesses={harnesses}
                              value={selectedVal}
                              ariaLabel={t(language, ROLE_META[role].labelKey)}
                              onChange={(key) => {
                                const parsed = parseRunnerKey(key);
                                if (!parsed) return;
                                const nextCap = getModelEffortCapability(harnesses, parsed.harness, parsed.model);
                                updateDraft((base) => {
                                  const prevRule = base[role];
                                  const keepEffort =
                                    nextCap.mode === "configurable" &&
                                    prevRule.primary.reasoningEffort &&
                                    nextCap.efforts.includes(prevRule.primary.reasoningEffort)
                                      ? prevRule.primary.reasoningEffort
                                      : undefined;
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
                            {effortCap.mode === "configurable" ? (
                              <SimpleSelect
                                size="sm"
                                className="w-[135px] font-mono"
                                data-testid={`route-effort-${role}`}
                                title={t(language, "routing.effortTitle")}
                                value={
                                  rule.primary.reasoningEffort && efforts.includes(rule.primary.reasoningEffort)
                                    ? rule.primary.reasoningEffort
                                    : ""
                                }
                                onValueChange={(next) => {
                                  const eff = next as ReasoningEffort | "";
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
                            ) : effortCap.mode === "locked" ? (
                              <span
                                className="inline-flex h-7 w-[135px] items-center justify-center overflow-hidden rounded-md border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground"
                                data-testid={`route-effort-${role}-locked`}
                                title={`${lockedLabel} · ${t(language, "routing.effortLockedTitle")}`}
                              >
                                <span className="min-w-0 truncate">{lockedLabel}</span>
                              </span>
                            ) : (
                              <span
                                className="inline-flex h-7 w-[135px] items-center justify-center overflow-hidden rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground"
                                data-testid={`route-effort-${role}-unsupported`}
                              >
                                <span className="min-w-0 truncate">
                                  {t(language, "routing.effortUnsupportedLabel")}
                                </span>
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="min-w-0 space-y-2 border-t pt-3 md:border-s md:border-t-0 md:ps-4 md:pt-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-muted-foreground">{t(language, "routing.fallbacksLabel")}</span>
                            <Button
                              size="xs"
                              variant="ghost"
                              type="button"
                              data-testid={`add-fallback-${role}`}
                              onClick={() => {
                                const fb = firstInstalledTarget();
                                updateDraft((base) => ({
                                  ...base,
                                  [role]: {
                                    ...base[role],
                                    fallbacks: [...base[role].fallbacks, fb],
                                  },
                                }));
                              }}
                            >
                              <Icon icon={Plus} size={14} />
                              {t(language, "routing.addFallback")}
                            </Button>
                          </div>
                          {rule.fallbacks.length === 0 ? (
                            <div className="xs muted">{t(language, "routing.noFallbacks")}</div>
                          ) : (
                            <div className="flex flex-col gap-1.5">
                              {rule.fallbacks.map((fb, idx) => (
                                <div key={`${role}-fb-${idx}`} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
                                  <span className="grid size-5 place-items-center rounded bg-muted font-mono text-xs text-muted-foreground">{idx + 1}</span>
                                  <RoutingModelPicker
                                    testId={`route-fallback-${role}-${idx}`}
                                    harnesses={harnesses}
                                    value={`${fb.harness}::${fb.model}`}
                                    ariaLabel={`${role} fallback ${idx + 1}`}
                                    onChange={(key) => {
                                      const parsed = parseRunnerKey(key);
                                      if (!parsed) return;
                                      updateDraft((base) => {
                                        const nextFbs = [...base[role].fallbacks];
                                        nextFbs[idx] = { harness: parsed.harness as HarnessId, model: parsed.model };
                                        return {
                                          ...base,
                                          [role]: { ...base[role], fallbacks: nextFbs },
                                        };
                                      });
                                    }}
                                  />
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    type="button"
                                    aria-label={t(language, "routing.removeFallback")}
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
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
  );
}
