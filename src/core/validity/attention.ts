import type { RequirementDetail, HumanAttention, UiMessageParamValue, UiMessageParams } from "../types.ts";

function normalizeParamValue(value: UiMessageParamValue): unknown {
  if (Array.isArray(value)) return value.map(normalizeParamValue);
  if (value && typeof value === "object") {
    const nested = value as { key?: unknown; params?: UiMessageParams };
    return {
      key: typeof nested.key === "string" ? nested.key : "",
      ...(nested.params ? { params: stableAttentionParams(nested.params) } : {}),
    };
  }
  return value ?? null;
}

/**
 * Serializes message params with sorted keys so equivalent params always yield the same signature.
 */
export function stableAttentionParams(params?: UiMessageParams): string {
  if (!params) return "";
  const entries = Object.keys(params)
    .sort()
    .map((key) => [key, normalizeParamValue(params[key])]);
  return JSON.stringify(entries);
}

function reviewShape(detail: RequirementDetail): string {
  const report = detail.state.reviewReport;
  if (!report) return "";
  const findings = report.findings ?? [];
  const counts = { high: 0, medium: 0, low: 0 } as Record<string, number>;
  for (const finding of findings) {
    if (finding.severity in counts) counts[finding.severity] += 1;
  }
  return [report.verdict, findings.length, counts.high, counts.medium, counts.low].join(",");
}

/**
 * Derives the single authoritative "needs human attention" description for a requirement.
 * Returns null whenever the core validity layer says no human decision is pending.
 *
 * The signature intentionally excludes `updatedAt`, `revision`, run timestamps and review
 * timestamps so background writes or re-reviews do not replay the same alert.
 */
export function deriveHumanAttention(detail: RequirementDetail): HumanAttention | null {
  const validity = detail.validity;
  if (validity.needsDecision !== true) return null;

  const state = detail.state;
  const reasonKey = validity.decisionReasonKey ?? "core.decision.blocked";
  const reason = validity.decisionReason ?? "已阻塞";
  const needsHuman = state.needsHuman;
  const signature = [
    state.stage,
    reasonKey,
    reason,
    `v${state.designVersion}`,
    needsHuman ? `${needsHuman.source}:${needsHuman.reasonKey ?? ""}:${needsHuman.reason}` : "",
    reviewShape(detail),
    stableAttentionParams(validity.decisionReasonParams),
  ].join("|");

  return {
    stage: state.stage,
    reasonKey,
    reason,
    ...(validity.decisionReasonParams ? { reasonParams: validity.decisionReasonParams } : {}),
    blocking: validity.banner.tone === "danger",
    signature,
  };
}

/**
 * Emits attention only when the current state is new or its stable signature changed.
 */
export function shouldEmitAttention(
  beforeSignature: string | null | undefined,
  after: HumanAttention | null,
): HumanAttention | null {
  if (!after) return null;
  if (beforeSignature && beforeSignature === after.signature) return null;
  return after;
}
