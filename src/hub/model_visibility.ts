import {
  HARNESS_IDS,
  type DiscoveredModel,
  type HarnessId,
  type HarnessInfo,
  type HarnessVisibilityRule,
  type HubModelVisibilityConfig,
} from "./types.ts";

export type ModelVisibilityStatus = "visible" | "harness_disabled" | "provider_disabled" | "model_hidden";

function normalizeStringList(raw: unknown, maxItems = 500, maxLen = 200): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeHarnessVisibilityRule(raw: unknown): HarnessVisibilityRule | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const disabled = obj.disabled === true;
  const disabledProviders = normalizeStringList(obj.disabledProviders, 200, 120);
  const mode = obj.mode === "allowlist" ? "allowlist" : undefined;
  const allowedModels = mode === "allowlist" ? normalizeStringList(obj.allowedModels, 1000, 240) : undefined;

  if (!disabled && disabledProviders.length === 0 && !mode) {
    return undefined;
  }

  return {
    ...(disabled ? { disabled: true } : {}),
    ...(disabledProviders.length > 0 ? { disabledProviders } : {}),
    ...(mode ? { mode, allowedModels: allowedModels ?? [] } : {}),
  };
}

export function normalizeModelVisibilityConfig(raw: unknown): HubModelVisibilityConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!obj.harnesses || typeof obj.harnesses !== "object" || Array.isArray(obj.harnesses)) {
    return undefined;
  }
  const rawHarnesses = obj.harnesses as Record<string, unknown>;
  const harnesses: Partial<Record<HarnessId, HarnessVisibilityRule>> = {};
  for (const id of HARNESS_IDS) {
    const normalized = normalizeHarnessVisibilityRule(rawHarnesses[id]);
    if (normalized) {
      harnesses[id] = normalized;
    }
  }
  return Object.keys(harnesses).length > 0 ? { harnesses } : undefined;
}

export function hasActiveModelVisibilityFilter(
  visibility: HubModelVisibilityConfig | null | undefined,
): boolean {
  const normalized = normalizeModelVisibilityConfig(visibility);
  return Boolean(normalized?.harnesses && Object.keys(normalized.harnesses).length > 0);
}

function canonicalRuleSignature(rule: HarnessVisibilityRule | undefined): string {
  if (!rule) return "";
  return JSON.stringify({
    disabled: Boolean(rule.disabled),
    disabledProviders: [...(rule.disabledProviders ?? [])].sort(),
    mode: rule.mode === "allowlist" ? "allowlist" : "all",
    allowedModels: rule.mode === "allowlist" ? [...(rule.allowedModels ?? [])].sort() : [],
  });
}

export function areModelVisibilityConfigsEqual(
  a: HubModelVisibilityConfig | null | undefined,
  b: HubModelVisibilityConfig | null | undefined,
): boolean {
  const normA = normalizeModelVisibilityConfig(a);
  const normB = normalizeModelVisibilityConfig(b);
  for (const id of HARNESS_IDS) {
    if (canonicalRuleSignature(normA?.harnesses?.[id]) !== canonicalRuleSignature(normB?.harnesses?.[id])) {
      return false;
    }
  }
  return true;
}

export function resolveModelSubProvider(model: Pick<DiscoveredModel, "id" | "provider">): string | undefined {
  const explicit = model.provider?.trim().split(":")[0]?.trim();
  if (explicit) return explicit;
  const slash = model.id.indexOf("/");
  if (slash > 0) return model.id.slice(0, slash).trim() || undefined;
  return undefined;
}

export function collectHarnessSubProviders(
  harness: Pick<HarnessInfo, "models">,
  rule?: HarnessVisibilityRule,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const model of harness.models) {
    const sub = resolveModelSubProvider(model);
    if (sub && !seen.has(sub)) {
      seen.add(sub);
      out.push(sub);
    }
  }
  for (const disabled of rule?.disabledProviders ?? []) {
    if (disabled && !seen.has(disabled)) {
      seen.add(disabled);
      out.push(disabled);
    }
  }
  return out;
}

export function getHarnessVisibilityRule(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
): HarnessVisibilityRule | undefined {
  if (!visibility?.harnesses) return undefined;
  return visibility.harnesses[harnessId as HarnessId];
}

export function isHarnessDisabled(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
): boolean {
  return getHarnessVisibilityRule(visibility, harnessId)?.disabled === true;
}

export function isSubProviderDisabled(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
  subProvider: string | undefined,
): boolean {
  if (!subProvider) return false;
  return Boolean(getHarnessVisibilityRule(visibility, harnessId)?.disabledProviders?.includes(subProvider));
}

export function getModelVisibilityStatus(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
  model: Pick<DiscoveredModel, "id" | "provider">,
): ModelVisibilityStatus {
  const rule = getHarnessVisibilityRule(visibility, harnessId);
  if (!rule) return "visible";
  if (rule.disabled) return "harness_disabled";
  const subProvider = resolveModelSubProvider(model);
  if (subProvider && rule.disabledProviders?.includes(subProvider)) return "provider_disabled";
  if (rule.mode === "allowlist" && !rule.allowedModels?.includes(model.id)) return "model_hidden";
  return "visible";
}

export function isModelVisible(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
  model: Pick<DiscoveredModel, "id" | "provider">,
): boolean {
  return getModelVisibilityStatus(visibility, harnessId, model) === "visible";
}

export function getVisibleModelsForHarness(
  harness: Pick<HarnessInfo, "id" | "models">,
  visibility: HubModelVisibilityConfig | null | undefined,
): DiscoveredModel[] {
  const rule = getHarnessVisibilityRule(visibility, harness.id);
  if (!rule) return harness.models;
  if (rule.disabled) return [];
  return harness.models.filter((model) => isModelVisible(visibility, harness.id, model));
}

export function pickDefaultVisibleModel(
  harness: Pick<HarnessInfo, "id" | "models" | "defaultModel">,
  visibility: HubModelVisibilityConfig | null | undefined,
): string | null {
  if (isHarnessDisabled(visibility, harness.id)) return null;
  const visible = getVisibleModelsForHarness(harness, visibility);
  if (harness.defaultModel) {
    const exact = visible.find((m) => m.id === harness.defaultModel);
    if (exact) return exact.id;
    // When catalog has no enumerated models yet, honor defaultModel unless allowlist excludes it.
    if (harness.models.length === 0 && isModelVisible(visibility, harness.id, { id: harness.defaultModel })) {
      return harness.defaultModel;
    }
  }
  return visible[0]?.id ?? null;
}

export function countVisibleModels(
  harnesses: HarnessInfo[],
  visibility: HubModelVisibilityConfig | null | undefined,
  opts: { installedOnly?: boolean } = {},
): { visible: number; total: number } {
  let visible = 0;
  let total = 0;
  for (const harness of harnesses) {
    if (opts.installedOnly && !harness.installed) continue;
    total += harness.models.length;
    visible += getVisibleModelsForHarness(harness, visibility).length;
  }
  return { visible, total };
}
