import { randomUUID } from "node:crypto";
import { WorkbenchError } from "../errors.ts";
import { mutateRequirement } from "../store.ts";
import {
  MAX_AGENT_RUNS,
  REVIEW_VERDICTS,
  type AgentRunRecord,
  type DesignReviewReport,
  type RequirementDetail,
  type ReviewFinding,
  type ReviewReport,
  type ReviewVerdict,
  type RunBillingMode,
  type RunCostSummary,
  type RunTokenUsage,
} from "../types.ts";
import { sanitizeOutput, validateAgentRunRecord } from "../validate.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

export async function startAgentRun(
  root: string,
  id: string,
  recordInput: AgentRunRecord,
  currentCodeSnapshotHash?: string | null,
): Promise<RequirementDetail> {
  const record = validateAgentRunRecord(recordInput);
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    const prev = state.agentRuns ?? [];
    const next = [...prev.filter((r) => r.id !== record.id), record].slice(-MAX_AGENT_RUNS);
    const isHandoff = record.handoffMode === "fresh_handoff" || record.handoffMode === "native_resume";
    const handoffHint =
      record.handoffMode === "native_resume"
        ? "同构续接会话"
        : record.handoffMode === "fresh_handoff"
          ? "跨模型交接启动"
          : "首次调度";
    const event = makeEvent(
      now,
      isHandoff ? "agent_handoff" : "agent_run_started",
      "system",
      `${handoffHint} [${record.action}]：${record.harness}/${record.model}`,
      record.dispatchReason ? `调度原因：${record.dispatchReason}` : undefined,
      record.id,
    );
    return {
      runWrite: { record, rawLog: "" },
      state: {
        ...state,
        agentRuns: next,
        timeline: appendTimeline(state.timeline, event),
      },
    };
  });
  return toDetail(bundle, currentCodeSnapshotHash ?? null);
}

export async function finishAgentRun(
  root: string,
  id: string,
  runId: string,
  patch: {
    status: "succeeded" | "failed" | "cancelled";
    endedAt: number;
    exitCode: number | null;
    durationMs: number;
    nativeSessionId?: string;
    rateLimited?: boolean;
    effectiveModel?: string;
    modelFallback?: boolean;
    errorSummary?: string;
    quotaPool?: string;
    billingMode?: RunBillingMode;
    usage?: RunTokenUsage;
    usageSource?: AgentRunRecord["usageSource"];
    cost?: RunCostSummary;
    turnsCount?: number;
    toolCallsCount?: number;
    toolErrorCount?: number;
    compactionCount?: number;
    peakContextTokens?: number;
    contextWindow?: number;
    llmDurationMs?: number;
    toolDurationMs?: number;
    ttftMs?: number;
    specChanged?: boolean;
    specHashAfter?: string;
    codeChanged?: boolean;
    noCodeChange?: boolean;
    wipCommitHash?: string;
    tracePath?: string;
    contextPath?: string;
    traceTruncated?: boolean;
    healthWarnings?: string[];
  },
  rawLog: string,
  currentCodeSnapshotHash?: string | null,
): Promise<RequirementDetail> {
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    const prevRuns = state.agentRuns ?? [];
    const existing = prevRuns.find((r) => r.id === runId);
    if (!existing) {
      throw new WorkbenchError("not_found", `未找到运行记录 ${runId}`);
    }
    const updated: AgentRunRecord = validateAgentRunRecord({
      ...existing,
      status: patch.status,
      endedAt: patch.endedAt,
      exitCode: patch.exitCode,
      durationMs: patch.durationMs,
      ...(patch.nativeSessionId ? { nativeSessionId: patch.nativeSessionId } : {}),
      ...(patch.rateLimited !== undefined ? { rateLimited: patch.rateLimited } : {}),
      ...(patch.effectiveModel ? { effectiveModel: patch.effectiveModel } : {}),
      ...(patch.modelFallback !== undefined ? { modelFallback: patch.modelFallback } : {}),
      ...(patch.errorSummary ? { errorSummary: patch.errorSummary.slice(0, 600) } : {}),
      ...(patch.quotaPool ? { quotaPool: patch.quotaPool } : {}),
      ...(patch.billingMode ? { billingMode: patch.billingMode } : {}),
      ...(patch.usage ? { usage: patch.usage } : {}),
      ...(patch.usageSource ? { usageSource: patch.usageSource } : {}),
      ...(patch.cost ? { cost: patch.cost } : {}),
      ...(patch.turnsCount !== undefined ? { turnsCount: patch.turnsCount } : {}),
      ...(patch.toolCallsCount !== undefined ? { toolCallsCount: patch.toolCallsCount } : {}),
      ...(patch.toolErrorCount !== undefined ? { toolErrorCount: patch.toolErrorCount } : {}),
      ...(patch.compactionCount !== undefined ? { compactionCount: patch.compactionCount } : {}),
      ...(patch.peakContextTokens !== undefined ? { peakContextTokens: patch.peakContextTokens } : {}),
      ...(patch.contextWindow !== undefined ? { contextWindow: patch.contextWindow } : {}),
      ...(patch.llmDurationMs !== undefined ? { llmDurationMs: patch.llmDurationMs } : {}),
      ...(patch.toolDurationMs !== undefined ? { toolDurationMs: patch.toolDurationMs } : {}),
      ...(patch.ttftMs !== undefined ? { ttftMs: patch.ttftMs } : {}),
      ...(patch.specChanged !== undefined ? { specChanged: patch.specChanged } : {}),
      ...(patch.specHashAfter ? { specHashAfter: patch.specHashAfter } : {}),
      ...(patch.codeChanged !== undefined ? { codeChanged: patch.codeChanged } : {}),
      ...(patch.noCodeChange !== undefined ? { noCodeChange: patch.noCodeChange } : {}),
      ...(patch.wipCommitHash ? { wipCommitHash: patch.wipCommitHash } : {}),
      ...(patch.tracePath ? { tracePath: patch.tracePath } : {}),
      ...(patch.contextPath ? { contextPath: patch.contextPath } : {}),
      ...(patch.traceTruncated !== undefined ? { traceTruncated: patch.traceTruncated } : {}),
      ...(patch.healthWarnings?.length ? { healthWarnings: patch.healthWarnings.slice(0, 20) } : {}),
    });
    const nextRuns = prevRuns.map((r) => (r.id === runId ? updated : r)).slice(-MAX_AGENT_RUNS);
    const statusText = patch.status === "succeeded" ? "完成" : patch.status === "cancelled" ? "已终止" : "失败";
    const secText = `${(patch.durationMs / 1000).toFixed(1)}s`;
    const tokText = patch.usage?.totalTokens ? ` · ${patch.usage.totalTokens.toLocaleString()} tokens` : "";
    const toolText = patch.toolCallsCount ? ` · ${patch.toolCallsCount} 次工具` : "";
    const finishEvent = makeEvent(
      now,
      "agent_run_finished",
      "agent",
      `Agent 运行${statusText} [${updated.action}]：${updated.harness}/${updated.effectiveModel ?? updated.model}（${secText}${tokText}${toolText}）`,
      patch.errorSummary,
      runId,
    );
    return {
      runWrite: { record: updated, rawLog },
      state: {
        ...state,
        agentRuns: nextRuns,
        timeline: appendTimeline(state.timeline, finishEvent),
      },
    };
  });
  return toDetail(bundle, currentCodeSnapshotHash ?? null);
}

/** Records a cross-model code review report without bypassing human acceptance sovereignty. */
export async function recordReviewReport(
  root: string,
  id: string,
  input: {
    reviewerHarness: string;
    reviewerModel: string;
    verdict: ReviewVerdict;
    summary: string;
    markdown: string;
    findings?: ReviewFinding[];
    reviewedSpecHash: string;
    reviewedCodeSnapshotHash: string;
    reviewedCommit?: string;
    reviewerSessionId?: string;
  },
): Promise<RequirementDetail> {
  if (!REVIEW_VERDICTS.includes(input.verdict)) {
    throw new WorkbenchError("invalid_input", `无效的审查结论: ${String(input.verdict)}`);
  }
  const cleanFindings =
    Array.isArray(input.findings) && input.findings.length > 0
      ? input.findings.slice(0, 50).map((f, idx) => ({
          id: typeof f.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(f.id) ? f.id : `F-${idx + 1}`,
          severity: f.severity === "high" || f.severity === "medium" || f.severity === "low" ? f.severity : "medium",
          title: sanitizeOutput(String(f.title ?? "").trim(), 380).text.trim() || `问题 ${idx + 1}`,
          ...(typeof f.detail === "string" && f.detail.trim()
            ? { detail: sanitizeOutput(f.detail.trim(), 1800).text.trim() }
            : {}),
          ...(Array.isArray(f.criterionIds) && f.criterionIds.length > 0
            ? {
                criterionIds: f.criterionIds
                  .filter((c): c is string => typeof c === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(c))
                  .slice(0, 16),
              }
            : {}),
          ...(Array.isArray(f.files) && f.files.length > 0
            ? {
                files: f.files
                  .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                  .map((p) => sanitizeOutput(p.trim(), 480).text.trim())
                  .filter(Boolean)
                  .slice(0, 16),
              }
            : {}),
          ...(typeof f.suggestion === "string" && f.suggestion.trim()
            ? { suggestion: sanitizeOutput(f.suggestion.trim(), 1400).text.trim() }
            : {}),
        }))
      : undefined;
  const safeSummary = sanitizeOutput(input.summary.trim(), 1800).text.trim() || "已完成独立代码审查";
  const safeMarkdown = sanitizeOutput(input.markdown.trim(), 60 * 1024).text.trim() || safeSummary;
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    const report: ReviewReport = {
      id: `REV-${now}-${randomUUID().slice(0, 6)}`,
      reviewerHarness: input.reviewerHarness.trim(),
      reviewerModel: input.reviewerModel.trim(),
      verdict: input.verdict,
      summary: safeSummary,
      markdown: safeMarkdown,
      ...(cleanFindings && cleanFindings.length > 0 ? { findings: cleanFindings } : {}),
      reviewedSpecHash: input.reviewedSpecHash,
      reviewedCodeSnapshotHash: input.reviewedCodeSnapshotHash,
      ...(input.reviewedCommit && /^[0-9a-f]{7,64}$/i.test(input.reviewedCommit.trim())
        ? { reviewedCommit: input.reviewedCommit.trim() }
        : {}),
      ...(input.reviewerSessionId?.trim()
        ? { reviewerSessionId: input.reviewerSessionId.trim().slice(0, 256) }
        : {}),
      reviewedAt: now,
    };
    const verdictLabel = input.verdict === "pass" ? "建议通过" : input.verdict === "concern" ? "有关注点" : "建议阻塞修复";
    return {
      state: {
        ...state,
        reviewReport: report,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "review_submitted",
            "agent",
            `跨模型审查 [${report.reviewerHarness}/${report.reviewerModel}]：${verdictLabel}`,
            report.summary,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.reviewedCodeSnapshotHash);
}

/**
 * WB-22 / FLOW §1.3: records an independent heterogeneous design review report bound to specHash + designHash.
 * Strictly isolated from coding `reviewReport` and never mutates approval or stage.
 */
export async function recordDesignReviewReport(
  root: string,
  id: string,
  input: {
    reviewerHarness: string;
    reviewerModel: string;
    verdict: ReviewVerdict;
    summary: string;
    markdown: string;
    findings?: ReviewFinding[];
    reviewedSpecHash: string;
    reviewedDesignHash: string;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  if (!REVIEW_VERDICTS.includes(input.verdict)) {
    throw new WorkbenchError("invalid_input", `无效的方案评审结论: ${String(input.verdict)}`);
  }
  const cleanFindings =
    Array.isArray(input.findings) && input.findings.length > 0
      ? input.findings.slice(0, 50).map((f, idx) => ({
          id: typeof f.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(f.id) ? f.id : `DF-${idx + 1}`,
          severity: f.severity === "high" || f.severity === "medium" || f.severity === "low" ? f.severity : "medium",
          title: sanitizeOutput(String(f.title ?? "").trim(), 380).text.trim() || `方案建议 ${idx + 1}`,
          ...(typeof f.detail === "string" && f.detail.trim()
            ? { detail: sanitizeOutput(f.detail.trim(), 1800).text.trim() }
            : {}),
          ...(Array.isArray(f.criterionIds) && f.criterionIds.length > 0
            ? {
                criterionIds: f.criterionIds
                  .filter((c): c is string => typeof c === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(c))
                  .slice(0, 16),
              }
            : {}),
          ...(Array.isArray(f.files) && f.files.length > 0
            ? {
                files: f.files
                  .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                  .map((p) => sanitizeOutput(p.trim(), 480).text.trim())
                  .filter(Boolean)
                  .slice(0, 16),
              }
            : {}),
          ...(typeof f.suggestion === "string" && f.suggestion.trim()
            ? { suggestion: sanitizeOutput(f.suggestion.trim(), 1400).text.trim() }
            : {}),
        }))
      : undefined;

  const safeSummary = sanitizeOutput(input.summary.trim(), 1800).text.trim() || "已完成独立方案评审";
  const safeMarkdown = sanitizeOutput(input.markdown.trim(), 60 * 1024).text.trim() || safeSummary;
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    const report: DesignReviewReport = {
      id: `DREV-${now}-${randomUUID().slice(0, 6)}`,
      reviewerHarness: input.reviewerHarness.trim(),
      reviewerModel: input.reviewerModel.trim(),
      verdict: input.verdict,
      summary: safeSummary,
      markdown: safeMarkdown,
      ...(cleanFindings && cleanFindings.length > 0 ? { findings: cleanFindings } : {}),
      reviewedSpecHash: input.reviewedSpecHash,
      reviewedDesignHash: input.reviewedDesignHash,
      reviewedAt: now,
    };
    const verdictLabel = input.verdict === "pass" ? "方案通过" : input.verdict === "concern" ? "有关注点" : "建议修改方案";
    return {
      state: {
        ...state,
        designReviewReport: report,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "design_review_submitted",
            "agent",
            `异构方案评审 [${report.reviewerHarness}/${report.reviewerModel}]：${verdictLabel}`,
            report.summary,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}
