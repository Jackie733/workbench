import { setRequirementNeedsHuman } from "../../core/engine.ts";
import { WorkbenchError } from "../../core/errors.ts";
import type { observeGitSnapshot } from "../../core/git.ts";
import { resolveCodeRoot } from "../../core/sandbox.ts";
import type { AgentRunRecord, DesignReviewReport, RequirementDetail } from "../../core/types.ts";
import { assessDiffRiskForReview } from "../context_pack.ts";
import type { parseReviewOutput } from "../post_run.ts";
import { resolveQuotaPool } from "../pricing.ts";
import {
  estimateRequirementComplexity,
  resolveCascadeTarget,
  resolveEffectiveSpeedConfig,
  resolveRouteCandidates,
} from "../routing.ts";
import { isModelCoolingDown } from "../telemetry.ts";
import type { HarnessInfo, ModelTarget } from "../types.ts";
import { checkAutoLoopBudget } from "./helpers.ts";
import { MAX_AUTO_FALLBACK_ATTEMPTS, MAX_AUTO_HEAL_ATTEMPTS, type ActiveJob, type ExecutorHost, type StartRunInput } from "./types.ts";

export interface RequirementContinuationResult {
  /** true means a follow-up automatic run was dispatched, or another main run is already in flight. */
  chainContinues: boolean;
}

function buildDesignReviseMessage(report: DesignReviewReport): string {
  const lines: string[] = [
    `请结合独立异构方案评审（${report.reviewerHarness}/${report.reviewerModel} · ${report.verdict}）的阻塞意见修订技术方案：`,
    `核心结论：${report.summary}`,
  ];
  if (report.findings && report.findings.length > 0) {
    lines.push("", "待修订方案要点：");
    for (const f of report.findings.slice(0, 12)) {
      lines.push(`- [${f.severity}] ${f.id} ${f.title}${f.detail ? `：${f.detail}` : ""}`);
      if (f.suggestion) lines.push(`  建议：${f.suggestion}`);
    }
  }
  return lines.join("\n").slice(0, 1950);
}

export async function continueRequirementRun({
  host, input, base, id, runId, target, job, tier, isAskTrack, poolInfo,
  shouldFallbackFromRpc, shouldRetryPlainText, sessionExpired, canRescueReviewFormat, nativeSessionId,
  bugPausedReason, postRunDetail, snap, unrelatedTimeoutFiles, autoHealPending, status,
  isDesignReview, parsedReview, readyForReview, noCodeChange, modelUnavailable, rateLimited, reviewParseFailed,
}: Readonly<{
  host: ExecutorHost;
  input: StartRunInput;
  base: string;
  id: string;
  runId: string;
  target: ModelTarget;
  job: ActiveJob;
  tier: RequirementDetail["state"]["tier"];
  isAskTrack: boolean;
  poolInfo: ReturnType<typeof resolveQuotaPool>;
  shouldFallbackFromRpc: boolean;
  shouldRetryPlainText: boolean;
  sessionExpired: boolean;
  canRescueReviewFormat: boolean;
  nativeSessionId: string | undefined;
  bugPausedReason: string | null;
  postRunDetail: RequirementDetail | null;
  snap: Awaited<ReturnType<typeof observeGitSnapshot>>;
  unrelatedTimeoutFiles: string[] | undefined;
  autoHealPending: boolean;
  status: AgentRunRecord["status"];
  isDesignReview: boolean;
  parsedReview: ReturnType<typeof parseReviewOutput>;
  readyForReview: boolean;
  noCodeChange: boolean;
  modelUnavailable: boolean;
  rateLimited: boolean;
  reviewParseFailed: boolean;
}>): Promise<RequirementContinuationResult> {
  const alreadyRunning = () =>
    host.getActiveRuns(base).some((r) => r.requirementId === id && (r.action === "ask") === isAskTrack);

  const dispatchContinuation = async (next: StartRunInput): Promise<"started" | "paused" | "rejected"> => {
    try {
      await host.startRun({
        ...next,
        attentionChainStartSignature: job.attentionBeforeSignature ?? null,
      });
      return "started";
    } catch (error) {
      if (error instanceof WorkbenchError && error.code === "corrupt_record") return "paused";
      console.warn(`[workbench] 自动续跑启动失败 ${id}/${runId}:`, error);
      return "rejected";
    }
  };

  if (shouldFallbackFromRpc && !alreadyRunning()) {
    const dispatched = await dispatchContinuation({
      ...input,
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      disableRpcStdio: true,
      isInternalRetry: true,
    });
    if (dispatched === "paused") return { chainContinues: alreadyRunning() };
    if (dispatched === "started") return { chainContinues: true };
  }

  if (shouldRetryPlainText && !alreadyRunning()) {
    const dispatched = await dispatchContinuation({
      ...input,
      harness: target.harness,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      forcePlainText: true,
      isInternalRetry: true,
    });
    if (dispatched === "paused") return { chainContinues: alreadyRunning() };
    if (dispatched === "started") return { chainContinues: true };
  }

  if (sessionExpired && !alreadyRunning()) {
    const dispatched = await dispatchContinuation({
      ...input,
      forceFreshSession: true,
      isInternalRetry: true,
    });
    if (dispatched === "paused") return { chainContinues: alreadyRunning() };
    if (dispatched === "started") return { chainContinues: true };
  }

  if (canRescueReviewFormat && nativeSessionId && !alreadyRunning()) {
    const dispatched = await dispatchContinuation({
      root: base,
      requirementId: id,
      action: "review",
      isAutoReview: input.isAutoReview,
      ...(input.reviewFixCycle !== undefined ? { reviewFixCycle: input.reviewFixCycle } : {}),
      ...(input.designReviseCycle !== undefined ? { designReviseCycle: input.designReviseCycle } : {}),
      ...(input.dispatchReasonOverride ? { dispatchReasonOverride: input.dispatchReasonOverride } : {}),
      reviewFormatRescue: {
        sessionId: nativeSessionId,
        harness: target.harness,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
      },
    });
    if (dispatched === "paused") return { chainContinues: alreadyRunning() };
    if (dispatched === "started") return { chainContinues: true };
  }

  if (bugPausedReason && postRunDetail?.state.kind === "bug" && postRunDetail.state.stage === "coding") {
    await setRequirementNeedsHuman(
      base,
      id,
      { source: "bug_pause", reason: bugPausedReason, at: Date.now() },
      snap?.fingerprint ?? null,
    ).catch(() => null);
    host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
    return { chainContinues: alreadyRunning() };
  }

  if (unrelatedTimeoutFiles && unrelatedTimeoutFiles.length > 0 && postRunDetail?.state.stage === "coding") {
    await setRequirementNeedsHuman(
      base,
      id,
      {
        source: "env_failure",
        reason: `全量验证仅在无关测试文件发生超时波动（${unrelatedTimeoutFiles.join("、")}），已跳过自动修复以避免越界修改，请核查环境或重跑验证`,
        at: Date.now(),
      },
      snap?.fingerprint ?? null,
    ).catch(() => null);
    host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
    return { chainContinues: alreadyRunning() };
  }

  const isHarnessRunnable = (hId: string, availHarnesses: HarnessInfo[]): boolean =>
    availHarnesses.some((h) => h.id === hId && h.installed) || Boolean(host.commandBuilder);

  // Deterministic Auto-Heal: strictly stays within the current tier (never silently escalates to SOTA).
  // Anti-Loop (WB-16): 1st fix resumes native session; 2nd fix forces fresh_handoff to break fixation.
  // During a review `block` remediation cycle (WB-14), cap test-failure rescue to at most 1 attempt.
  const healAttempt = input.autoHealAttempt ?? 0;
  const reviewFixCycle = input.reviewFixCycle ?? 0;
  const maxHealAttempts = reviewFixCycle > 0 ? 1 : MAX_AUTO_HEAL_ATTEMPTS;
  if (autoHealPending && healAttempt < maxHealAttempts) {
    const budgetCheck = postRunDetail ? checkAutoLoopBudget(postRunDetail) : { exceeded: false };
    if (budgetCheck.exceeded && postRunDetail?.state.stage === "coding") {
      await setRequirementNeedsHuman(
        base,
        id,
        {
          source: reviewFixCycle > 0 ? "review_loop_exhausted" : "auto_heal_exhausted",
          reason: budgetCheck.reason ?? "自动闭环已达预算上限，请人工接管",
          at: Date.now(),
        },
        snap?.fingerprint ?? null,
      ).catch(() => null);
      host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
      return { chainContinues: alreadyRunning() };
    }
    try {
      const latestRouting = host.resolveProjectRouting(base);
      if (latestRouting.autoHeal !== false && !alreadyRunning()) {
        const nextHealAttempt = healAttempt + 1;
        const dispatched = await dispatchContinuation({
          root: base,
          requirementId: id,
          action: "fix",
          autoHealAttempt: nextHealAttempt,
          ...(reviewFixCycle > 0 ? { reviewFixCycle } : {}),
          ...(nextHealAttempt >= 2 ? { forceFreshSession: true } : {}),
        });
        if (dispatched === "paused") return { chainContinues: alreadyRunning() };
        if (dispatched === "started") return { chainContinues: true };
      }
    } catch {
      // Ignore routing errors on auto-heal.
    }
  } else if (autoHealPending && healAttempt >= maxHealAttempts && postRunDetail?.state.stage === "coding") {
    // WB-19 / FLOW §3.1: explicitly escalate to `needs_human` once auto-heal or review-fix rescue budget is exhausted.
    const blockersSummary = postRunDetail.validity.acceptanceGate.blockers.slice(0, 3).join("；");
    const reason =
      reviewFixCycle > 0
        ? `审查阻断修复后的验证抢救已达上限（1 次）仍未通过${blockersSummary ? `：${blockersSummary}` : ""}`
        : `自动自愈已达上限（${maxHealAttempts} 次）仍未通过验证${blockersSummary ? `：${blockersSummary}` : ""}`;
    await setRequirementNeedsHuman(
      base,
      id,
      {
        source: reviewFixCycle > 0 ? "review_loop_exhausted" : "auto_heal_exhausted",
        reason,
        at: Date.now(),
      },
      snap?.fingerprint ?? null,
    ).catch(() => null);
    host.emit({
      type: "workbench.updated",
      root: base,
      requirementId: id,
      runId,
      at: Date.now(),
    });
  }

  // WB-22 / FLOW §1.3: SOTA tier automatically triggers 1 independent heterogeneous design review after design submission.
  if (
    status === "succeeded" &&
    input.action === "design" &&
    !(input.designReviseCycle && input.designReviseCycle >= 1) &&
    postRunDetail &&
    postRunDetail.state.stage === "planning" &&
    postRunDetail.state.tier === "sota" &&
    postRunDetail.state.designHash !== "" &&
    !postRunDetail.state.lastFeedback &&
    postRunDetail.validity.designReviewValidity?.effectiveState !== "current"
  ) {
    try {
      const availHarnesses = await host.getHarnesses(false);
      const latestRouting = host.resolveProjectRouting(base);
      if (latestRouting.autoReview !== false && !alreadyRunning()) {
        const reviewCandidates = resolveRouteCandidates(latestRouting, availHarnesses, "review", tier).filter((c) =>
          isHarnessRunnable(c.harness, availHarnesses),
        );
        const reviewTarget =
          reviewCandidates.find((c) => c.harness !== target.harness) ?? reviewCandidates[0];
        if (reviewTarget) {
          const dispatched = await dispatchContinuation({
            root: base,
            requirementId: id,
            action: "review",
            harness: reviewTarget.harness,
            model: reviewTarget.model,
            ...(reviewTarget.reasoningEffort ? { reasoningEffort: reviewTarget.reasoningEffort } : {}),
            isAutoReview: true,
            designReviseCycle: 0,
            dispatchReasonOverride: "auto_design_review",
          });
          if (dispatched === "paused") return { chainContinues: alreadyRunning() };
          if (dispatched === "started") return { chainContinues: true };
        }
      }
    } catch {
      // Ignore routing errors on auto design review.
    }
  }

  // WB-25 / FLOW §1.3: Capped 1-round `block` auto-convergence for heterogeneous design reviews.
  // Stays strictly on the requirement's current tier, never loops, and never blocks human direct approval.
  const designReviseCycle = input.designReviseCycle ?? 0;
  if (
    status === "succeeded" &&
    input.action === "review" &&
    isDesignReview &&
    parsedReview?.verdict === "block" &&
    designReviseCycle < 1 &&
    postRunDetail &&
    postRunDetail.state.stage === "planning" &&
    postRunDetail.state.designHash !== "" &&
    postRunDetail.state.designReviewReport
  ) {
    const budgetCheck = checkAutoLoopBudget(postRunDetail);
    if (!budgetCheck.exceeded) {
      try {
        const latestRouting = host.resolveProjectRouting(base);
        if (latestRouting.autoHeal !== false && !alreadyRunning()) {
          const dispatched = await dispatchContinuation({
            root: base,
            requirementId: id,
            action: "design",
            message: buildDesignReviseMessage(postRunDetail.state.designReviewReport),
            designReviseCycle: 1,
            dispatchReasonOverride: "auto_design_revise",
          });
          if (dispatched === "paused") return { chainContinues: alreadyRunning() };
          if (dispatched === "started") return { chainContinues: true };
        }
      } catch {
        // Ignore routing errors on auto design revise.
      }
    }
  }

  // Capped 1-round `block` auto-remediation loop (WB-14 / FLOW §3.2):
  // Initial auto-review returning `block` -> 1 same-tier `fix` -> verify (max 1 rescue) -> 1 automatic re-review -> stop.
  // WB-22: design reviews (`isDesignReview`) NEVER auto-remediate or escalate to needs_human.
  if (
    status === "succeeded" &&
    input.action === "review" &&
    !isDesignReview &&
    input.isAutoReview === true &&
    parsedReview?.verdict === "block" &&
    reviewFixCycle < 1 &&
    postRunDetail &&
    postRunDetail.state.stage === "coding"
  ) {
    const budgetCheck = checkAutoLoopBudget(postRunDetail);
    if (budgetCheck.exceeded) {
      await setRequirementNeedsHuman(
        base,
        id,
        {
          source: "review_loop_exhausted",
          reason: budgetCheck.reason ?? "自动审查修复闭环已达预算上限，请人工接管",
          at: Date.now(),
        },
        snap?.fingerprint ?? null,
      ).catch(() => null);
      host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
      return { chainContinues: alreadyRunning() };
    }
    try {
      const latestRouting = host.resolveProjectRouting(base);
      if (latestRouting.autoReview !== false && latestRouting.autoHeal !== false && !alreadyRunning()) {
        const dispatched = await dispatchContinuation({
          root: base,
          requirementId: id,
          action: "fix",
          reviewFixCycle: 1,
          dispatchReasonOverride: "auto_review_fix",
        });
        if (dispatched === "paused") return { chainContinues: alreadyRunning() };
        if (dispatched === "started") return { chainContinues: true };
      }
    } catch {
      // Ignore routing errors on auto review fix.
    }
  } else if (
    status === "succeeded" &&
    input.action === "review" &&
    input.isAutoReview === true &&
    parsedReview &&
    parsedReview.verdict !== "pass" &&
    reviewFixCycle >= 1 &&
    postRunDetail &&
    postRunDetail.state.stage === "coding"
  ) {
    // WB-19: 1-round block remediation completed and re-review still did not pass -> escalate to `needs_human`.
    await setRequirementNeedsHuman(
      base,
      id,
      {
        source: "review_loop_exhausted",
        reason: `自动审查修复闭环（1 轮）后复审结论仍为 ${parsedReview.verdict}：${parsedReview.summary.slice(0, 240)}`,
        at: Date.now(),
      },
      snap?.fingerprint ?? null,
    ).catch(() => null);
    host.emit({
      type: "workbench.updated",
      root: base,
      requirementId: id,
      runId,
      at: Date.now(),
    });
  }

  // Automatic cross-model review (initial review once automated commands pass, or 1-shot re-review closing reviewFixCycle=1).
  // WB-21 / FLOW §3.2: auto-review runs for `plan_first` AND `kind: "bug"`, decoupled from regular `feature + fast_track`.
  if (
    status === "succeeded" &&
    (input.action === "implement" || input.action === "fix") &&
    readyForReview &&
    !noCodeChange &&
    postRunDetail &&
    (postRunDetail.state.track !== "fast_track" || postRunDetail.state.kind === "bug") &&
    postRunDetail.state.stage === "coding" &&
    postRunDetail.validity.approval.valid &&
    postRunDetail.validity.reviewValidity.effectiveState !== "current"
  ) {
    try {
      const availHarnesses = await host.getHarnesses(false);
      const latestRouting = host.resolveProjectRouting(base);
      const alreadyReviewedOnce = Boolean(
        postRunDetail.state.reviewReport &&
          postRunDetail.state.reviewReport.reviewedAt >= (postRunDetail.state.approval?.approvedAt ?? 0),
      );
      const isClosingReviewFixCycle = reviewFixCycle === 1;
      if (latestRouting.autoReview !== false && (!alreadyReviewedOnce || isClosingReviewFixCycle)) {
        const speedCfg = resolveEffectiveSpeedConfig(latestRouting);
        const codeRootForReview = resolveCodeRoot(base, id);
        const diffRisk = !isClosingReviewFixCycle
          ? await assessDiffRiskForReview(codeRootForReview, postRunDetail, {
              allowSkip: speedCfg.smartReviewSkip,
            }).catch(() => null)
          : null;

        // L3 Turbo Smart Review Skip: skip expensive automatic review on tiny, low-risk, dedicated-test-verified diffs.
        if (diffRisk?.mode === "skip" && speedCfg.smartReviewSkip && !isClosingReviewFixCycle) {
          const prevLog = host.runLogs.get(runId) ?? "";
          host.runLogs.set(
            runId,
            `${prevLog}[workbench] ⚡ Turbo 极速模式：${diffRisk.reason}，已跳过自动异构审查（仍可随时手动触发独立审查）。\n`,
          );
          host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
          return { chainContinues: alreadyRunning() };
        }

        const reviewMode: "static_fast" | "active_full" =
          diffRisk?.mode === "static_fast" ? "static_fast" : "active_full";
        const reviewCandidates = resolveRouteCandidates(latestRouting, availHarnesses, "review", tier).filter((c) =>
          isHarnessRunnable(c.harness, availHarnesses),
        );
        const priorReview = postRunDetail.state.reviewReport;
        const sameReviewerTarget =
          isClosingReviewFixCycle && priorReview
            ? reviewCandidates.find(
                (c) =>
                  c.harness === priorReview.reviewerHarness &&
                  c.model === priorReview.reviewerModel &&
                  !isModelCoolingDown(c.harness, c.model),
              )
            : undefined;
        let reviewTarget =
          sameReviewerTarget ??
          reviewCandidates.find((c) => c.harness !== target.harness) ??
          reviewCandidates[0];
        if (!sameReviewerTarget && reviewTarget && speedCfg.autoCascade && reviewMode === "static_fast") {
          const cascaded = resolveCascadeTarget({
            routing: latestRouting,
            harnesses: availHarnesses,
            action: "review",
            tier,
            complexity: estimateRequirementComplexity(postRunDetail),
            candidates: reviewCandidates.length > 0 ? reviewCandidates : [reviewTarget],
            reviewMode,
            excludeReviewHarness: target.harness,
          });
          if (isHarnessRunnable(cascaded.target.harness, availHarnesses)) {
            reviewTarget = cascaded.target;
          }
        }
        if (reviewTarget && !alreadyRunning()) {
          const dispatched = await dispatchContinuation({
            root: base,
            requirementId: id,
            action: "review",
            harness: reviewTarget.harness,
            model: reviewTarget.model,
            ...(reviewTarget.reasoningEffort ? { reasoningEffort: reviewTarget.reasoningEffort } : {}),
            isAutoReview: true,
            reviewMode,
            ...(isClosingReviewFixCycle
              ? { reviewFixCycle: 1, dispatchReasonOverride: "auto_re_review" as const }
              : { reviewFixCycle: 0 }),
          });
          if (dispatched === "paused") return { chainContinues: alreadyRunning() };
          if (dispatched === "started") return { chainContinues: true };
        }
      }
    } catch {
      // Ignore routing errors on auto-review.
    }
  }

  // Bounded multi-hop automatic fallback within the SAME tier's fallbacks on 429 / model unavailable.
  // Skips any model already tried AND any quota pool already hit by rateLimit in this chain.
  const attempt = input.autoFallbackAttempt ?? 0;
  const isExplicitOverride = Boolean(input.harness && input.model) && attempt === 0;
  const isAutoReviewTimedOutWithoutVerdict =
    input.isAutoReview === true && job.timedOut && !job.cancelled && !parsedReview;
  const shouldAutoFallback =
    status === "failed" &&
    !job.cancelled &&
    attempt < MAX_AUTO_FALLBACK_ATTEMPTS &&
    (isAutoReviewTimedOutWithoutVerdict ||
      (!job.timedOut &&
        ((!isExplicitOverride && (modelUnavailable || rateLimited)) ||
          (input.isAutoReview === true && (reviewParseFailed || modelUnavailable || rateLimited)))));

  if (shouldAutoFallback && !alreadyRunning()) {
    try {
      const availHarnesses = await host.getHarnesses(false);
      const latestRouting = host.resolveProjectRouting(base);
      const fallbackPool = resolveRouteCandidates(latestRouting, availHarnesses, input.action, tier);
      const nextFailedTargets = Array.from(
        new Set([...(input.failedTargets ?? []), `${target.harness}::${target.model}`]),
      );
      const nextFailedPools = rateLimited
        ? Array.from(new Set([...(input.failedQuotaPools ?? []), poolInfo.quotaPool]))
        : [...(input.failedQuotaPools ?? [])];
      const fallbackCandidate = fallbackPool.find((c) => {
        const key = `${c.harness}::${c.model}`;
        if (nextFailedTargets.includes(key)) return false;
        const cPool = resolveQuotaPool(c.harness, c.model).quotaPool;
        if (nextFailedPools.includes(cPool)) return false;
        return isHarnessRunnable(c.harness, availHarnesses);
      });
      if (fallbackCandidate) {
        const dispatched = await dispatchContinuation({
          ...input,
          harness: fallbackCandidate.harness,
          model: fallbackCandidate.model,
          reasoningEffort: fallbackCandidate.reasoningEffort,
          useFallback: true,
          ...(rateLimited ? { forceFreshSession: true } : {}),
          autoFallbackAttempt: attempt + 1,
          failedTargets: nextFailedTargets,
          failedQuotaPools: nextFailedPools,
          ...(input.dispatchReasonOverride ? {} : { dispatchReasonOverride: "auto_fallback" }),
        });
        if (dispatched === "paused") return { chainContinues: alreadyRunning() };
        if (dispatched === "started") return { chainContinues: true };
      }
    } catch {
      // Ignore routing errors on auto-fallback.
    }
  }

  if (
    status === "failed" &&
    !job.cancelled &&
    !job.timedOut &&
    (rateLimited || modelUnavailable) &&
    postRunDetail &&
    (postRunDetail.state.stage === "coding" || postRunDetail.state.stage === "planning") &&
    !alreadyRunning()
  ) {
    await setRequirementNeedsHuman(
      base,
      id,
      {
        source: "env_failure",
        reason: `模型 ${target.harness}/${target.model} 额度不足或不可用，且所有可用备援池均已耗尽，请检查额度或切换路由后重试`,
        at: Date.now(),
      },
      snap?.fingerprint ?? null,
    ).catch(() => null);
    host.emit({ type: "workbench.updated", root: base, requirementId: id, runId, at: Date.now() });
  }

  return { chainContinues: alreadyRunning() };
}
