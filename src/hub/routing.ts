import {
  DEFAULT_PROJECT_ROUTING,
  HARNESS_IDS,
  REASONING_EFFORTS,
  type AgentRunRecord,
  type ModelTarget,
  type ReasoningEffort,
  type RoutingConfig,
} from "../core/types.ts";
import type { DiscoveredModel, HarnessInfo } from "./types.ts";

function supportedEffortsFor(model: DiscoveredModel): ReasoningEffort[] | undefined {
  if (model.supportedEfforts) return model.supportedEfforts;
  if (model.effortVariants) return Object.keys(model.effortVariants) as ReasoningEffort[];
  return undefined;
}

/**
 * Clamp a desired reasoning depth to a model's supported range so the persisted run record always
 * matches the variant the CLI actually launches. Unknown capabilities leave the depth untouched;
 * a locked or fixed-policy model drops it.
 */
export function clampEffortToModel(
  effort: ReasoningEffort | undefined,
  model: DiscoveredModel | undefined,
): ReasoningEffort | undefined {
  if (!effort || !model) return effort;
  if (model.effortLocked) return model.defaultEffort;
  const supported = supportedEffortsFor(model);
  if (supported === undefined) return effort;
  if (supported.length === 0) return undefined;
  if (supported.includes(effort)) return effort;
  const desiredIdx = REASONING_EFFORTS.indexOf(effort);
  let best = supported[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const dist = Math.abs(REASONING_EFFORTS.indexOf(candidate) - desiredIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export function buildInitialProjectRouting(harnesses: HarnessInfo[]): RoutingConfig {
  const installed = harnesses.filter((harness) => harness.installed && (harness.defaultModel || harness.models.length));
  for (const harness of installed) {
    const model = harness.models.find((model) => model.tier === "review" && !model.isLegacy);
    if (model) return { reviewer: { harness: harness.id, model: model.id } };
  }
  // Prefer a different CLI from the initial conversation default when possible.
  const reviewerHarness = installed[1] ?? installed[0];
  return reviewerHarness
    ? { reviewer: resolveConversationTarget([reviewerHarness]) }
    : DEFAULT_PROJECT_ROUTING;
}

/**
 * Resolve a configured model id that names an AGY-style effort variant (e.g.
 * `gemini-4-hydrogen-low`) back to its family model plus the implied reasoning effort. Without
 * this, the command builder matches the family and silently launches its default variant.
 * Explicit depths are clamped to the family's current supported range so the run record mirrors
 * the actually launched variant.
 */
export function resolveTargetVariant(target: ModelTarget, harnesses: HarnessInfo[]): ModelTarget {
  const harnessInfo = harnesses.find((harness) => harness.id === target.harness);
  if (!harnessInfo) return target;

  const exact = harnessInfo.models.find((model) => model.id === target.model);
  if (exact) {
    if (!target.reasoningEffort) return target;
    const adapted = clampEffortToModel(target.reasoningEffort, exact);
    return {
      harness: target.harness,
      model: target.model,
      ...(adapted ? { reasoningEffort: adapted } : {}),
    };
  }

  for (const family of harnessInfo.models) {
    if (!family.effortVariants) continue;
    const implied = (Object.entries(family.effortVariants) as Array<[ReasoningEffort, string]>).find(
      ([, variantId]) => variantId === target.model,
    )?.[0];
    if (!implied) continue;
    const adapted = clampEffortToModel(target.reasoningEffort ?? implied, family) ?? implied;
    return {
      harness: target.harness,
      model: family.id,
      reasoningEffort: adapted,
    };
  }
  return target;
}

const AGY_EFFORT_VALUES: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface ResolvedVariant {
  model: string;
  reasoningEffort?: ReasoningEffort;
}

/**
 * Resolve the concrete model id an AGY-style effort family will launch. Shared by command
 * building and provider-session cursor lookup so both always agree on the selected variant —
 * including the default variant chosen when no explicit depth is configured.
 */
export function resolveAgyVariant(
  model: string,
  effort: ReasoningEffort | undefined,
  modelInfo: DiscoveredModel | undefined,
): ResolvedVariant {
  let resolvedModel = model;
  let resolvedEffort = effort && AGY_EFFORT_VALUES.includes(effort) ? effort : undefined;
  if (modelInfo?.effortVariants) {
    // Saved depths may be outside the current model's range; clamp so the launched variant
    // matches the persisted run record instead of silently falling back to the family default.
    const targetEff = clampEffortToModel(effort, modelInfo) ?? modelInfo.defaultEffort;
    if (targetEff && modelInfo.effortVariants[targetEff]) {
      resolvedModel = modelInfo.effortVariants[targetEff]!;
      if (AGY_EFFORT_VALUES.includes(targetEff)) resolvedEffort = targetEff;
    } else if (modelInfo.defaultEffort && modelInfo.effortVariants[modelInfo.defaultEffort]) {
      resolvedModel = modelInfo.effortVariants[modelInfo.defaultEffort]!;
    } else {
      const firstVariant = Object.values(modelInfo.effortVariants)[0];
      if (firstVariant) resolvedModel = firstVariant;
    }
  } else if (modelInfo?.effortLocked) {
    resolvedEffort =
      modelInfo.defaultEffort && AGY_EFFORT_VALUES.includes(modelInfo.defaultEffort)
        ? modelInfo.defaultEffort
        : undefined;
  } else if (modelInfo?.supportedEfforts && modelInfo.supportedEfforts.length === 0) {
    resolvedEffort = undefined;
  }
  return { model: resolvedModel, ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}) };
}

/**
 * Provider-session bucket keys to consult for a target, most preferred first. The normalized
 * family model is the current key, but historical AGY runs keyed cursors by the effort-suffixed
 * variant id (e.g. `gemini-4-hydrogen-low` or the default `gemini-4-hydrogen-high`). Include the
 * variant the command builder will actually launch so an existing native session resumes instead
 * of falling back to a fresh handoff.
 */
export function providerSessionBucketKeys(
  scope: "lead" | "review",
  target: ModelTarget,
  harnesses: HarnessInfo[],
): string[] {
  const keys = [`${scope}::${target.harness}::${target.model}`];
  const family = harnesses
    .find((harness) => harness.id === target.harness)
    ?.models.find((model) => model.id === target.model);
  if (!family?.effortVariants) return keys;
  const launchedModel =
    target.harness === "agy"
      ? resolveAgyVariant(family.id, target.reasoningEffort, family).model
      : target.reasoningEffort
        ? family.effortVariants[target.reasoningEffort]
        : undefined;
  if (launchedModel && launchedModel !== target.model) {
    keys.push(`${scope}::${target.harness}::${launchedModel}`);
  }
  return keys;
}

export function resolveConversationTarget(
  harnesses: HarnessInfo[],
  runs: AgentRunRecord[] = [],
): ModelTarget {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (run.action !== "turn" && run.action !== "plan") continue;
    const harness = HARNESS_IDS.find((id) => id === run.harness);
    if (!harness) continue;
    const reasoningEffort = REASONING_EFFORTS.find((effort) => effort === run.reasoningEffort);
    // Historical AGY runs may store the effort-suffixed variant id without a separate depth; resolve
    // it (and clamp stale depths) so resuming keeps launching the same variant.
    return resolveTargetVariant(
      { harness, model: run.model, ...(reasoningEffort ? { reasoningEffort } : {}) },
      harnesses,
    );
  }
  const harness = harnesses.find((item) => item.installed && (item.defaultModel || item.models.length));
  return harness
    ? { harness: harness.id, model: harness.defaultModel || harness.models[0]!.id }
    : { harness: "codex", model: "default" };
}

const RATE_LIMIT_RE =
  /(rate[_\s-]?limit|too many requests|\b429\b|quota[_\s-]?(exceeded|exhausted|limit)|insufficient[_\s_]?quota|usage limit|credit balance|额度不足|配额已用完|触发限流|已限流)/i;

export function detectRateLimitOrQuotaError(output: string, exitCode: number | null): boolean {
  if (exitCode === 0) return false;
  return RATE_LIMIT_RE.test(output.slice(-4096));
}
