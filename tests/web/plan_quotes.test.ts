import { describe, expect, test } from "bun:test";
import {
  getIncompatibleSlashCommand,
  planQuoteCodePointLength,
  serializePlanQuotes,
  validatePlanQuote,
} from "../../src/web/lib/planQuotes.ts";
import { useDraftStore, type PlanQuoteDraft } from "../../src/web/stores/draftStore.ts";

function quote(id: string, text: string): PlanQuoteDraft {
  return { id, text };
}

describe("plan quote helpers", () => {
  test("serializes user opinion first, then plan quotes as blockquotes", () => {
    const out = serializePlanQuotes("这里改用事件通知", [
      quote("1", "后台每 5 秒轮询一次任务状态"),
      quote("2", "第一行\n\n第三行"),
    ]);
    expect(out.startsWith("这里改用事件通知\n\n### 引用的计划片段")).toBe(true);
    expect(out).toContain("以下内容来自当前任务 plan.md，是选中时的文本快照。");
    expect(out).toContain("#### 引用 1 · plan.md\n\n> 后台每 5 秒轮询一次任务状态");
    expect(out).toContain("#### 引用 2 · plan.md\n\n> 第一行\n>\n> 第三行");
    // /plan stays at the very front so the Hub slash parser still recognizes it.
    const planOut = serializePlanQuotes("/plan 请更新方案", [quote("1", "x")]);
    expect(planOut.startsWith("/plan 请更新方案\n\n### 引用的计划片段")).toBe(true);
  });

  test("returns the opinion unchanged when there are no quotes", () => {
    expect(serializePlanQuotes("  你好  ", [])).toBe("你好");
  });

  test("counts Unicode code points, not UTF-16 units, for limits", () => {
    expect(planQuoteCodePointLength("😀😀a")).toBe(3);
    const tooLong = validatePlanQuote([], "😀".repeat(4001));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.reason).toBe("too-long");
    expect(validatePlanQuote([], "😀".repeat(4000)).ok).toBe(true);
  });

  test("rejects empty, duplicate, too-many and too-total quotes without truncating", () => {
    expect(validatePlanQuote([], "   ".repeat(10)).ok).toBe(false);
    const dup = validatePlanQuote([quote("1", "abc")], "  abc  ");
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.reason).toBe("duplicate");
      expect(dup.message).toBe("该内容已添加");
    }
    const five = [1, 2, 3, 4, 5].map((i) => quote(String(i), `q${i}`));
    const tooMany = validatePlanQuote(five, "q6");
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.reason).toBe("too-many");

    const threeLong = [1, 2, 3].map((i) => quote(String(i), "x".repeat(4000)));
    const tooTotal = validatePlanQuote(threeLong, "y".repeat(4000));
    expect(tooTotal.ok).toBe(false);
    if (!tooTotal.ok) expect(tooTotal.reason).toBe("too-total");
  });

  test("flags only /check, /compact and /review as incompatible with quotes", () => {
    expect(getIncompatibleSlashCommand("/check")).toBe("check");
    expect(getIncompatibleSlashCommand("/compact 现在")).toBe("compact");
    expect(getIncompatibleSlashCommand("/REVIEW")).toBe("review");
    expect(getIncompatibleSlashCommand("/plan 更新方案")).toBeNull();
    expect(getIncompatibleSlashCommand("/checkfoo")).toBeNull();
    expect(getIncompatibleSlashCommand("普通消息 /check")).toBeNull();
  });
});

describe("plan quote draft store", () => {
  test("adds, dedupes and removes quotes per draft key", () => {
    const store = useDraftStore.getState();
    const key = `test-quotes-${Date.now()}-add`;
    const first = store.addPlanQuote(key, "  第一段引用  ");
    expect(first.ok).toBe(true);
    expect(useDraftStore.getState().getDraft(key).planQuotes[0]?.text).toBe("第一段引用");

    const dup = store.addPlanQuote(key, "第一段引用");
    expect(dup.ok).toBe(false);

    const second = store.addPlanQuote(key, "第二段引用");
    expect(second.ok).toBe(true);
    expect(useDraftStore.getState().getDraft(key).planQuotes).toHaveLength(2);

    const firstId = useDraftStore.getState().getDraft(key).planQuotes[0]!.id;
    useDraftStore.getState().removePlanQuote(key, firstId);
    expect(useDraftStore.getState().getDraft(key).planQuotes.map((q) => q.text)).toEqual(["第二段引用"]);
  });

  test("clearAfterSend with a snapshot preserves content added while the send was in flight", () => {
    const store = useDraftStore.getState();
    const key = `test-quotes-${Date.now()}-clear`;
    store.patchDraft(key, { text: "发送这条", skillName: "demo" });
    expect(store.addPlanQuote(key, "提交的引用").ok).toBe(true);
    const submittedQuoteId = useDraftStore.getState().getDraft(key).planQuotes[0]!.id;
    const snapshot = {
      text: "发送这条",
      attachmentIds: [] as string[],
      mentions: [],
      planQuoteIds: [submittedQuoteId],
      skillName: "demo",
    };

    // While the request is in flight the user keeps typing and adds a new quote.
    store.patchDraft(key, { text: "发送这条\n后补的意见" });
    expect(store.addPlanQuote(key, "在途新增引用").ok).toBe(true);

    store.clearAfterSend(key, snapshot);
    const draft = useDraftStore.getState().getDraft(key);
    expect(draft.text).toBe("发送这条\n后补的意见");
    expect(draft.skillName).toBeNull();
    expect(draft.planQuotes.map((q) => q.text)).toEqual(["在途新增引用"]);
  });
});
