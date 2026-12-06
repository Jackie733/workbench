import { execFileSync } from "node:child_process";
import { discoverProjectContext } from "../../core/context.ts";
import { getAgentRunContext, getProjectStatus } from "../../core/engine.ts";
import { extractMergeConflictContext, hasMergeCommitsBetween, isAncestorCommit, observeGitSnapshot, observeIncrementalDiff } from "../../core/git.ts";
import type { AgentAction, AgentRunRecord, OutputLanguage, RequirementDetail, RoutingConfig, RunDispatchReason, RunHandoffMode } from "../../core/types.ts";
import { inspectSandboxDrift } from "../../core/worktree.ts";
import { buildTargetCodeContextPack } from "../context_pack.ts";
import { synthesizeHandoffPacket, type ConflictHandoffContext, type IncrementalReviewContext } from "../handoff.ts";
import { buildExecutionPrompt, formatRequirementDeltaBlock } from "../prompt.ts";
import { resolveEffectiveSpeedConfig } from "../routing.ts";
import type { ModelTarget } from "../types.ts";
import { isHealthyForNativeResume } from "./helpers.ts";
import type { ExecutorHost, StartRunInput } from "./types.ts";

export function requirementSessionScope(action: AgentAction): "coding" | "design" | "ask" | null {
  if (action === "implement" || action === "fix") return "coding";
  if (action === "design") return "design";
  if (action === "ask") return "ask";
  return null;
}

export function buildRequirementProviderKey(
  action: AgentAction,
  target: { harness: string; model: string },
): string | null {
  const scope = requirementSessionScope(action);
  return scope ? `${scope}::${target.harness}::${target.model}` : null;
}

export async function prepareRequirementHandoff({
  host, input, base, id, codeRoot, currentDetail, runsList, prevRun, target, routing, hubOutputLanguage, sessionAffinityApplied,
}: {
  host: ExecutorHost;
  input: StartRunInput;
  base: string;
  id: string;
  codeRoot: string;
  currentDetail: RequirementDetail;
  runsList: AgentRunRecord[];
  prevRun: AgentRunRecord | null;
  target: ModelTarget;
  routing?: RoutingConfig;
  hubOutputLanguage: OutputLanguage | undefined;
  sessionAffinityApplied: boolean;
}) {
  let conflictContext: ConflictHandoffContext | undefined;
  if (input.action === "fix" && input.resolveConflict) {
    const driftInfo = await inspectSandboxDrift(base, id, { includeSiblings: false, fetchRemote: false }).catch(() => null);
    if (driftInfo) {
      let mainCommitsSummary = "";
      try {
        mainCommitsSummary = execFileSync(
          "git",
          ["-C", base, "log", "--oneline", "-n", "15", `${driftInfo.baseHead}..${driftInfo.mainHead}`],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        ).trim();
      } catch {
        mainCommitsSummary = "";
      }
      let conflictExcerpt = await extractMergeConflictContext(codeRoot, 2600);
      if (!conflictExcerpt && driftInfo.conflictFiles.length > 0) {
        try {
          conflictExcerpt = execFileSync(
            "git",
            [
              "-C",
              base,
              "diff",
              driftInfo.baseHead,
              driftInfo.mainHead,
              "--",
              ...driftInfo.conflictFiles.slice(0, 6),
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
          )
            .trim()
            .slice(0, 2600);
        } catch {
          conflictExcerpt = "";
        }
      }
      conflictContext = {
        branch: driftInfo.branch,
        baseHead: driftInfo.baseHead,
        mainHead: driftInfo.mainHead,
        targetRef: driftInfo.targetRef,
        behindCount: driftInfo.behindCount,
        conflictFiles: driftInfo.conflictFiles,
        ...(mainCommitsSummary ? { mainCommitsSummary } : {}),
        ...(conflictExcerpt ? { conflictExcerpt } : {}),
      };
    }
  }

  const isDesignReview =
    input.action === "review" &&
    currentDetail.state.stage === "planning" &&
    currentDetail.state.designHash !== "";

  // WB-15: Native session resume and exact incremental re-review diff (`lastReviewCommit..HEAD`)
  // ONLY when isolated worktree is active, reviewer harness+model match, prior context is healthy, and history is linear.
  // Otherwise ALWAYS degrade cleanly to full diff (`baselineHead..HEAD`) + `fresh_handoff`.
  let prevReviewRun: AgentRunRecord | null = null;
  if (
    input.action === "review" &&
    !isDesignReview &&
    !input.reviewFormatRescue &&
    !input.forceFreshSession &&
    !input.useFallback &&
    codeRoot !== base
  ) {
    const priorReview = currentDetail.state.reviewReport;
    const isCodingReviewRun = (r: AgentRunRecord) =>
      r.action === "review" &&
      r.dispatchReason !== "design_review" &&
      r.dispatchReason !== "auto_design_review";
    prevReviewRun =
      (priorReview?.reviewerSessionId
        ? [...runsList].reverse().find((r) => isCodingReviewRun(r) && r.nativeSessionId === priorReview.reviewerSessionId)
        : null) ??
      [...runsList].reverse().find((r) => isCodingReviewRun(r) && Boolean(r.nativeSessionId)) ??
      null;
  }
  const speedCfg = resolveEffectiveSpeedConfig(routing);
  const isTurbo = speedCfg.speedProfile === "turbo";

  let canResumeReviewSession = Boolean(
    prevReviewRun &&
      prevReviewRun.harness === target.harness &&
      prevReviewRun.model === target.model &&
      isHealthyForNativeResume(prevReviewRun, { nextAction: "review", turbo: isTurbo }),
  );

  let incrementalReview: IncrementalReviewContext | undefined;
  if (
    canResumeReviewSession &&
    currentDetail.state.reviewReport?.reviewedCommit
  ) {
    const prevCommit = currentDetail.state.reviewReport.reviewedCommit;
    const curSnap = await observeGitSnapshot(codeRoot);
    if (curSnap?.head && !curSnap.dirty) {
      const isAnc = await isAncestorCommit(codeRoot, prevCommit, curSnap.head);
      const hasMerges = isAnc ? await hasMergeCommitsBetween(codeRoot, prevCommit, "HEAD") : true;
      const baselineHead = currentDetail.state.baseline?.head ?? null;
      const baselineOk = !baselineHead || (await isAncestorCommit(codeRoot, baselineHead, prevCommit));
      if (isAnc && !hasMerges && baselineOk) {
        const inc = await observeIncrementalDiff(codeRoot, prevCommit);
        if (inc.ok) {
          incrementalReview = {
            fromCommit: prevCommit,
            files: inc.files,
            diff: inc.diff,
            truncated: inc.truncated,
          };
        }
      }
    }
  }
  if (!incrementalReview) {
    canResumeReviewSession = false;
  }

  const prevTail = prevRun ? (host.runLogs.get(prevRun.id) ?? undefined) : undefined;
  const {
    markdown: handoffMd,
    detail: postHandoffDetail,
    outputLanguage,
    composition,
    gitChanges,
  } = await synthesizeHandoffPacket(base, id, {
    action: input.action,
    humanInstruction: input.message,
    anchorIds: input.anchorIds,
    previousRun: prevRun,
    previousLogTail: prevTail,
    hubOutputLanguage,
    resolveConflict: input.resolveConflict,
    conflictContext,
    targetHarness: target.harness,
    incrementalReview,
  });

  // 收集同需求当前并发运行中正在占用的原生会话，避免双轨并发时两个子进程同时续接同一 session 文件。
  const inUseSessionIds = new Set<string>();
  let hasConcurrentAsk = false;
  for (const job of host.activeJobs.values()) {
    if (job.root !== base || job.requirementId !== id) continue;
    if (job.resumedSessionId) inUseSessionIds.add(job.resumedSessionId);
    if (job.action === "ask") hasConcurrentAsk = true;
  }

  const scope = requirementSessionScope(input.action);
  const providerSessionKey = buildRequirementProviderKey(input.action, target);
  const approvedAt = currentDetail.state.approval?.approvedAt ?? 0;
  const lastPlanRevisedAt = currentDetail.state.timeline.reduce(
    (max, ev) => (ev.kind === "plan_revised" && ev.at > max ? ev.at : max),
    0,
  );
  const codingCutoff = Math.max(approvedAt, lastPlanRevisedAt);
  const latestDesignStartedAt = runsList.reduce(
    (max, r) => (r.action === "design" && r.startedAt > max ? r.startedAt : max),
    0,
  );

  // Native session resume within the coding phase (implement <-> fix), completed post-approval ask -> implement
  // (only when no concurrent ask is running), same-action retries, and eligible incremental re-reviews (WB-15).
  const findLeadCodingRunForResume = (): AgentRunRecord | null => {
    for (let idx = runsList.length - 1; idx >= 0; idx--) {
      const r = runsList[idx]!;
      if (r.action === "design") break;
      if (lastPlanRevisedAt > 0 && r.startedAt < lastPlanRevisedAt) break;
      if (r.action === "implement" || r.action === "fix") return r;
    }
    if (hasConcurrentAsk) return null;
    const askCutoff = codingCutoff;
    for (let idx = runsList.length - 1; idx >= 0; idx--) {
      const r = runsList[idx]!;
      if (r.action === "design") break;
      if (r.startedAt < askCutoff) break;
      if (r.action === "ask" && r.status === "succeeded") return r;
    }
    return null;
  };

  // WB-26: Check persistent per-(scope, harness, model) cursor first for dual-layer A -> B -> A resume.
  const storedCursor =
    providerSessionKey && !input.useFallback && !input.forceFreshSession && !input.reviewFormatRescue
      ? currentDetail.state.providerSessions?.[providerSessionKey]
      : undefined;
  const matchedCursorRun = storedCursor?.lastSyncedRunId
    ? runsList.find((r) => r.id === storedCursor.lastSyncedRunId)
    : undefined;
  let latestSameTargetRun: AgentRunRecord | undefined;
  for (let idx = runsList.length - 1; idx >= 0; idx--) {
    const r = runsList[idx]!;
    if (scope === "coding" && r.action === "design") break;
    if (
      r.status !== "running" &&
      requirementSessionScope(r.action) === scope &&
      r.harness === target.harness &&
      r.model === target.model
    ) {
      latestSameTargetRun = r;
      break;
    }
  }
  let cursorEligible = Boolean(
    storedCursor &&
      storedCursor.healthy &&
      storedCursor.sessionId &&
      !inUseSessionIds.has(storedCursor.sessionId) &&
      (scope !== "coding" ||
        (storedCursor.lastSyncedAt >= codingCutoff && latestDesignStartedAt <= storedCursor.lastSyncedAt)) &&
      (!matchedCursorRun || isHealthyForNativeResume(matchedCursorRun, { nextAction: input.action, turbo: isTurbo })) &&
      (!latestSameTargetRun || isHealthyForNativeResume(latestSameTargetRun, { nextAction: input.action, turbo: isTurbo })),
  );

  let crossModelDeltaRuns: AgentRunRecord[] | undefined;
  let crossModelDeltaDiscussions: RequirementDetail["state"]["discussions"] | undefined;
  if (cursorEligible && storedCursor && scope) {
    const syncAnchorAt = storedCursor.lastSyncedAt;
    const targetIdentity = `${target.harness}::${target.model}`;
    const deltaRuns = runsList.filter((r) => {
      if (r.status === "running") return false;
      const afterSync = r.startedAt > syncAnchorAt || (r.endedAt !== null && r.endedAt > syncAnchorAt);
      if (!afterSync) return false;
      if (r.id === storedCursor.lastSyncedRunId) return false;
      if (`${r.harness}::${r.model}` === targetIdentity) return false;
      if (scope === "coding") return r.action === "implement" || r.action === "fix" || r.action === "review";
      if (scope === "design") return r.action === "design" || r.action === "review";
      return r.action === "ask";
    });
    const deltaRunIds = new Set(deltaRuns.map((r) => r.id));
    const deltaDisc = (currentDetail.state.discussions ?? []).filter(
      (d) =>
        (!storedCursor.lastSyncedRunId || d.runId !== storedCursor.lastSyncedRunId) &&
        (d.at > syncAnchorAt || (Boolean(d.runId) && deltaRunIds.has(d.runId!))),
    );
    const pendingIds =
      input.action === "ask"
        ? new Set<string>()
        : new Set((currentDetail.state.discussions ?? []).filter((d) => !d.resolved).slice(-6).map((d) => d.id));
    const deltaDiscForFit = deltaDisc.filter((d) => !pendingIds.has(d.id));
    if (!formatRequirementDeltaBlock(deltaRuns, deltaDiscForFit, outputLanguage === "en").fits) {
      // Delta overflow: fall back to fresh_handoff rather than skipping intervening history.
      cursorEligible = false;
    } else {
      if (deltaRuns.length > 0) crossModelDeltaRuns = deltaRuns;
      if (deltaDisc.length > 0) crossModelDeltaDiscussions = deltaDisc;
    }
  }

  const supportsCrossCwdResume =
    codeRoot === base ||
    Boolean(host.commandBuilder) ||
    target.harness === "codex" ||
    target.harness === "opencode" ||
    target.harness === "qodercn";

  // L1 Turbo Optimization: allow first `implement` after approval to reuse the healthy same-model `design` session
  // directly (preserving KV cache & codebase exploration memory) when safe and enabled.
  let reusableDesignRun: AgentRunRecord | null = null;
  if (
    speedCfg.reuseDesignSession &&
    input.action === "implement" &&
    !cursorEligible &&
    !input.useFallback &&
    !input.forceFreshSession &&
    !input.reviewFormatRescue &&
    supportsCrossCwdResume
  ) {
    const hasCodingRunSinceApproval = runsList.some(
      (r) =>
        (r.action === "implement" || r.action === "fix") &&
        r.startedAt >= codingCutoff,
    );
    if (!hasCodingRunSinceApproval) {
      const candidateDesign = [...runsList]
        .reverse()
        .find(
          (r) =>
            r.action === "design" &&
            r.status === "succeeded" &&
            r.harness === target.harness &&
            r.model === target.model &&
            Boolean(r.nativeSessionId) &&
            (lastPlanRevisedAt === 0 || r.startedAt >= lastPlanRevisedAt) &&
            isHealthyForNativeResume(r, { nextAction: "design", turbo: true }) &&
            !inUseSessionIds.has(r.nativeSessionId!),
        );
      if (candidateDesign) {
        reusableDesignRun = candidateDesign;
      }
    }
  }

  const prevLeadRun =
    input.action === "review"
      ? prevReviewRun
      : cursorEligible && matchedCursorRun
        ? matchedCursorRun
        : reusableDesignRun
          ? reusableDesignRun
          : storedCursor
            ? null
            : input.action === "implement" || input.action === "fix"
              ? findLeadCodingRunForResume()
              : ([...runsList].reverse().find((r) => r.action === input.action && r.status !== "running") ?? null);

  const resumedFromDesign = Boolean(reusableDesignRun && prevLeadRun === reusableDesignRun);

  const canResumeSameHarness = Boolean(
    input.reviewFormatRescue ||
      canResumeReviewSession ||
      cursorEligible ||
      resumedFromDesign ||
      (!storedCursor &&
        !input.useFallback &&
        !input.forceFreshSession &&
        prevLeadRun &&
        prevLeadRun.harness === target.harness &&
        prevLeadRun.model === target.model &&
        isHealthyForNativeResume(prevLeadRun, { nextAction: input.action, turbo: isTurbo }) &&
        (!prevLeadRun.nativeSessionId || !inUseSessionIds.has(prevLeadRun.nativeSessionId)) &&
        input.action !== "review"),
  );

  const resumedSessionId = input.reviewFormatRescue
    ? input.reviewFormatRescue.sessionId
    : cursorEligible
      ? storedCursor!.sessionId
      : canResumeSameHarness
        ? prevLeadRun!.nativeSessionId
        : undefined;

  const handoffMode: RunHandoffMode = canResumeSameHarness
    ? "native_resume"
    : runsList.length > 0
      ? "fresh_handoff"
      : "first_run";
  const parentRunId = canResumeSameHarness && prevLeadRun ? prevLeadRun.id : prevRun?.id;
  const dispatchReason: RunDispatchReason =
    input.dispatchReasonOverride ??
    (input.resolveConflict
      ? "conflict_resolve"
      : (input.autoHealAttempt ?? 0) > 0
        ? "auto_heal"
        : input.isAutoReview
          ? "auto_review"
          : input.useFallback
            ? "auto_fallback"
            : input.action === "ask"
              ? "ask"
              : input.mode === "refine"
                ? "refine"
                : input.harness && input.model
                  ? prevRun &&
                    prevRun.status === "failed" &&
                    `${prevRun.harness}::${prevRun.model}` !== `${input.harness}::${input.model}`
                    ? "manual_fallback"
                    : "user"
                  : sessionAffinityApplied
                    ? "session_affinity"
                    : "route_primary");

  const projectMeta = getProjectStatus(base).project;
  const projectContext = discoverProjectContext(codeRoot, projectMeta);
  const preSpecMarkdown = postHandoffDetail.specMarkdown;
  const preDesignMarkdown = postHandoffDetail.designMarkdown;

  let previousSpecHash: string | null = cursorEligible && storedCursor?.lastSpecHash
    ? storedCursor.lastSpecHash
    : null;
  if (!previousSpecHash && canResumeSameHarness && prevLeadRun) {
    previousSpecHash = prevLeadRun.specHashAfter ?? null;
    if (!previousSpecHash) {
      try {
        previousSpecHash = getAgentRunContext(base, id, prevLeadRun.id)?.specHashBefore ?? null;
      } catch {
        previousSpecHash = null;
      }
    }
  }

  // L1 Context Pack: pre-load bounded snippets of target files referenced in design.md for fresh coding runs,
  // and inline git diff for non-incremental coding reviews to eliminate repetitive exploration turns.
  const targetCodeContextPack =
    !canResumeSameHarness && (input.action === "implement" || input.action === "fix") && postHandoffDetail.designMarkdown.trim()
      ? buildTargetCodeContextPack(codeRoot, postHandoffDetail.designMarkdown).markdown
      : undefined;
  const inlinedReviewDiff =
    input.action === "review" && !isDesignReview && !incrementalReview && !canResumeSameHarness && gitChanges.diff.trim()
      ? gitChanges.diff
      : undefined;

  const prompt = input.reviewFormatRescue
    ? outputLanguage === "en"
      ? 'Your previous review response lacked the required structured JSON verdict block. Output ONLY the fenced ```json block now:\n```json\n{"verdict":"pass"|"concern"|"block","summary":"One-sentence core review summary","findings":[{"id":"F-1","severity":"high"|"medium"|"low","title":"Short title","files":["path"],"suggestion":"Concrete fix"}],"verifiedChecks":[{"criterionId":"AC-1","status":"passed"|"failed"|"skipped","method":"Check method","evidence":"Observed result"}]}\n```'
      : '你上一轮审查输出缺少必需的结构化 JSON 结论块。请基于刚才的审查结论，仅输出一个 ```json 代码块：\n```json\n{"verdict":"pass"|"concern"|"block","summary":"一句话核心审查结论","findings":[{"id":"F-1","severity":"high"|"medium"|"low","title":"简明问题描述","files":["path"],"suggestion":"具体修复建议"}],"verifiedChecks":[{"criterionId":"AC-1","status":"passed"|"failed"|"skipped","method":"验证方式","evidence":"观测结果"}]}\n```'
    : buildExecutionPrompt(
        postHandoffDetail,
        handoffMd,
        { ...input, root: base, conflictContext },
        {
          resumedSession: canResumeSameHarness,
          ...(resumedFromDesign ? { resumedFromDesign: true } : {}),
          ...(resumedFromDesign && codeRoot !== base ? { resumedCodeRoot: codeRoot } : {}),
          ...(targetCodeContextPack ? { targetCodeContextPack } : {}),
          ...(input.reviewMode ? { reviewMode: input.reviewMode } : {}),
          ...(inlinedReviewDiff ? { inlinedDiff: inlinedReviewDiff } : {}),
          outputLanguage,
          fastCommand: projectContext.fastCommand,
          fullCommand: projectContext.fullCommand,
          previousSpecHash,
          incrementalReviewFromCommit: incrementalReview?.fromCommit ?? null,
          crossModelDeltaRuns,
          crossModelDeltaDiscussions,
        },
      );
  return {
    isDesignReview, handoffMd, postHandoffDetail, outputLanguage, composition, gitChanges,
    canResumeSameHarness, canResumeReviewSession, resumedSessionId, handoffMode, parentRunId, dispatchReason,
    projectContext, preSpecMarkdown, preDesignMarkdown, prompt, providerSessionKey,
  };
}
