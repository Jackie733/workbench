import type { AgentAction, RequirementTier } from "../../core/types.ts";
import { REASONING_EFFORTS, type DiscoveredModel, type HarnessInfo, type ModelTarget, type ReasoningEffort, type RoutingConfig } from "../../hub/types.ts";
import { t, type UiLanguage } from "../i18n.ts";

export function routedTargetForAction(
  routing: RoutingConfig | null,
  action: AgentAction,
  tier: RequirementTier = "standard",
): ModelTarget | null {
  if (!routing) return null;
  if (action === "review") return routing.reviewer?.primary ?? null;
  return (tier === "sota" ? routing.sotaLead?.primary : routing.defaultLead?.primary) ?? null;
}

export function parseRunnerKey(key: string): { harness: string; model: string } | null {
  const sepIdx = key.indexOf("::");
  if (sepIdx <= 0) return null;
  const harness = key.slice(0, sepIdx);
  const model = key.slice(sepIdx + 2);
  return harness && model ? { harness, model } : null;
}

export function activeRunnerChoice(
  selectedRunnerKey: string,
  routing: RoutingConfig | null,
  action: AgentAction,
  selectedEffort?: ReasoningEffort | "",
  tier: RequirementTier = "standard",
): { harness?: string; model?: string; effort?: ReasoningEffort } {
  if (selectedRunnerKey) {
    const parsed = parseRunnerKey(selectedRunnerKey);
    if (parsed) {
      return { harness: parsed.harness, model: parsed.model, ...(selectedEffort ? { effort: selectedEffort } : {}) };
    }
  }
  const primary = routedTargetForAction(routing, action, tier);
  const effort = selectedEffort || primary?.reasoningEffort;
  return primary ? { harness: primary.harness, model: primary.model, ...(effort ? { effort } : {}) } : {};
}

export interface ModelEffortCapability {
  mode: "configurable" | "locked" | "unsupported";
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
}

export function getModelEffortCapability(
  harnesses: HarnessInfo[],
  harnessId?: string,
  modelId?: string,
): ModelEffortCapability {
  if (!harnessId || !modelId) {
    return { mode: "configurable", efforts: ["low", "medium", "high", "xhigh"] };
  }
  const h = harnesses.find((x) => x.id === harnessId);
  const exact = h?.models.find((x) => x.id === modelId);
  if (exact) {
    if (exact.effortLocked) {
      const lockedEff = exact.defaultEffort ?? exact.supportedEfforts?.[0];
      return {
        mode: "locked",
        efforts: lockedEff ? [lockedEff] : [],
        defaultEffort: lockedEff,
      };
    }
    if (exact.supportedEfforts !== undefined) {
      if (exact.supportedEfforts.length === 0) {
        return { mode: "unsupported", efforts: [] };
      }
      if (exact.supportedEfforts.length === 1) {
        return {
          mode: "locked",
          efforts: exact.supportedEfforts,
          defaultEffort: exact.defaultEffort ?? exact.supportedEfforts[0],
        };
      }
      return {
        mode: "configurable",
        efforts: exact.supportedEfforts,
        defaultEffort: exact.defaultEffort,
      };
    }
  } else if (h) {
    for (const candidate of h.models) {
      if (!candidate.effortVariants) continue;
      for (const [eff, variantId] of Object.entries(candidate.effortVariants) as Array<[ReasoningEffort, string]>) {
        if (variantId === modelId) {
          return {
            mode: "locked",
            efforts: [eff],
            defaultEffort: eff,
          };
        }
      }
    }
  }

  if (harnessId === "codex" || harnessId === "agy" || harnessId === "qodercn") {
    return { mode: "configurable", efforts: ["low", "medium", "high", "xhigh", "max"] };
  }
  if (harnessId === "omp") {
    return { mode: "configurable", efforts: ["minimal", "low", "medium", "high", "xhigh", "max", "auto"] };
  }
  if (harnessId === "opencode") {
    return { mode: "configurable", efforts: ["low", "medium", "high"] };
  }
  return { mode: "configurable", efforts: [...REASONING_EFFORTS] };
}

export function supportedEffortsForModel(
  harnesses: HarnessInfo[],
  harnessId?: string,
  modelId?: string,
): ReasoningEffort[] {
  return getModelEffortCapability(harnesses, harnessId, modelId).efforts;
}

export interface RunnerModelOption {
  key: string;
  label: string;
  harnessId: string;
  harnessLabel: string;
  modelId: string;
  displayLabel: string;
  tier: DiscoveredModel["tier"] | "custom";
  provider?: string;
  intelligence?: number;
  isLegacy?: boolean;
  /** 配置弹窗中标记尚未真实探测验证的模型 */
  unverified?: boolean;
  /** 配置弹窗中保留的、不在当前 Harness 列表内的已配置模型 */
  preserved?: boolean;
}

export interface RunnerModelGroup {
  key: string;
  label: string;
  items: RunnerModelOption[];
}

export interface RunnerModelSections {
  favorites: RunnerModelOption[];
  groups: RunnerModelGroup[];
}

export function runnerModelSearchText(option: RunnerModelOption): string {
  return [
    option.harnessId,
    option.harnessLabel,
    option.modelId,
    option.displayLabel,
    option.provider ?? "",
    option.unverified ? "未验证 unverified" : "",
    option.preserved ? "保留 preserved" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function matchesModelQuery(text: string, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const haystack = text.toLowerCase();
  if (haystack.includes(trimmed)) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) return true;
  const compactQuery = trimmed.replace(/\s+/g, "");
  let qi = 0;
  for (let i = 0; i < haystack.length && qi < compactQuery.length; i += 1) {
    if (haystack[i] === compactQuery[qi]) qi += 1;
  }
  return qi === compactQuery.length;
}

export function filterRunnerModelOptions(
  options: RunnerModelOption[],
  query: string,
): RunnerModelOption[] {
  const trimmed = query.trim();
  if (!trimmed) return options;
  return options.filter((option) => matchesModelQuery(runnerModelSearchText(option), trimmed));
}

export function collectModelOptions(harnesses: HarnessInfo[]): RunnerModelOption[] {
  const opts: RunnerModelOption[] = [];
  for (const h of harnesses) {
    if (!h.installed) continue;
    for (const m of h.models) {
      opts.push({
        key: `${h.id}::${m.id}`,
        label: `${h.label} · ${m.id}`,
        harnessId: h.id,
        harnessLabel: h.label,
        modelId: m.id,
        displayLabel: m.label ?? m.id,
        tier: m.tier,
        ...(m.provider ? { provider: m.provider } : {}),
        ...(typeof m.intelligence === "number" ? { intelligence: m.intelligence } : {}),
        ...(m.isLegacy ? { isLegacy: true } : {}),
      });
    }
  }
  return opts;
}

/**
 * 配置弹窗入口的模型列表：包含未安装 Harness，并保留不在列表中的当前配置值。
 * 收藏只移动展示位置，不会凭收藏记录凭空生成这里没有的选项。
 */
export function collectRoutingModelOptions(
  harnesses: HarnessInfo[],
  currentKey?: string,
  language: UiLanguage = "zh-CN",
): RunnerModelOption[] {
  const opts: RunnerModelOption[] = [];
  for (const h of harnesses) {
    const harnessLabel = `${h.label} (${h.installed ? h.subscription : t(language, "common.uninstalled")})`;
    for (const m of h.models) {
      opts.push({
        key: `${h.id}::${m.id}`,
        label: `${h.id} · ${m.id}`,
        harnessId: h.id,
        harnessLabel,
        modelId: m.id,
        displayLabel: m.label ?? m.id,
        tier: m.tier,
        ...(m.provider ? { provider: m.provider } : {}),
        ...(m.source === "builtin" ? { unverified: true } : {}),
      });
    }
  }
  if (currentKey && !opts.some((option) => option.key === currentKey)) {
    const parsed = parseRunnerKey(currentKey);
    if (parsed) {
      opts.push({
        key: currentKey,
        label: `${parsed.harness} · ${parsed.model}`,
        harnessId: parsed.harness,
        harnessLabel: `${parsed.harness} (${t(language, "routing.preservedConfig")})`,
        modelId: parsed.model,
        displayLabel: parsed.model,
        tier: "custom",
        preserved: true,
      });
    }
  }
  return opts;
}

export function groupRunnerModelOptions(options: RunnerModelOption[]): RunnerModelGroup[] {
  const groups = new Map<string, RunnerModelGroup>();
  for (const option of options) {
    let group = groups.get(option.harnessId);
    if (!group) {
      group = { key: option.harnessId, label: option.harnessLabel, items: [] };
      groups.set(option.harnessId, group);
    }
    group.items.push(option);
  }
  return Array.from(groups.values());
}

/** 将收藏项提取到独立分组并保持各自原有顺序；未收藏项按 Harness 分组，收藏项不再重复出现。 */
export function splitFavoriteRunnerModelOptions(
  options: RunnerModelOption[],
  favorites: Iterable<string>,
): RunnerModelSections {
  const favoriteSet = favorites instanceof Set ? favorites : new Set(favorites);
  const favoriteItems: RunnerModelOption[] = [];
  const ordinary: RunnerModelOption[] = [];
  for (const option of options) {
    if (favoriteSet.has(option.key)) favoriteItems.push(option);
    else ordinary.push(option);
  }
  return { favorites: favoriteItems, groups: groupRunnerModelOptions(ordinary) };
}
