import { describe, expect, test } from "bun:test";
import type { AgentRunRecord, HumanAttention, RequirementDetail, Stage } from "../../src/core/types.ts";
import { deriveHumanAttention, shouldEmitAttention } from "../../src/core/validity.ts";
import type { RunExecutorEvent } from "../../src/hub/executor/types.ts";
import type { ActiveJob, ExecutorHost, StartRunInput } from "../../src/hub/executor/types.ts";
import {
  continueWithAttentionFallback,
  emitAttentionIfNeeded,
  resolveChainStartSignature,
} from "../../src/hub/executor/attention.ts";
import { continueRequirementRun } from "../../src/hub/executor/requirement_continuation.ts";
import type { ModelTarget } from "../../src/hub/types.ts";

interface DetailInput {
  stage?: Stage;
  title?: string;
  needsDecision?: boolean;
  decisionReason?: string | null;
  decisionReasonKey?: string;
  tone?: "warning" | "danger" | "success" | "info" | "neutral";
  needsHuman?: RequirementDetail["state"]["needsHuman"];
  reviewReport?: {
    verdict: "pass" | "concern" | "block";
    summary: string;
    findings?: Array<{ id: string; severity: "high" | "medium" | "low"; title: string }>;
  } | null;
}

function makeDetail(input: DetailInput = {}): RequirementDetail {
  return {
    state: {
      id: "REQ-038",
      title: input.title ?? "Web 端流程节点提醒",
      stage: input.stage ?? "coding",
      designVersion: 1,
      needsHuman: input.needsHuman ?? null,
      reviewReport: input.reviewReport ?? null,
      updatedAt: 1_000,
    },
    validity: {
      needsDecision: input.needsDecision ?? true,
      decisionReason: input.decisionReason ?? "需人工接管",
      decisionReasonKey: input.decisionReasonKey ?? "core.decision.needsHuman",
      banner: { tone: input.tone ?? "danger" },
    },
  } as unknown as RequirementDetail;
}

const target = { harness: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" } as ModelTarget;

interface FakeHost {
  host: ExecutorHost;
  starts: StartRunInput[];
  events: RunExecutorEvent[];
  setActiveRuns(runs: Array<{ requirementId: string; action: string }>): void;
}

function makeHost(options: { rejectStart?: boolean } = {}): FakeHost {
  const starts: StartRunInput[] = [];
  const events: RunExecutorEvent[] = [];
  let activeRuns: Array<{ requirementId: string; action: string }> = [];
  const host = {
    getActiveRuns: () => activeRuns,
    startRun: async (input: StartRunInput) => {
      starts.push(input);
      if (options.rejectStart) throw new Error("spawn failed");
      return {} as { run: AgentRunRecord; detail: RequirementDetail; target: ModelTarget };
    },
    emit: (event: RunExecutorEvent) => events.push(event),
    resolveProjectRouting: () => ({ autoHeal: true, autoReview: true }),
    getHarnesses: async () => [],
  } as unknown as ExecutorHost;
  return {
    host,
    starts,
    events,
    setActiveRuns: (runs) => {
      activeRuns = runs;
    },
  };
}

const baseInput: StartRunInput = {
  root: "/repo/workbench",
  requirementId: "REQ-038",
  action: "design",
  harness: "codex",
  model: "gpt-6.1-sol",
};

function buildJob(attentionBeforeSignature: string | null): ActiveJob {
  return {
    attentionBeforeSignature,
    cancelled: false,
    timedOut: false,
  } as unknown as ActiveJob;
}

async function runContinuation(
  host: ExecutorHost,
  job: ActiveJob,
  overrides: Record<string, unknown> = {},
) {
  return continueRequirementRun({
    host,
    input: baseInput,
    base: "/repo/workbench",
    id: "REQ-038",
    runId: "RUN-1",
    target,
    job,
    tier: "standard",
    isAskTrack: false,
    poolInfo: {} as never,
    shouldFallbackFromRpc: false,
    shouldRetryPlainText: false,
    sessionExpired: false,
    canRescueReviewFormat: false,
    nativeSessionId: undefined,
    bugPausedReason: null,
    postRunDetail: null,
    snap: null,
    unrelatedTimeoutFiles: undefined,
    autoHealPending: false,
    status: "succeeded",
    isDesignReview: false,
    parsedReview: null,
    readyForReview: false,
    noCodeChange: false,
    modelUnavailable: false,
    rateLimited: false,
    reviewParseFailed: false,
    ...overrides,
  });
}

describe("continuation start confirmation", () => {
  test("returns chainContinues=true only after startRun resolves", async () => {
    const fake = makeHost();
    const result = await runContinuation(fake.host, buildJob("S0"), {
      shouldRetryPlainText: true,
    });
    expect(result).toEqual({ chainContinues: true });
    expect(fake.starts).toHaveLength(1);
    expect(fake.starts[0]!.attentionChainStartSignature).toBe("S0");
    expect(fake.events).toHaveLength(0);
  });

  test("startRun rejection is not mistaken for a handoff", async () => {
    const fake = makeHost({ rejectStart: true });
    const result = await runContinuation(fake.host, buildJob("S0"), {
      shouldFallbackFromRpc: true,
    });
    expect(result).toEqual({ chainContinues: false });
    expect(fake.starts).toHaveLength(1);
  });

  test("failed start lets the current round re-read state and emit once when nobody takes over", async () => {
    const fake = makeHost({ rejectStart: true });
    const result = await runContinuation(fake.host, buildJob("S0"), {
      shouldRetryPlainText: true,
    });
    expect(result.chainContinues).toBe(false);

    const detail = makeDetail({
      stage: "coding",
      decisionReason: "模型额度不足，请人工接管",
      decisionReasonKey: "core.decision.envFailure",
      tone: "danger",
      needsHuman: { source: "env_failure", reason: "所有备援池耗尽", at: 5_000 },
    });
    expect(
      await emitAttentionIfNeeded(
        fake.host,
        {
          base: "/repo/workbench",
          id: "REQ-038",
          runId: "RUN-1",
          action: "implement",
          beforeSignature: "S0",
          currentCodeSnapshotHash: null,
        },
        { readDetail: () => detail },
      ),
    ).toBe(true);
    expect(fake.events.filter((event) => event.type === "requirement.attention")).toHaveLength(1);
  });
});

describe("continuation hub failure fallback", () => {
  test("treats a throwing continuation as unconfirmed and emits once when state still needs a human", async () => {
    const fake = makeHost();
    const detail = makeDetail({
      stage: "coding",
      decisionReason: "续跑中枢异常，请人工接管",
      decisionReasonKey: "core.decision.needsHuman",
      tone: "danger",
      needsHuman: { source: "env_failure", reason: "续跑判定异常", at: 6_000 },
    });
    const errors: unknown[] = [];

    const continuation = await continueWithAttentionFallback({
      continueRun: async () => {
        throw new Error("continuation hub exploded");
      },
      onContinuationError: (error) => errors.push(error),
      emitAttention: () =>
        emitAttentionIfNeeded(
          fake.host,
          {
            base: "/repo/workbench",
            id: "REQ-038",
            runId: "RUN-ERR",
            action: "implement",
            beforeSignature: "S0",
            currentCodeSnapshotHash: null,
          },
          { readDetail: () => detail },
        ),
    });

    expect(continuation).toEqual({ chainContinues: false });
    expect(errors).toHaveLength(1);
    expect(fake.events.filter((event) => event.type === "requirement.attention")).toHaveLength(1);
  });

  test("does not emit when another main run has already taken over the requirement", async () => {
    const fake = makeHost();
    fake.setActiveRuns([{ requirementId: "REQ-038", action: "review" }]);
    const detail = makeDetail();

    const continuation = await continueWithAttentionFallback({
      continueRun: async () => {
        throw new Error("continuation hub exploded");
      },
      emitAttention: () =>
        emitAttentionIfNeeded(
          fake.host,
          {
            base: "/repo/workbench",
            id: "REQ-038",
            runId: "RUN-ERR",
            action: "implement",
            beforeSignature: "S0",
            currentCodeSnapshotHash: null,
          },
          { readDetail: () => detail },
        ),
    });

    expect(continuation).toEqual({ chainContinues: false });
    expect(fake.events).toHaveLength(0);
  });

  test("does not emit when the continuation confirms a handoff", async () => {
    let emitted = 0;
    const continuation = await continueWithAttentionFallback({
      continueRun: async () => ({ chainContinues: true }),
      emitAttention: async () => {
        emitted += 1;
        return true;
      },
    });
    expect(continuation).toEqual({ chainContinues: true });
    expect(emitted).toBe(0);
  });
});

describe("attention emission", () => {
  test("emits once for a new signature after a converged chain", async () => {
    const fake = makeHost();
    const detail = makeDetail();
    const emitted = await emitAttentionIfNeeded(
      fake.host,
      {
        base: "/repo/workbench",
        id: "REQ-038",
        runId: "RUN-1",
        action: "implement",
        beforeSignature: "S0",
        currentCodeSnapshotHash: null,
      },
      { readDetail: () => detail },
    );
    expect(emitted).toBe(true);
    expect(fake.events).toHaveLength(1);
    const event = fake.events[0]!;
    expect(event.type).toBe("requirement.attention");
    expect(event.title).toBe("Web 端流程节点提醒");
    expect(event.attention?.signature).toBe(deriveHumanAttention(detail)!.signature);

    const duplicate = await emitAttentionIfNeeded(
      fake.host,
      {
        base: "/repo/workbench",
        id: "REQ-038",
        runId: "RUN-1",
        action: "implement",
        beforeSignature: event.attention!.signature,
        currentCodeSnapshotHash: null,
      },
      { readDetail: () => detail },
    );
    expect(duplicate).toBe(false);
    expect(fake.events).toHaveLength(1);
  });

  test("skips ask runs, missing attention, read failures and in-flight main runs", async () => {
    const fake = makeHost();
    const detail = makeDetail();
    const common = {
      base: "/repo/workbench",
      id: "REQ-038",
      runId: "RUN-1",
      beforeSignature: null,
      currentCodeSnapshotHash: null,
    };

    expect(await emitAttentionIfNeeded(fake.host, { ...common, action: "ask" }, { readDetail: () => detail })).toBe(false);
    expect(
      await emitAttentionIfNeeded(fake.host, { ...common, action: "implement" }, {
        readDetail: () => makeDetail({ needsDecision: false }),
      }),
    ).toBe(false);
    expect(
      await emitAttentionIfNeeded(fake.host, { ...common, action: "implement" }, {
        readDetail: () => {
          throw new Error("corrupt record");
        },
      }),
    ).toBe(false);

    fake.setActiveRuns([{ requirementId: "REQ-038", action: "review" }]);
    expect(await emitAttentionIfNeeded(fake.host, { ...common, action: "implement" }, { readDetail: () => detail })).toBe(false);
    expect(fake.events).toHaveLength(0);
  });
});

describe("cross-round chain signature inheritance", () => {
  test("design -> automatic review keeps the chain start and alerts only after convergence", async () => {
    const fake = makeHost();
    const chainStartDetail = makeDetail({
      stage: "planning",
      needsDecision: false,
      decisionReason: null,
    });
    const chainStartSignature = deriveHumanAttention(chainStartDetail)?.signature ?? null;
    expect(chainStartSignature).toBeNull();

    const roundOne = await runContinuation(fake.host, buildJob(chainStartSignature), {
      shouldRetryPlainText: true,
    });
    expect(roundOne).toEqual({ chainContinues: true });
    expect(fake.starts[0]!.attentionChainStartSignature).toBeNull();

    const reviewStartDetail = makeDetail({
      stage: "planning",
      needsDecision: true,
      decisionReason: "方案待批准",
      decisionReasonKey: "core.decision.awaitingApproval",
      tone: "warning",
    });
    const inherited = resolveChainStartSignature(fake.starts[0]!, reviewStartDetail);
    expect(inherited).toBeNull();

    const roundTwo = await runContinuation(fake.host, buildJob(inherited));
    expect(roundTwo).toEqual({ chainContinues: false });

    const finalDetail = makeDetail({
      stage: "planning",
      needsDecision: true,
      decisionReason: "方案待批准",
      decisionReasonKey: "core.decision.awaitingApproval",
      tone: "warning",
    });
    expect(await emitAttentionIfNeeded(
      fake.host,
      {
        base: "/repo/workbench",
        id: "REQ-038",
        runId: "RUN-2",
        action: "review",
        beforeSignature: inherited,
        currentCodeSnapshotHash: null,
      },
      { readDetail: () => finalDetail },
    )).toBe(true);

    // If the second round used its own local signature, the unchanged state would be suppressed.
    const localSignature = deriveHumanAttention(reviewStartDetail)!.signature;
    expect(localSignature).toBe(deriveHumanAttention(finalDetail)!.signature);
    expect(shouldEmitAttention(localSignature, deriveHumanAttention(finalDetail))).toBeNull();
  });

  test("implement -> review -> fix -> re-review converges with one alert carrying S0", async () => {
    const fake = makeHost();
    const chainStartDetail = makeDetail({ stage: "coding", needsDecision: false, decisionReason: null });
    const chainStartSignature = deriveHumanAttention(chainStartDetail)?.signature ?? null;

    let chainSignature = chainStartSignature;
    let dispatchedRounds = 0;
    for (const action of ["review", "fix", "review"] as const) {
      const result = await runContinuation(fake.host, buildJob(chainSignature), {
        shouldRetryPlainText: true,
        input: { ...baseInput, action },
      });
      expect(result).toEqual({ chainContinues: true });
      expect(fake.starts[dispatchedRounds]!.attentionChainStartSignature).toBe(chainStartSignature);
      chainSignature = resolveChainStartSignature(
        fake.starts[dispatchedRounds]!,
        makeDetail({ stage: "coding", needsDecision: false, decisionReason: null }),
      );
      expect(chainSignature).toBe(chainStartSignature);
      dispatchedRounds += 1;
    }

    const finalRound = await runContinuation(fake.host, buildJob(chainSignature), {
      input: { ...baseInput, action: "review" },
    });
    expect(finalRound).toEqual({ chainContinues: false });

    const finalDetail = makeDetail({
      stage: "coding",
      decisionReason: "需人工接管",
      decisionReasonKey: "core.decision.needsHuman",
      tone: "danger",
      needsHuman: { source: "review_loop_exhausted", reason: "复审仍为 block", at: 2_000 },
      reviewReport: {
        verdict: "block",
        summary: "still blocked",
        findings: [{ id: "F-1", severity: "high", title: "blocked" }],
      },
    });
    const emitted = await emitAttentionIfNeeded(
      fake.host,
      {
        base: "/repo/workbench",
        id: "REQ-038",
        runId: "RUN-final",
        action: "review",
        beforeSignature: chainSignature,
        currentCodeSnapshotHash: null,
      },
      { readDetail: () => finalDetail },
    );
    expect(emitted).toBe(true);
    const attentionEvents = fake.events.filter((event) => event.type === "requirement.attention");
    expect(attentionEvents).toHaveLength(1);
    const attention = attentionEvents[0]!.attention as HumanAttention;
    expect(attention.reasonKey).toBe("core.decision.needsHuman");
    expect(attention.blocking).toBe(true);
  });

  test("inherited null is kept instead of re-deriving a local signature", () => {
    const detailNeedingAttention = makeDetail();
    const inherited = resolveChainStartSignature({ attentionChainStartSignature: null }, detailNeedingAttention);
    expect(inherited).toBeNull();
    expect(resolveChainStartSignature({}, detailNeedingAttention)).toBe(
      deriveHumanAttention(detailNeedingAttention)!.signature,
    );
  });
});
