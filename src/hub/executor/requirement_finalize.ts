import type { discoverProjectContext } from "../../core/context.ts";
import { addDiscussion, finishAgentRun, getRequirement, recordDesignReviewReport, recordReviewReport, resolveDiscussions, updateRequirementProviderSession } from "../../core/engine.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { collectStagedScreenshots } from "../../core/screenshots.ts";
import { MAX_RUN_LOG_BYTES, type AgentRunRecord, type RequirementDetail, type RunDispatchReason, type RunHandoffMode } from "../../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";
import { commitSandboxWipCheckpoint, prewarmWorktreeInBackground, reconcileSandboxBaseline, syncRequirementMirrorToSandbox } from "../../core/worktree.ts";
import { synthesizeHandoffPacket, type HandoffComposition } from "../handoff.ts";
import { shouldFallbackToHeadless } from "../drivers/headless_driver.ts";
import { isSessionExpiredError, NON_FATAL_FORM_CANCEL_RE } from "../harness_cmd.ts";
import type { RunLedgerEntry } from "../ledger.ts";
import { normalizeReviewVerdictForManualCriteria, parseReviewOutput, runCodingPostGate, syncDesignRunResult } from "../post_run.ts";
import type { resolveQuotaPool } from "../pricing.ts";
import { detectModelUnavailableError, detectRateLimitOrQuotaError, resolveEffectiveSpeedConfig } from "../routing.ts";
import { isUnsupportedJsonFlagError } from "../stream_adapters.ts";
import type { RunTraceCollector } from "../trace_collector.ts";
import type { ModelTarget } from "../types.ts";
import { extractNativeSessionIdFromLog } from "./helpers.ts";
import { continueWithAttentionFallback, emitAttentionIfNeeded } from "./attention.ts";
import { continueRequirementRun } from "./requirement_continuation.ts";
import { globalActiveRunIds, MAX_RESUME_CONTEXT_TOKENS, type ActiveJob, type ExecutorHost, type StartRunInput, type TelemetryOutcomeInput } from "./types.ts";

export async function finalizeRequirementRun({
  host, input, base, id, codeRoot, target, job, poolInfo, startedAt, runId,
  canResumeSameHarness, useRpcStdio, structuredJsonEnabled, snapshotBefore, isDesignReview,
  cleanReplyParts, readReplyTail, readSessionId, flushOutput, readDiagnosticLog, maxDurationMs, idleTimeoutMs,
  emitCleanChunk, preSpecMarkdown, preDesignMarkdown, projectContext, specHashBefore,
  collector, handoffMode, traceRelPath, contextRelPath, currentDetail, dispatchReason,
  composition, tier, isAskTrack, providerSessionKey, dispatchSeq, resumedSessionId,
}: Readonly<{
  host: ExecutorHost;
  input: StartRunInput;
  base: string;
  id: string;
  codeRoot: string;
  target: ModelTarget;
  job: ActiveJob;
  poolInfo: ReturnType<typeof resolveQuotaPool>;
  startedAt: number;
  runId: string;
  canResumeSameHarness: boolean;
  useRpcStdio: boolean;
  structuredJsonEnabled: boolean;
  snapshotBefore: Awaited<ReturnType<typeof observeGitSnapshot>>;
  isDesignReview: boolean;
  cleanReplyParts: string[];
  readReplyTail: () => string;
  readSessionId: () => string | undefined;
  flushOutput: () => void;
  readDiagnosticLog: () => string;
  maxDurationMs: number;
  idleTimeoutMs: number;
  emitCleanChunk: (line: string) => void;
  preSpecMarkdown: string;
  preDesignMarkdown: string;
  projectContext: ReturnType<typeof discoverProjectContext>;
  specHashBefore: string;
  collector: RunTraceCollector;
  handoffMode: RunHandoffMode;
  traceRelPath: string;
  contextRelPath: string;
  currentDetail: RequirementDetail;
  dispatchReason: RunDispatchReason;
  composition: HandoffComposition;
  tier: RequirementDetail["state"]["tier"];
  isAskTrack: boolean;
  providerSessionKey: string | null;
  dispatchSeq: number;
  resumedSessionId?: string;
}>, exitCode: number | null, spawnErr?: string, rpcOpts?: { errorMessage?: string; handshakeFailed?: boolean }) {
  let status: AgentRunRecord["status"] = "failed";
  let rateLimited = false;
  let modelUnavailable = false;
  let sessionExpired = false;
  let shouldRetryPlainText = false;
  let shouldFallbackFromRpc = false;
  let snap: Awaited<ReturnType<typeof observeGitSnapshot>> = null;
  let latestReq: RequirementDetail | null = null;
  let parsedReview: ReturnType<typeof parseReviewOutput> = null;
  let reviewParseFailed = false;
  let nativeSessionId: string | undefined;
  let canRescueReviewFormat = false;
  let errorSummary: string | undefined;
  let rawLog = host.runLogs.get(runId) ?? "";
  let endedAt = Date.now();
  let durationMs = Math.max(0, endedAt - startedAt);
  let codeChanged = false;
  let wipCommitHash: string | undefined;
  let autoHealPending = false;
  let readyForReview = false;
  let noCodeChange = false;
  let bugPausedReason: string | null = null;
  let unrelatedTimeoutFiles: string[] | undefined;

  host.approvalBroker.clearRun(runId, "任务已结束");

  try {
    flushOutput();

    endedAt = Date.now();
    durationMs = Math.max(0, endedAt - startedAt);
    const assembledLog = (host.runLogs.get(runId) ?? "") + (spawnErr ? `\n[spawn error] ${spawnErr}\n` : "");
    rawLog =
      Buffer.byteLength(assembledLog, "utf8") > MAX_RUN_LOG_BYTES
        ? clipHeadTailUtf8(assembledLog, 1_500_000, 2_500_000).text
        : assembledLog;
    host.runLogs.set(runId, rawLog);

    const diagnosticLog = [readDiagnosticLog(), spawnErr, rpcOpts?.errorMessage].filter(Boolean).join("\n");
    rateLimited = !job.cancelled && !job.timedOut && detectRateLimitOrQuotaError(diagnosticLog, exitCode);
    modelUnavailable = !job.cancelled && !job.timedOut && detectModelUnavailableError(diagnosticLog, exitCode);
    sessionExpired =
      canResumeSameHarness &&
      !input.forceFreshSession &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      isSessionExpiredError(diagnosticLog, exitCode);
    shouldFallbackFromRpc = shouldFallbackToHeadless({
      rpcStdio: useRpcStdio,
      disableRpcStdio: input.disableRpcStdio,
      cancelled: job.cancelled,
      timedOut: job.timedOut,
      spawnErr,
      exitCode,
      handshakeFailed: rpcOpts?.handshakeFailed,
    });
    if (shouldFallbackFromRpc) {
      host.rpcFallbackHarnesses.add(target.harness);
    }
    shouldRetryPlainText =
      !shouldFallbackFromRpc &&
      structuredJsonEnabled &&
      !input.forcePlainText &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      exitCode !== 0 &&
      durationMs < 5000 &&
      isUnsupportedJsonFlagError(diagnosticLog);
    if (shouldRetryPlainText) {
      host.plainTextFallbackHarnesses.add(target.harness);
    }

    try {
      if (codeRoot !== base) {
        await reconcileSandboxBaseline(base, id).catch(() => null);
      }
      snap = await observeGitSnapshot(codeRoot);
      latestReq = getRequirement(base, id, { currentCodeSnapshotHash: snap?.fingerprint ?? null });
    } catch {
      // Ignore git/requirement read errors during finalize pre-observation.
    }

    status = job.cancelled
      ? "cancelled"
      : exitCode === 0 && !spawnErr && !job.timedOut
        ? "succeeded"
        : "failed";
    if (
      status === "failed" &&
      (input.action === "implement" || input.action === "fix") &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      !rateLimited &&
      !modelUnavailable &&
      NON_FATAL_FORM_CANCEL_RE.test(diagnosticLog.slice(-4096)) &&
      latestReq &&
      latestReq.state.stage === "coding" &&
      latestReq.validity.acceptanceGate.ok &&
      latestReq.state.updatedAt >= startedAt
    ) {
      status = "succeeded";
      const note = "[workbench] 检测到 CLI 非致命交互表单取消退出码，但本轮已完成全部验证，按成功终态收尾。\n";
      rawLog = `${rawLog}${rawLog.endsWith("\n") || !rawLog ? "" : "\n"}${note}`;
      host.runLogs.set(runId, rawLog);
    }

    // 展示日志包含人类引导与宿主提示；回复只消费驱动识别的 Agent 输出。
    const replySource =
      cleanReplyParts.join("\n\n").trim() ||
      readReplyTail().trim();
    parsedReview =
      status === "succeeded" && input.action === "review" ? parseReviewOutput(replySource) : null;
    if (parsedReview && !isDesignReview && latestReq) {
      parsedReview = normalizeReviewVerdictForManualCriteria(parsedReview, latestReq.state.criteria);
    }
    if (
      parsedReview &&
      parsedReview.verdict === "concern" &&
      Array.isArray(parsedReview.findings) &&
      parsedReview.findings.length > 0 &&
      parsedReview.findings.every((f) => f.severity === "low")
    ) {
      parsedReview.verdict = "pass";
    }
    reviewParseFailed = status === "succeeded" && input.action === "review" && parsedReview === null;
    if (reviewParseFailed) status = "failed";

    nativeSessionId = readSessionId() ?? extractNativeSessionIdFromLog(diagnosticLog);
    canRescueReviewFormat =
      reviewParseFailed &&
      !input.reviewFormatRescue &&
      Boolean(nativeSessionId) &&
      replySource.length > 80;

    errorSummary =
      status === "failed"
        ? shouldFallbackFromRpc
          ? "CLI 不支持流式 RPC 协议，已自动降级为标准命令行模式重试"
          : shouldRetryPlainText
            ? "CLI 不支持结构化 JSON 输出参数，已自动降级为纯文本模式重试"
            : sessionExpired
              ? "原生会话已过期或不存在，已自动降级为全新交接重试"
              : reviewParseFailed
                ? canRescueReviewFormat
                  ? "审查输出缺少结构化 JSON 结论块，正在自动补全格式化输出"
                  : "审查输出缺少可解析的结构化结论（需在末尾输出 ```json {\"verdict\":\"pass|concern|block\",\"summary\":\"…\"} ```），未写入审查报告；请重跑跨模型审查"
                : job.timedOut
                  ? job.timeoutReason === "max_duration"
                    ? `执行超时（单次运行已达安全上限 ${Math.round(maxDurationMs / 1000)}s），已保留当前代码与会话进度，可直接继续执行接力完成`
                    : `执行超时（连续 ${Math.round(idleTimeoutMs / 1000)}s 无输出或进展，疑似网络断流或命令挂起），建议检查代理或重试`
                  : modelUnavailable
                    ? `${target.harness}/${target.model} 模型不可用或未在当前 CLI 授权，已临时冷却并建议切换备援模型`
                    : rateLimited
                      ? `${target.harness}/${target.model} 疑似额度不足或触发限流，建议切换备援模型接力重试`
                      : (spawnErr ||
                          rpcOpts?.errorMessage ||
                          diagnosticLog.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300) ||
                          `退出码 ${exitCode}`)
        : undefined;
    codeChanged = (snap?.fingerprint ?? null) !== (snapshotBefore?.fingerprint ?? null);

    const appendFinalizeNote = (line: string) => {
      emitCleanChunk(line);
      rawLog = host.runLogs.get(runId) ?? rawLog;
    };

    // 0. Commit sandbox WIP checkpoint BEFORE checking bug_pause or running post-gate so partial edits persist cleanly.
    if ((input.action === "implement" || input.action === "fix") && codeRoot !== base) {
      try {
        const wipRes = await commitSandboxWipCheckpoint(base, id, {
          action: input.action,
          runId,
          status,
          parentLeaseId: job.lockLease?.id,
        });
        if (wipRes.committed && wipRes.commitHash) {
          wipCommitHash = wipRes.commitHash;
          appendFinalizeNote(
            `[workbench] 已自动提交沙箱 WIP 检查点 ${wipRes.commitHash.slice(0, 7)}（${wipRes.files.length} 个文件）。\n`,
          );
          snap = await observeGitSnapshot(codeRoot);
          latestReq = getRequirement(base, id, { currentCodeSnapshotHash: snap?.fingerprint ?? null });
        } else if (wipRes.commitHash) {
          wipCommitHash = wipRes.commitHash;
        }
      } catch (err) {
        appendFinalizeNote(
          `[workbench] 自动提交沙箱 WIP 检查点跳过：${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // WB-21 / FLOW §1B: detect explicit Bug pause marker (`workbench-pause`) BEFORE post-coding verification/autoHeal
    // so intentional pauses (e.g. after writing a failing repro test requiring an architecture change) escalate directly.
    if (
      status === "succeeded" &&
      (input.action === "implement" || input.action === "fix") &&
      latestReq?.state.kind === "bug" &&
      latestReq.state.stage === "coding" &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      !rateLimited &&
      !modelUnavailable
    ) {
      const pauseMatch = /```workbench-pause\s*\n([\s\S]*?)\n```/i.exec(replySource);
      if (pauseMatch) {
        const blockBody = pauseMatch[1]!.trim();
        try {
          const parsedPause = JSON.parse(blockBody) as { reason?: unknown };
          if (typeof parsedPause.reason === "string" && parsedPause.reason.trim()) {
            bugPausedReason = sanitizeOutput(parsedPause.reason.trim(), 1000).text.trim();
          }
        } catch {
          if (blockBody) bugPausedReason = sanitizeOutput(blockBody, 1000).text.trim();
        }
      }
    }

    // 1. File-Native Design Sync (inline ```workbench-criteria, skip duplicate propose)
    if (status === "succeeded" && input.action === "design" && latestReq) {
      latestReq = await syncDesignRunResult({
        base,
        codeRoot,
        id,
        latestReq,
        preSpecMarkdown,
        preDesignMarkdown,
        codeChanged,
        projectContext,
        snapshotFingerprint: snap?.fingerprint ?? null,
        appendNote: appendFinalizeNote,
      });
    }

    // 2. Deterministic Post-Coding Gate (auto-verify + auto-screenshot + zero-change & env-failure guards)
    if (
      !bugPausedReason &&
      status === "succeeded" &&
      (input.action === "implement" || input.action === "fix") &&
      latestReq &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      !rateLimited &&
      !modelUnavailable
    ) {
      const gateResult = await runCodingPostGate({
        base,
        codeRoot,
        id,
        action: input.action,
        codeChanged,
        lockLeaseId: job.lockLease?.id,
        latestReq,
        snap,
        appendNote: appendFinalizeNote,
      });
      latestReq = gateResult.latestReq;
      snap = gateResult.snap;
      autoHealPending = gateResult.autoHealPending;
      readyForReview = gateResult.readyForReview;
      noCodeChange = gateResult.noCodeChange;
      unrelatedTimeoutFiles = gateResult.unrelatedTimeoutFiles;
    }
    // 3. Active Reviewer post-checks (reject mutated workspace/spec evidence & withhold review report)
    const specChangedInsideLock = latestReq ? latestReq.state.specHash !== specHashBefore : false;
    const readOnlyReviewMutated = input.action === "review" && !isDesignReview && (codeChanged || specChangedInsideLock);
    if (readOnlyReviewMutated) {
      status = "failed";
      parsedReview = null;
      reviewParseFailed = false;
      canRescueReviewFormat = false;
      errorSummary = "只读 Active Review 运行期间工作区代码或规范发生变化，已拒收本轮审查证据与结论；请清理意外改动后重新审查";
      appendFinalizeNote(
        "[workbench] 警告：只读 Active Review 运行期间工作区代码或规范发生变化，已拒收本轮截图与审查结论；请清理意外改动后重新审查。\n",
      );
    } else if (
      input.action === "review" &&
      !isDesignReview &&
      exitCode === 0 &&
      !job.cancelled &&
      !job.timedOut &&
      !spawnErr &&
      !input.reviewFormatRescue &&
      latestReq
    ) {
      try {
        const collected = await collectStagedScreenshots(base, id, {
          currentCodeSnapshotHash: snap?.fingerprint ?? null,
        });
        if (collected.attached) {
          appendFinalizeNote(
            `[workbench] 已自动收录 ${collected.count} 张审查实测截图（来源：WORKBENCH_SCREENSHOT_OUT_DIR）。\n`,
          );
          latestReq = getRequirement(base, id, { currentCodeSnapshotHash: snap?.fingerprint ?? null });
        }
      } catch (error) {
        appendFinalizeNote(
          `[workbench] 自动收录审查截图失败（不影响审查结论）：${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  } finally {
    job.lockLease?.release();
  }

  const specChanged = latestReq ? latestReq.state.specHash !== specHashBefore : false;
  const traceSummary = collector.finalizeRun({
    status,
    exitCode,
    durationMs,
    specChanged,
    codeChanged,
    errorSummary,
  });
  const baseWarnings = traceSummary.healthWarnings ?? [];
  const integrityWarning =
    input.action === "review" && !isDesignReview && (codeChanged || specChanged)
      ? "只读 Active Review 运行期间工作区代码或规范发生变化，已拒收本轮审查证据与结论"
      : null;
  const healthWarnings =
    integrityWarning && !baseWarnings.includes(integrityWarning)
      ? [...baseWarnings, integrityWarning].slice(0, 20)
      : baseWarnings;

  let postRunDetail: RequirementDetail | null = null;
  try {
    if (job.steers.length > 0) {
      for (const steer of job.steers) {
        await addDiscussion(base, id, {
          actor: "human",
          mode: input.action === "ask" ? "ask" : "refine",
          kind: "steer",
          message: steer.text,
          at: Math.min(steer.at, endedAt),
          runId,
          resolved: true,
          currentCodeSnapshotHash: snap?.fingerprint ?? null,
        });
      }
    }

    if (status === "succeeded" && input.action === "ask") {
      const cleanAnswer =
        cleanReplyParts.join("\n\n").trim() ||
        readReplyTail().trim();
      const answerText = cleanAnswer.slice(0, 24 * 1024);
      if (answerText) {
        await addDiscussion(base, id, {
          actor: "agent",
          mode: "ask",
          kind: "chat",
          anchor: input.anchor,
          harness: target.harness,
          model: target.model,
          message: answerText,
          runId,
          durationMs,
          toolCallsCount: traceSummary.toolCallsCount,
          handoffMode,
        });
      }
    } else if (status === "succeeded" && input.action === "review" && parsedReview && latestReq) {
      if (isDesignReview) {
        await recordDesignReviewReport(base, id, {
          reviewerHarness: target.harness,
          reviewerModel: target.model,
          verdict: parsedReview.verdict,
          summary: parsedReview.summary,
          markdown: parsedReview.markdown,
          ...(parsedReview.findings ? { findings: parsedReview.findings } : {}),
          reviewedSpecHash: latestReq.state.specHash,
          reviewedDesignHash: latestReq.state.designHash,
          currentCodeSnapshotHash: snap?.fingerprint ?? null,
        });
      } else if (snap?.fingerprint) {
        await recordReviewReport(base, id, {
          reviewerHarness: target.harness,
          reviewerModel: target.model,
          verdict: parsedReview.verdict,
          summary: parsedReview.summary,
          markdown: parsedReview.markdown,
          ...(parsedReview.findings ? { findings: parsedReview.findings } : {}),
          ...(parsedReview.verifiedChecks ? { verifiedChecks: parsedReview.verifiedChecks } : {}),
          reviewedSpecHash: latestReq.state.specHash,
          reviewedCodeSnapshotHash: snap.fingerprint,
          ...(codeRoot !== base && snap.head && !snap.dirty ? { reviewedCommit: snap.head } : {}),
          ...(nativeSessionId ? { reviewerSessionId: nativeSessionId } : {}),
        });
      }
    } else if (
      status === "succeeded" &&
      (input.mode === "refine" || (input.anchorIds && input.anchorIds.length > 0) || input.adoptDiscussionId)
    ) {
      if (input.anchorIds && input.anchorIds.length > 0) {
        await resolveDiscussions(base, id, { ids: input.anchorIds, resolved: true });
      }
      if (input.adoptDiscussionId) {
        await resolveDiscussions(base, id, { ids: [input.adoptDiscussionId], adopted: true });
      }
    }

    const effectiveSessionId =
      nativeSessionId ?? (canResumeSameHarness && !sessionExpired ? resumedSessionId : undefined);
    const completedRunPatch = {
      status,
      endedAt,
      exitCode,
      durationMs,
      ...(effectiveSessionId ? { nativeSessionId: effectiveSessionId } : {}),
      rateLimited,
      ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
      ...(job.modelFallback ? { modelFallback: true } : {}),
      errorSummary,
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      ...(traceSummary.usage ? { usage: traceSummary.usage, usageSource: "reported" as const } : {}),
      cost: traceSummary.cost,
      turnsCount: traceSummary.turnsCount,
      toolCallsCount: traceSummary.toolCallsCount,
      toolErrorCount: traceSummary.toolErrorCount,
      compactionCount: traceSummary.compactionCount,
      ...(traceSummary.peakContextTokens !== undefined ? { peakContextTokens: traceSummary.peakContextTokens } : {}),
      contextWindow: traceSummary.contextWindow,
      llmDurationMs: traceSummary.llmDurationMs,
      toolDurationMs: traceSummary.toolDurationMs,
      ...(traceSummary.ttftMs !== undefined ? { ttftMs: traceSummary.ttftMs } : {}),
      specChanged,
      ...(latestReq?.state.specHash ? { specHashAfter: latestReq.state.specHash } : {}),
      codeChanged,
      ...(noCodeChange ? { noCodeChange: true } : {}),
      ...(wipCommitHash ? { wipCommitHash } : {}),
      tracePath: traceRelPath,
      contextPath: contextRelPath,
      ...(traceSummary.traceTruncated ? { traceTruncated: true } : {}),
      ...(healthWarnings.length ? { healthWarnings } : {}),
    };

    // Synthesize post-run handoff.md BEFORE persisting final run status so `activeJobs` clears immediately
    // once `state.json` flips from "running" to terminal (eliminating post-completion 409 race windows).
    const shouldSkipPostHandoff =
      (input.action === "ask" && !specChanged && !codeChanged && job.steers.length === 0) ||
      (input.action === "design" && status === "succeeded" && !codeChanged && job.steers.length === 0);
    if (
      !shouldSkipPostHandoff &&
      !host.getActiveRuns(base).some((r) => r.id !== runId && r.requirementId === id && r.action !== "ask")
    ) {
      const priorRunSummary: AgentRunRecord = {
        id: runId,
        action: input.action,
        harness: target.harness,
        model: target.model,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        dispatchReason,
        handoffMode,
        startedAt,
        logPath: `runs/run-${runId}.log`,
        ...completedRunPatch,
      };
      await synthesizeHandoffPacket(base, id, {
        action: input.action,
        previousRun: priorRunSummary,
        previousLogTail: rawLog.slice(-1500),
        targetHarness: target.harness,
      });
      if (codeRoot !== base) {
        syncRequirementMirrorToSandbox(base, id, codeRoot);
      }
    }

    const finishedDetail = await finishAgentRun(
      base,
      id,
      runId,
      completedRunPatch,
      rawLog,
      snap?.fingerprint ?? null,
    );
    postRunDetail = finishedDetail;
    if (providerSessionKey) {
      if (sessionExpired && resumedSessionId) {
        const expiredRes = await updateRequirementProviderSession(
          base,
          id,
          providerSessionKey,
          {
            harness: target.harness,
            model: target.model,
            sessionId: resumedSessionId,
            lastSyncedAt: endedAt,
            lastDispatchId: runId,
            dispatchSeq,
            healthy: false,
          },
          snap?.fingerprint ?? null,
        );
        if (expiredRes.applied) postRunDetail = expiredRes.detail;
      } else if (effectiveSessionId) {
        const isHealthy =
          status === "succeeded" &&
          !rateLimited &&
          !job.timedOut &&
          !(
            typeof traceSummary.peakContextTokens === "number" &&
            traceSummary.peakContextTokens >= MAX_RESUME_CONTEXT_TOKENS
          );
        const cursorRes = await updateRequirementProviderSession(
          base,
          id,
          providerSessionKey,
          {
            harness: target.harness,
            model: target.model,
            sessionId: effectiveSessionId,
            lastSyncedRunId: runId,
            ...(latestReq?.state.specHash ? { lastSpecHash: latestReq.state.specHash } : {}),
            lastSyncedAt: endedAt,
            lastDispatchId: runId,
            dispatchSeq,
            healthy: isHealthy,
          },
          snap?.fingerprint ?? null,
        );
        if (cursorRes.applied) postRunDetail = cursorRes.detail;
      }
    }

    // L4 Turbo Worktree Pre-Warming: asynchronously prepare the isolated worktree right after a real `design` run
    // finishes so clicking "Approve" enters coding with zero worktree creation wait.
    if (
      status === "succeeded" &&
      input.action === "design" &&
      !host.commandBuilder &&
      process.env.WORKBENCH_DISABLE_PREWARM !== "1" &&
      postRunDetail?.state.stage === "planning" &&
      postRunDetail.state.designHash !== ""
    ) {
      try {
        const speedCfg = resolveEffectiveSpeedConfig(host.resolveProjectRouting(base));
        if (speedCfg.speedProfile === "turbo") {
          prewarmWorktreeInBackground(base, id, postRunDetail.state.kind === "bug" ? "fix" : "feat");
        }
      } catch {
        // Ignore routing lookup errors during best-effort pre-warm.
      }
    }
  } catch (error) {
    console.error(
      `[workbench] finalize failed for ${id}/${runId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    host.activeJobs.delete(runId);
    globalActiveRunIds.delete(runId);
  }

  // Decoupled fire-and-forget telemetry & ledger sidecars
  if (!shouldFallbackFromRpc && !shouldRetryPlainText && !sessionExpired) {
    const outcome: TelemetryOutcomeInput = {
      harness: target.harness,
      model: target.model,
      action: input.action,
      status,
      durationMs,
      quotaPool: poolInfo.quotaPool,
      rateLimited,
      timedOut: job.timedOut,
      modelFallback: job.modelFallback === true,
      modelUnavailable,
      now: endedAt,
      ...(traceSummary.usage?.totalTokens ? { tokens: traceSummary.usage.totalTokens } : {}),
      ...(traceSummary.usage?.cacheReadTokens ? { cacheReadTokens: traceSummary.usage.cacheReadTokens } : {}),
      apiCostUsd: traceSummary.cost.apiCostUsd,
      equivalentCostUsd: traceSummary.cost.equivalentCostUsd,
      toolCalls: traceSummary.toolCallsCount,
    };
    const ledgerEntry: RunLedgerEntry = {
      schemaVersion: 1,
      runId,
      projectRoot: base,
      requirementId: id,
      requirementTitle: (postRunDetail ?? latestReq ?? currentDetail).state.title,
      action: input.action,
      harness: target.harness,
      model: target.model,
      ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
      ...(job.modelFallback ? { modelFallback: true } : {}),
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      status,
      dispatchReason,
      handoffMode,
      startedAt,
      endedAt,
      durationMs,
      llmDurationMs: traceSummary.llmDurationMs,
      toolDurationMs: traceSummary.toolDurationMs,
      ...(traceSummary.ttftMs !== undefined ? { ttftMs: traceSummary.ttftMs } : {}),
      ...(traceSummary.usage ? { usage: traceSummary.usage, usageSource: "reported" as const } : {}),
      apiCostUsd: traceSummary.cost.apiCostUsd,
      equivalentCostUsd: traceSummary.cost.equivalentCostUsd,
      costSource: traceSummary.cost.costSource,
      turnsCount: traceSummary.turnsCount,
      toolCallsCount: traceSummary.toolCallsCount,
      toolErrorCount: traceSummary.toolErrorCount,
      compactionCount: traceSummary.compactionCount,
      ...(traceSummary.peakContextTokens !== undefined ? { peakContextTokens: traceSummary.peakContextTokens } : {}),
      contextWindow: traceSummary.contextWindow,
      ...(composition.truncatedSections.length > 0 ? { handoffTruncated: true } : {}),
      ...(rateLimited ? { rateLimited: true } : {}),
      ...(job.timedOut ? { timedOut: true } : {}),
      specChanged,
      codeChanged,
    };
    host.dispatchRunSidecars(outcome, ledgerEntry);
  }

  host.traceCollectors.delete(runId);

  host.emit({
    type: "agent.run.finished",
    root: base,
    requirementId: id,
    runId,
    action: input.action,
    harness: target.harness,
    model: target.model,
    ...(job.effectiveModel ? { effectiveModel: job.effectiveModel } : {}),
    ...(job.modelFallback ? { modelFallback: true } : {}),
    status,
    rateLimited,
    errorSummary,
    exitCode,
    durationMs,
    metrics: {
      ...traceSummary,
      quotaPool: poolInfo.quotaPool,
      billingMode: poolInfo.billingMode,
      specChanged,
      codeChanged,
    },
    at: endedAt,
  });
  host.emit({
    type: "workbench.updated",
    root: base,
    requirementId: id,
    runId,
    at: endedAt,
  });

  return continueWithAttentionFallback({
    continueRun: () =>
      continueRequirementRun({
        host, input, base, id, runId, target, job, tier, isAskTrack, poolInfo,
        shouldFallbackFromRpc, shouldRetryPlainText, sessionExpired, canRescueReviewFormat, nativeSessionId,
        bugPausedReason, postRunDetail, snap, unrelatedTimeoutFiles, autoHealPending, status,
        isDesignReview, parsedReview, readyForReview, noCodeChange, modelUnavailable, rateLimited, reviewParseFailed,
      }),
    onContinuationError: (error) => {
      // 续跑中枢自身异常按“未确认交棒”处理，由发射器重读权威状态并检查在途任务。
      console.warn(`[workbench] 续跑判定异常 ${id}/${runId}:`, error);
    },
    emitAttention: () =>
      emitAttentionIfNeeded(host, {
        base,
        id,
        runId,
        action: input.action,
        beforeSignature: job.attentionBeforeSignature ?? null,
        currentCodeSnapshotHash: snap?.fingerprint ?? null,
      }),
  });
}
