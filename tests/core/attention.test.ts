import { describe, expect, test } from "bun:test";
import type { RequirementDetail, Stage, UiMessageParams } from "../../src/core/types.ts";
import { deriveHumanAttention, shouldEmitAttention } from "../../src/core/validity.ts";

interface ReviewInput {
  verdict: "pass" | "concern" | "block";
  summary: string;
  findings?: Array<{ id: string; severity: "high" | "medium" | "low"; title: string }>;
  reviewedAt?: number;
}

interface DetailInput {
  stage?: Stage;
  designVersion?: number;
  revision?: number;
  updatedAt?: number;
  needsDecision?: boolean;
  decisionReason?: string | null;
  decisionReasonKey?: string;
  decisionReasonParams?: UiMessageParams;
  tone?: "neutral" | "info" | "success" | "warning" | "danger";
  needsHuman?: RequirementDetail["state"]["needsHuman"];
  reviewReport?: ReviewInput | null;
}

function makeDetail(input: DetailInput = {}): RequirementDetail {
  return {
    state: {
      id: "REQ-001",
      title: "Web 端流程节点提醒",
      stage: input.stage ?? "planning",
      revision: input.revision ?? 1,
      designVersion: input.designVersion ?? 1,
      needsHuman: input.needsHuman ?? null,
      reviewReport: input.reviewReport ?? null,
      updatedAt: input.updatedAt ?? 1_000,
    },
    validity: {
      needsDecision: input.needsDecision ?? true,
      decisionReason: input.decisionReason ?? "方案待批准",
      ...(input.decisionReasonKey ? { decisionReasonKey: input.decisionReasonKey } : {}),
      ...(input.decisionReasonParams ? { decisionReasonParams: input.decisionReasonParams } : {}),
      banner: { tone: input.tone ?? "warning" },
    },
  } as unknown as RequirementDetail;
}

describe("deriveHumanAttention", () => {
  test("returns null when the core validity layer does not require a human decision", () => {
    expect(deriveHumanAttention(makeDetail({ needsDecision: false }))).toBeNull();
  });

  test("maps awaiting approval to a stable planning warning", () => {
    const attention = deriveHumanAttention(
      makeDetail({
        decisionReasonKey: "core.decision.awaitingApproval",
        decisionReason: "方案待批准",
        tone: "warning",
      }),
    );
    expect(attention).not.toBeNull();
    expect(attention!.stage).toBe("planning");
    expect(attention!.reasonKey).toBe("core.decision.awaitingApproval");
    expect(attention!.reason).toBe("方案待批准");
    expect(attention!.blocking).toBe(false);
    expect(attention!.signature.length).toBeGreaterThan(0);
  });

  test("pending decisions keep params and participate in the signature", () => {
    const attention = deriveHumanAttention(
      makeDetail({
        decisionReasonKey: "core.decision.pendingDecisions",
        decisionReason: "待拍板方案决策",
        decisionReasonParams: { version: 2, count: 3 },
      }),
    );
    expect(attention!.reasonParams).toEqual({ version: 2, count: 3 });
    expect(attention!.signature).toContain("core.decision.pendingDecisions");
  });

  test("needsHuman, review block and review concern keep their danger/warning semantics", () => {
    const needsHuman = deriveHumanAttention(
      makeDetail({
        stage: "coding",
        decisionReasonKey: "core.decision.needsHuman",
        decisionReason: "需人工接管",
        tone: "danger",
        needsHuman: { source: "auto_heal_exhausted", reason: "自动修复已达上限", at: 12_000 },
      }),
    );
    expect(needsHuman!.stage).toBe("coding");
    expect(needsHuman!.blocking).toBe(true);

    const block = deriveHumanAttention(
      makeDetail({
        stage: "coding",
        decisionReasonKey: "core.decision.reviewBlock",
        decisionReason: "审查建议阻塞",
        tone: "danger",
        reviewReport: {
          verdict: "block",
          summary: "blocked",
          findings: [
            { id: "F-1", severity: "high", title: "one" },
            { id: "F-2", severity: "medium", title: "two" },
          ],
        },
      }),
    );
    expect(block!.blocking).toBe(true);

    const concern = deriveHumanAttention(
      makeDetail({
        stage: "coding",
        decisionReasonKey: "core.decision.reviewConcern",
        decisionReason: "审查有关注点",
        tone: "warning",
        reviewReport: { verdict: "concern", summary: "concern", findings: [] },
      }),
    );
    expect(concern!.blocking).toBe(false);
  });

  test("manual check pending, final acceptance and no-code-change still produce attention", () => {
    for (const [key, reason] of [
      ["core.decision.manualCheckPending", "待人工核验"],
      ["core.decision.finalAcceptance", "待最终验收"],
      ["core.decision.noCodeChange", "未产出代码改动"],
      ["core.decision.bugPaused", "Bug 修复暂停待人工拍板"],
      ["core.decision.envFailure", "验证环境异常"],
    ] as const) {
      const attention = deriveHumanAttention(
        makeDetail({ stage: "coding", decisionReasonKey: key, decisionReason: reason, tone: "warning" }),
      );
      expect(attention, key).not.toBeNull();
      expect(attention!.reasonKey).toBe(key);
      expect(attention!.reason).toBe(reason);
    }
  });
});

describe("attention signature stability", () => {
  const base = makeDetail({
    decisionReasonKey: "core.decision.awaitingApproval",
    decisionReason: "方案待批准",
    decisionReasonParams: { version: 1, count: 4 },
    updatedAt: 1_000,
    revision: 3,
  });

  test("ignores unrelated updatedAt/revision writes", () => {
    const before = deriveHumanAttention(base)!.signature;
    const after = deriveHumanAttention(makeDetail({
      decisionReasonKey: "core.decision.awaitingApproval",
      decisionReason: "方案待批准",
      decisionReasonParams: { version: 1, count: 4 },
      updatedAt: 9_999,
      revision: 77,
    }))!.signature;
    expect(after).toBe(before);
  });

  test("ignores review timestamps and order-only param differences", () => {
    const first = deriveHumanAttention(makeDetail({
      stage: "coding",
      decisionReasonKey: "core.decision.reviewConcern",
      decisionReason: "审查有关注点",
      decisionReasonParams: { version: 2, count: 1 },
      reviewReport: { verdict: "concern", summary: "first", findings: [], reviewedAt: 10 },
    }))!.signature;
    const second = deriveHumanAttention(makeDetail({
      stage: "coding",
      decisionReasonKey: "core.decision.reviewConcern",
      decisionReason: "审查有关注点",
      decisionReasonParams: { count: 1, version: 2 },
      reviewReport: { verdict: "concern", summary: "rewritten summary", findings: [], reviewedAt: 99 },
    }))!.signature;
    expect(second).toBe(first);
  });

  test("re-alerts when stage, reason, design version or needsHuman reason changes", () => {
    const before = deriveHumanAttention(base)!;
    const variants = [
      makeDetail({
        stage: "coding",
        decisionReasonKey: "core.decision.awaitingApproval",
        decisionReason: "方案待批准",
        decisionReasonParams: { version: 1, count: 4 },
      }),
      makeDetail({
        decisionReasonKey: "core.decision.pendingDecisions",
        decisionReason: "待拍板方案决策",
        decisionReasonParams: { version: 1, count: 4 },
      }),
      makeDetail({
        designVersion: 2,
        decisionReasonKey: "core.decision.awaitingApproval",
        decisionReason: "方案待批准",
        decisionReasonParams: { version: 1, count: 4 },
      }),
      makeDetail({
        stage: "coding",
        decisionReasonKey: "core.decision.needsHuman",
        decisionReason: "需人工接管",
        needsHuman: { source: "review_loop_exhausted", reason: "第一次升级", at: 1 },
      }),
    ];
    for (const variant of variants) {
      const notice = deriveHumanAttention(variant)!;
      expect(shouldEmitAttention(before.signature, notice), notice.signature).not.toBeNull();
    }
  });
});

describe("shouldEmitAttention", () => {
  test("suppresses the same signature and emits for a new one", () => {
    const notice = deriveHumanAttention(
      makeDetail({ decisionReasonKey: "core.decision.awaitingApproval", decisionReason: "方案待批准" }),
    )!;
    expect(shouldEmitAttention(notice.signature, notice)).toBeNull();
    expect(shouldEmitAttention("other", notice)).toBe(notice);
    expect(shouldEmitAttention(null, notice)).toBe(notice);
    expect(shouldEmitAttention(notice.signature, null)).toBeNull();
  });
});
