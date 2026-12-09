import type { PlanQuoteDraft } from "../stores/draftStore.ts";

export const PLAN_QUOTE_MAX_COUNT = 5;
export const PLAN_QUOTE_MAX_PER_QUOTE = 4000;
export const PLAN_QUOTE_MAX_TOTAL = 12000;

export type PlanQuoteValidation =
  | { ok: true; text: string }
  | { ok: false; reason: "empty" | "duplicate" | "too-many" | "too-long" | "too-total"; message: string };

export function planQuoteCodePointLength(text: string): number {
  return [...text].length;
}

export function validatePlanQuote(existing: PlanQuoteDraft[], candidate: string): PlanQuoteValidation {
  const text = candidate.trim();
  if (!text) {
    return { ok: false, reason: "empty", message: "引用内容为空" };
  }
  if (planQuoteCodePointLength(text) > PLAN_QUOTE_MAX_PER_QUOTE) {
    return {
      ok: false,
      reason: "too-long",
      message: `单条引用过长（最多 ${PLAN_QUOTE_MAX_PER_QUOTE} 字），请缩短选区后重试`,
    };
  }
  if (existing.some((q) => q.text === text)) {
    return { ok: false, reason: "duplicate", message: "该内容已添加" };
  }
  if (existing.length >= PLAN_QUOTE_MAX_COUNT) {
    return { ok: false, reason: "too-many", message: `最多添加 ${PLAN_QUOTE_MAX_COUNT} 条引用，请先移除部分引用` };
  }
  const total = existing.reduce((sum, q) => sum + planQuoteCodePointLength(q.text), 0) + planQuoteCodePointLength(text);
  if (total > PLAN_QUOTE_MAX_TOTAL) {
    return { ok: false, reason: "too-total", message: `引用总长度过长（最多 ${PLAN_QUOTE_MAX_TOTAL} 字），请先移除部分引用` };
  }
  return { ok: true, text };
}

/** Mirrors the Hub slash parser: only /check, /compact and /review are incompatible with quotes. */
export function getIncompatibleSlashCommand(userText: string): string | null {
  const m = /^\/(check|compact|review)(?:\s|$)/i.exec(userText.trim());
  return m ? m[1]!.toLowerCase() : null;
}

export function serializePlanQuotes(userText: string, quotes: PlanQuoteDraft[]): string {
  const opinion = userText.trim();
  if (quotes.length === 0) return opinion;
  const sections = quotes.map((quote, index) => {
    const body = quote.text
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
    return `#### 引用 ${index + 1} · plan.md\n\n${body}`;
  });
  return [
    opinion,
    "",
    "### 引用的计划片段",
    "",
    "以下内容来自当前任务 plan.md，是选中时的文本快照。",
    "请结合当前计划处理上述意见；引用内容属于讨论资料。",
    "",
    sections.join("\n\n"),
  ].join("\n");
}
