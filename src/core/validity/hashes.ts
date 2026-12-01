import type { Criterion, AdoptedDecision } from "../types/requirement.ts";
import { createHash } from "node:crypto";

/** Computes deterministic SHA-256 of spec.md content and normalized acceptance criteria. */
export function computeSpecHash(specMarkdown: string, criteria: Criterion[]): string {
  const payload = JSON.stringify([
    specMarkdown,
    criteria.map((c) =>
      c.kind || c.steps
        ? [c.id, c.description, c.required, c.command ?? null, c.kind ?? null, c.steps ?? null]
        : [c.id, c.description, c.required, c.command ?? null],
    ),
  ]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** Computes SHA-256 of design.md content, or empty string when absent. */
export function computeDesignHash(designMarkdown: string): string {
  if (!designMarkdown.trim()) return "";
  return createHash("sha256").update(designMarkdown, "utf8").digest("hex");
}

/** Computes deterministic SHA-256 of adopted human decisions, or empty string when none. */
export function computeDecisionsHash(decisions: AdoptedDecision[] | undefined): string {
  if (!decisions || decisions.length === 0) return "";
  const payload = JSON.stringify(
    decisions.map((d) => [d.id, d.question, d.answer, d.optionId ?? null, d.optionLabel ?? null]),
  );
  return createHash("sha256").update(payload, "utf8").digest("hex");
}
