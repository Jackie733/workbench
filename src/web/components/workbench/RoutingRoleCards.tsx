import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import {
  ROUTING_ROLES,
  type HarnessId,
  type HarnessInfo,
  type ModelTarget,
  type ReasoningEffort,
  type RoleRouteRule,
  type RoutingConfig,
  type RoutingRole,
} from "../../../hub/types.ts";
import { effortLabel, getModelEffortCapability, parseRunnerKey } from "../../lib/models.ts";
import { Button } from "../ui/button.tsx";
import { RoutingModelPicker } from "../ui/RoutingModelPicker.tsx";
import { SimpleSelect } from "../ui/select.tsx";

const MAX_FALLBACKS = 6;

const ROLE_META: Record<RoutingRole, { label: string; desc: string }> = {
  defaultLead: {
    label: "常规主力（defaultLead）",
    desc: "日常对话、方案讨论、常规实现与 Checks 自动修复的默认主程模型。",
  },
  sotaLead: {
    label: "旗舰攻坚（sotaLead）",
    desc: "复杂架构设计、疑难问题攻坚或切换为 SOTA 档位时使用的旗舰模型。",
  },
  reviewer: {
    label: "独立异构审查（reviewer）",
    desc: "在 Checks 通过或手动 /review 时执行盲审，建议选择与主程不同的模型家族。",
  },
};

function resolveKeptEffort(
  harnesses: HarnessInfo[],
  harnessId: string,
  modelId: string,
  prevEffort?: ReasoningEffort,
): ReasoningEffort | undefined {
  if (!prevEffort) return undefined;
  const cap = getModelEffortCapability(harnesses, harnessId, modelId);
  return cap.mode === "configurable" && cap.efforts.includes(prevEffort) ? prevEffort : undefined;
}

function pickNextFallbackTarget(
  harnesses: HarnessInfo[],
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

export function EffortControl({
  harnesses,
  harness,
  model,
  value,
  onChange,
  testId,
  title = "思考深度（reasoningEffort）",
}: {
  harnesses: HarnessInfo[];
  harness: HarnessId;
  model: string;
  value?: ReasoningEffort;
  onChange: (next?: ReasoningEffort) => void;
  testId: string;
  title?: string;
}) {
  const effortCap = getModelEffortCapability(harnesses, harness, model);
  const efforts = effortCap.efforts;
  const lockedEffort = effortCap.defaultEffort ?? efforts[0];
  const lockedLabel = `固定 · ${lockedEffort ? effortLabel(lockedEffort) : "内置"}`;

  if (effortCap.mode === "configurable") {
    return (
      <SimpleSelect
        size="sm"
        className="w-full min-w-0 font-mono text-xs sm:w-[152px]"
        data-testid={testId}
        title={title}
        value={value && efforts.includes(value) ? value : ""}
        onValueChange={(next) => onChange((next || undefined) as ReasoningEffort | undefined)}
        options={[
          {
            value: "",
            label: effortCap.defaultEffort ? `默认 (${effortCap.defaultEffort})` : "默认思考深度",
          },
          ...efforts.map((eff) => ({
            value: eff,
            label: effortLabel(eff),
          })),
        ]}
      />
    );
  }

  if (effortCap.mode === "locked") {
    return (
      <span
        className="inline-flex h-7 w-full items-center justify-center overflow-hidden rounded-lg border border-border px-2 py-0.5 font-mono text-xs text-muted-foreground sm:w-[152px]"
        data-testid={`${testId}-locked`}
        title={`${lockedLabel}（该模型思考深度由模型变体固定）`}
      >
        <span className="min-w-0 truncate">{lockedLabel}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex h-7 w-full items-center justify-center overflow-hidden rounded-lg border border-border px-2 py-0.5 text-xs text-muted-foreground sm:w-[152px]"
      data-testid={`${testId}-unsupported`}
      title="当前模型不支持配置思考深度"
    >
      <span className="min-w-0 truncate">不支持调节</span>
    </span>
  );
}

export function RoutingRoleCards({
  cfg,
  harnesses,
  updateDraft,
}: {
  cfg: RoutingConfig;
  harnesses: HarnessInfo[];
  updateDraft: (updater: (base: RoutingConfig) => RoutingConfig) => void;
}) {
  const firstInstalledTarget = (): ModelTarget => {
    for (const h of harnesses) {
      if (h.installed && h.models[0]) {
        return { harness: h.id, model: h.models[0].id };
      }
    }
    return cfg.defaultLead.primary;
  };

  return (
    <div className="grid gap-3" data-testid="routing-roles-list">
      {ROUTING_ROLES.map((role) => {
        const rule = cfg[role];
        const selectedVal = `${rule.primary.harness}::${rule.primary.model}`;
        const atFallbackLimit = rule.fallbacks.length >= MAX_FALLBACKS;

        return (
          <div
            key={role}
            className="min-w-0 space-y-3 rounded-xl border border-border bg-background p-4"
            data-testid={`routing-role-${role}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <h4 className="text-sm font-semibold text-foreground">{ROLE_META[role].label}</h4>
                <p className="text-xs leading-relaxed text-muted-foreground">{ROLE_META[role].desc}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  备选 {rule.fallbacks.length}/{MAX_FALLBACKS}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  data-testid={`add-fallback-${role}`}
                  disabled={atFallbackLimit}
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
                  <Plus className="size-3.5" />
                  <span>添加备选</span>
                </Button>
              </div>
            </div>

            <div className="divide-y divide-border/70 rounded-lg border border-border/80 bg-muted/20">
              {/* Primary Row */}
              <div className="grid grid-cols-[44px_minmax(0,1fr)] items-center gap-2 p-2.5 sm:grid-cols-[44px_minmax(0,1fr)_152px_76px]">
                <span className="inline-flex h-6 w-11 items-center justify-center rounded-md bg-primary/12 text-xs font-medium text-primary">
                  主力
                </span>
                <RoutingModelPicker
                  testId={`route-select-${role}`}
                  harnesses={harnesses}
                  value={selectedVal}
                  ariaLabel={ROLE_META[role].label}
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
                    title="主模型思考深度"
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

              {/* Fallbacks */}
              {rule.fallbacks.length === 0 ? (
                <div className="px-3 py-2 text-xs text-muted-foreground">
                  暂无降级备选模型（主模型限流或不可用时可自动切换）。
                </div>
              ) : (
                rule.fallbacks.map((fb, idx) => (
                  <div
                    key={`${role}-fb-${idx}`}
                    className="grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-2 p-2.5 sm:grid-cols-[44px_minmax(0,1fr)_152px_76px]"
                  >
                    <span className="inline-flex h-6 w-11 items-center justify-center rounded-md bg-muted font-mono text-xs text-muted-foreground">
                      #{idx + 1}
                    </span>
                    <RoutingModelPicker
                      testId={`route-fallback-${role}-${idx}`}
                      harnesses={harnesses}
                      value={`${fb.harness}::${fb.model}`}
                      ariaLabel={`${ROLE_META[role].label} 备选 #${idx + 1}`}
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
                        title="备选模型思考深度"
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
                        title="上移"
                        onClick={() => {
                          updateDraft((base) => {
                            const nextFbs = [...base[role].fallbacks];
                            if (idx <= 0 || idx >= nextFbs.length) return base;
                            const prevItem = nextFbs[idx - 1]!;
                            nextFbs[idx - 1] = nextFbs[idx]!;
                            nextFbs[idx] = prevItem;
                            return { ...base, [role]: { ...base[role], fallbacks: nextFbs } };
                          });
                        }}
                      >
                        <ArrowUp className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        disabled={idx === rule.fallbacks.length - 1}
                        data-testid={`move-fallback-down-${role}-${idx}`}
                        title="下移"
                        onClick={() => {
                          updateDraft((base) => {
                            const nextFbs = [...base[role].fallbacks];
                            if (idx < 0 || idx >= nextFbs.length - 1) return base;
                            const nextItem = nextFbs[idx + 1]!;
                            nextFbs[idx + 1] = nextFbs[idx]!;
                            nextFbs[idx] = nextItem;
                            return { ...base, [role]: { ...base[role], fallbacks: nextFbs } };
                          });
                        }}
                      >
                        <ArrowDown className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        type="button"
                        data-testid={`remove-fallback-${role}-${idx}`}
                        title="移除备选"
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
                        <Trash2 className="size-3.5" />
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
