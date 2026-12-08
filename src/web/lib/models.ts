import { resolveTargetVariant } from "../../hub/routing.ts";
import {
  REASONING_EFFORTS,
  type DiscoveredModel,
  type HarnessInfo,
  type ModelTarget,
  type ReasoningEffort,
} from "../../hub/types.ts";

export function parseRunnerKey(key: string): { harness: string; model: string } | null {
  const sepIdx = key.indexOf("::");
  if (sepIdx <= 0) return null;
  const harness = key.slice(0, sepIdx);
  const model = key.slice(sepIdx + 2);
  return harness && model ? { harness, model } : null;
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  minimal: "极简 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "极高 (xhigh)",
  max: "最大 (max)",
  ultra: "超深度 (ultra)",
  auto: "自动 (auto)",
};

export function effortLabel(effort: ReasoningEffort): string {
  return EFFORT_LABELS[effort] ?? effort;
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

/**
 * Validate a remembered Composer target against the currently discovered harnesses. AGY-style
 * effort variant ids are normalized back to their family model and the depth is clamped to the
 * model's current range. Returns null when the harness is uninstalled or the model is gone so the
 * caller can fall back to the CLI default.
 */
export function resolveRememberedModelTarget(
  harnesses: HarnessInfo[],
  target: ModelTarget | null | undefined,
): ModelTarget | null {
  if (!target) return null;
  // Harness discovery may still be loading; trust local memory until it resolves to avoid flicker.
  if (harnesses.length === 0) return target;
  const resolved = resolveTargetVariant(target, harnesses);
  const harness = harnesses.find((item) => item.id === resolved.harness);
  if (!harness?.installed) return null;
  if (!harness.models.some((model) => model.id === resolved.model)) return null;
  return resolved;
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
  unverified?: boolean;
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

export function collectRoutingModelOptions(
  harnesses: HarnessInfo[],
  currentKey?: string,
): RunnerModelOption[] {
  const opts: RunnerModelOption[] = [];
  for (const h of harnesses) {
    const harnessLabel = `${h.label} (${h.installed ? h.subscription : "未安装"})`;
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
        harnessLabel: `${parsed.harness} (已保留配置)`,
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

export function splitFavoriteRunnerModelOptions(
  options: RunnerModelOption[],
  favoriteSet: ReadonlySet<string>,
): RunnerModelSections {
  const favorites: RunnerModelOption[] = [];
  const rest: RunnerModelOption[] = [];
  for (const option of options) {
    if (favoriteSet.has(option.key)) favorites.push(option);
    else rest.push(option);
  }
  return {
    favorites,
    groups: groupRunnerModelOptions(rest),
  };
}
