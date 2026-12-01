import type { RequirementState } from "../types/requirement.ts";
import type { CriteriaCoverage, ReviewValidity, ActionBanner, UiMessageParams, ApprovalStatus, AcceptanceGate, EvaluatedVerification } from "../types/validity.ts";
import { evaluateReviewReport } from "./review.ts";
import { canDirectApproveWithDecisions } from "./approval.ts";
import { deriveManualCheckPendingState } from "./acceptance.ts";
import { isEnvironmentVerificationFailure } from "./verification.ts";
import { deriveRequirementCompletion, completionProgress } from "../completion.ts";

function deriveReadyAcceptanceBanner(
  state: RequirementState,
  coverage: CriteriaCoverage,
  reviewValidity: ReviewValidity,
  hasVerifyCommands: boolean,
): {
  banner: ActionBanner;
  needsDecision: boolean;
  decisionReason: string | null;
  decisionReasonKey?: string;
  decisionReasonParams?: UiMessageParams;
} {
  const report = state.reviewReport;
  const rerunVerify = hasVerifyCommands
    ? [{ id: "run_all_verifications" as const, label: "重跑验证", labelKey: "core.action.rerunShort" }]
    : [];

  if (reviewValidity.effectiveState === "current" && report) {
    if (report.verdict === "block") {
      const highCnt = (report.findings ?? []).filter((f) => f.severity === "high").length;
      const medCnt = (report.findings ?? []).filter((f) => f.severity === "medium").length;
      const countTag = highCnt > 0 || medCnt > 0 ? `（高 ${highCnt} / 中 ${medCnt}）` : "";
      return {
        needsDecision: true,
        decisionReason: "审查建议阻塞",
        decisionReasonKey: "core.decision.reviewBlock",
        banner: {
          headline: `跨模型审查建议阻塞${countTag}：${report.summary}`,
          headlineKey: "core.banner.review.block",
          headlineParams: {
            counts: highCnt > 0 || medCnt > 0 ? { key: "core.review.counts", params: { high: highCnt, medium: medCnt } } : "",
            summary: report.summary,
          },
          tone: "danger",
          primaryAction: {
            id: "dispatch_fix_review",
            label: "让 Agent 按审查意见修复",
            labelKey: "core.action.dispatchFixReview",
          },
          secondaryActions: [
            { id: "dispatch_review", label: "重新审查", labelKey: "core.action.dispatchReview" },
            { id: "request_changes", label: "打回修改…", labelKey: "core.action.requestChanges" },
            { id: "accept", label: "忽略阻塞并验收…", labelKey: "core.action.ignoreBlockAccept" },
          ],
        },
      };
    }
    if (report.verdict === "concern") {
      return {
        needsDecision: true,
        decisionReason: "审查有关注点",
        decisionReasonKey: "core.decision.reviewConcern",
        banner: {
          headline: `跨模型审查存在关注点：${report.summary}`,
          headlineKey: "core.banner.review.concern",
          headlineParams: { summary: report.summary },
          tone: "warning",
          primaryAction: {
            id: "dispatch_fix_review",
            label: "按审查意见修复",
            labelKey: "core.action.fixPerReview",
          },
          secondaryActions: [
            { id: "accept", label: "接受风险并验收…", labelKey: "core.action.acceptRisk" },
            { id: "dispatch_review", label: "重新审查", labelKey: "core.action.dispatchReview" },
            { id: "request_changes", label: "打回修改…", labelKey: "core.action.requestChanges" },
          ],
        },
      };
    }
    return {
      needsDecision: true,
      decisionReason: "待最终验收",
      decisionReasonKey: "core.decision.finalAcceptance",
      banner: {
        headline: `验证与跨模型审查均已通过（${coverage.requiredPassed}/${coverage.requiredTotal}），可进行最终验收`,
        headlineKey: "core.banner.review.passed",
        headlineParams: { passed: coverage.requiredPassed, total: coverage.requiredTotal },
        tone: "success",
        primaryAction: { id: "accept", label: "验收通过", labelKey: "core.action.accept" },
        secondaryActions: [
          { id: "request_changes", label: "打回修改…", labelKey: "core.action.sendBack" },
          ...rerunVerify,
        ],
      },
    };
  }

  if (reviewValidity.effectiveState === "stale") {
    const wasBlocking = report?.verdict === "block";
    return {
      needsDecision: true,
      decisionReason: wasBlocking ? "阻塞审查已过期" : "审查已过期",
      decisionReasonKey: wasBlocking ? "core.decision.reviewBlock" : "core.decision.reviewStale",
      banner: {
        headline: wasBlocking
          ? `验证已通过（${coverage.requiredPassed}/${coverage.requiredTotal}），但上轮阻塞级（block）审查已过期，需复审或填理由放行`
          : `验证已通过（${coverage.requiredPassed}/${coverage.requiredTotal}），但跨模型审查已过期（${reviewValidity.reason ?? "代码或规范已变化"}）`,
        headlineKey: wasBlocking ? "core.banner.review.staleBlock" : "core.banner.review.stale",
        headlineParams: {
          passed: coverage.requiredPassed,
          total: coverage.requiredTotal,
          reason: reviewValidity.reasonKey
            ? { key: reviewValidity.reasonKey }
            : (reviewValidity.reason ?? ""),
        },
        tone: wasBlocking ? "danger" : "warning",
        primaryAction: {
          id: "dispatch_review",
          label: "重新跨模型审查",
          labelKey: "core.action.dispatchReview",
        },
        secondaryActions: [
          {
            id: "accept",
            label: wasBlocking ? "忽略阻塞并验收…" : "跳过复审直接验收",
            labelKey: wasBlocking ? "core.action.ignoreBlockAccept" : "core.action.skipReReviewAccept",
          },
          { id: "request_changes", label: "打回修改…", labelKey: "core.action.sendBack" },
          ...rerunVerify,
        ],
      },
    };
  }

  return {
    needsDecision: true,
    decisionReason: "待审查/验收",
    decisionReasonKey: "core.decision.reviewPending",
    banner: {
      headline: `所有必需验收条件已通过验证（${coverage.requiredPassed}/${coverage.requiredTotal}），建议先发起跨模型审查`,
      headlineKey: "core.banner.review.suggest",
      headlineParams: { passed: coverage.requiredPassed, total: coverage.requiredTotal },
      tone: "info",
      primaryAction: {
        id: "dispatch_review",
        label: "发起跨模型审查",
        labelKey: "core.action.dispatchReviewStart",
      },
      secondaryActions: [
        { id: "accept", label: "跳过审查直接验收", labelKey: "core.action.skipReviewAccept" },
        { id: "request_changes", label: "打回修改…", labelKey: "core.action.sendBack" },
        ...rerunVerify,
      ],
    },
  };
}

export function deriveActionBanner(
  state: RequirementState,
  approval: ApprovalStatus,
  coverage: CriteriaCoverage,
  gate: AcceptanceGate,
  reviewValidity: ReviewValidity = evaluateReviewReport(state, null),
  verifications: EvaluatedVerification[] = [],
  currentCodeSnapshotHash: string | null = null,
): {
  banner: ActionBanner;
  needsDecision: boolean;
  decisionReason: string | null;
  decisionReasonKey?: string;
  decisionReasonParams?: UiMessageParams;
} {
  const hasVerifyCommands = state.criteria.some((c) => Boolean(c.command));

  switch (state.stage) {
    case "planning": {
      const pendingDecisions = state.pendingDecisions ?? [];
      if (pendingDecisions.length > 0 && state.designHash !== "" && !state.lastFeedback) {
        const directCheck = canDirectApproveWithDecisions(state);
        return {
          needsDecision: true,
          decisionReason: "待拍板方案决策",
          decisionReasonKey: "core.decision.pendingDecisions",
          banner: {
            headline: `方案 v${state.designVersion} 存在 ${pendingDecisions.length} 项待拍板决策，请在下方决策卡片完成选择`,
            headlineKey: "core.banner.awaitApproval.decisions",
            headlineParams: { version: state.designVersion, count: pendingDecisions.length },
            tone: "warning",
            primaryAction: directCheck.allowed
              ? {
                  id: "approve_and_implement",
                  label: "采纳选择并批准实施",
                  labelKey: "core.action.approveImplement",
                }
              : null,
            secondaryActions: [
              { id: "request_changes", label: "提出修改意见…", labelKey: "core.action.requestChanges" },
            ],
          },
        };
      }
      if (state.designHash !== "" && !state.lastFeedback) {
        const hasRequired = state.criteria.some((c) => c.required);
        return {
          needsDecision: true,
          decisionReason: "方案待批准",
          decisionReasonKey: "core.decision.awaitingApproval",
          banner: {
            headline: `Agent 已提交技术方案 v${state.designVersion}（含 ${state.criteria.length} 项验收条件），请审阅`,
            headlineKey: "core.banner.awaitApproval.design",
            headlineParams: { version: state.designVersion, count: state.criteria.length },
            tone: "warning",
            primaryAction: {
              id: "approve_and_implement",
              label: "批准方案并开始实施",
              labelKey: "core.action.approveImplement",
              ...(!hasRequired ? { disabledReason: "至少需要 1 条必需验收条件才能批准进入编码" } : {}),
            },
            secondaryActions: [
              {
                id: "approve_only",
                label: "仅批准方案",
                labelKey: "core.action.approveOnly",
                ...(!hasRequired ? { disabledReason: "至少需要 1 条必需验收条件才能批准进入编码" } : {}),
              },
              { id: "request_changes", label: "提出修改意见…", labelKey: "core.action.requestChanges" },
            ],
          },
        };
      }
      if (state.lastFeedback) {
        return {
          needsDecision: false,
          decisionReason: null,
          banner: {
            headline: "已记录修改意见，等待 Agent 修订方案",
            headlineKey: "core.banner.designing.revising",
            tone: "info",
            primaryAction: {
              id: "dispatch_design",
              label: "通知 Agent 修订方案",
              labelKey: "core.action.notifyDesign",
            },
            secondaryActions: [
              { id: "authorize_fast_track", label: "快速通道：直接实施", labelKey: "core.action.fastTrack" },
            ],
          },
        };
      }
      if (state.kind === "bug") {
        return {
          needsDecision: false,
          decisionReason: null,
          banner: {
            headline: "Bug 已登记，授权后直接进入单段修复（复现定位 + 回归测试 + 修复）",
            headlineKey: "core.banner.bugDraft",
            tone: "neutral",
            primaryAction: {
              id: "authorize_fast_track",
              label: "开始修复",
              labelKey: "core.action.startBugFix",
            },
            secondaryActions: [
              { id: "dispatch_design", label: "转常规方案流程", labelKey: "core.action.convertPlanFirst" },
            ],
          },
        };
      }
      return {
        needsDecision: false,
        decisionReason: null,
        banner: {
          headline: "需求已保存，等待整理规范与方案",
          headlineKey: "core.banner.draft",
          tone: "neutral",
          primaryAction: {
            id: "dispatch_design",
            label: "让 Agent 整理并出方案",
            labelKey: "core.action.dispatchDesign",
          },
          secondaryActions: [
            { id: "authorize_fast_track", label: "快速通道：直接实施", labelKey: "core.action.fastTrack" },
          ],
        },
      };
    }

    case "coding": {
      if (state.needsHuman && state.needsHuman.source === "bug_pause") {
        return {
          needsDecision: true,
          decisionReason: "Bug 修复暂停待人工拍板",
          decisionReasonKey: "core.decision.bugPaused",
          banner: {
            headline: `Bug 修复已主动暂停，需人工介入：${state.needsHuman.reason}`,
            headlineKey: "core.banner.bugPaused",
            headlineParams: { reason: state.needsHuman.reason },
            tone: "warning",
            primaryAction: {
              id: "request_changes",
              label: "补充信息继续修…",
              labelKey: "core.action.bugSupplyInfo",
            },
            secondaryActions: [
              { id: "revise_plan", label: "转常规方案流程", labelKey: "core.action.convertPlanFirst" },
              { id: "dispatch_fix", label: "继续让 Agent 修复", labelKey: "core.action.dispatchFix" },
            ],
          },
        };
      }
      const failedCount = coverage.items.filter((i) => i.state === "failed").length;
      const staleCount = coverage.items.filter((i) => i.state === "stale").length;
      const latestRun = state.agentRuns && state.agentRuns.length > 0 ? state.agentRuns[state.agentRuns.length - 1] : null;
      const latestCodingRun = state.agentRuns
        ? [...state.agentRuns].reverse().find((r) => r.action === "implement" || r.action === "fix") ?? null
        : null;
      const stillAtBaseline =
        Boolean(state.baseline?.fingerprint) &&
        (!currentCodeSnapshotHash || currentCodeSnapshotHash === state.baseline!.fingerprint);
      if (
        latestCodingRun?.action === "implement" &&
        latestCodingRun.status === "succeeded" &&
        latestCodingRun.noCodeChange === true &&
        stillAtBaseline
      ) {
        const closeAction =
          gate.ok
            ? [{ id: "accept" as const, label: "确认无需改动并验收…", labelKey: "core.action.accept" }]
            : approval.valid && coverage.requiredTotal > 0
              ? [{ id: "accept_override" as const, label: "确认无需改动并关闭…", labelKey: "core.action.acceptWithOverride" }]
              : [];
        return {
          needsDecision: true,
          decisionReason: "未产出代码改动",
          decisionReasonKey: "core.decision.noCodeChange",
          banner: {
            headline: "编码运行已完成，但相对基线未产出任何代码改动，请人工核查",
            headlineKey: "core.banner.noCodeChange",
            tone: "warning",
            primaryAction: {
              id: "dispatch_implement",
              label: "继续让 Agent 实施",
              labelKey: "core.action.continueImplement",
            },
            secondaryActions: [
              ...(hasVerifyCommands && !gate.ok
                ? [{ id: "run_all_verifications" as const, label: "运行全部验证", labelKey: "core.action.runAll" }]
                : []),
              ...closeAction,
              { id: "request_changes", label: "打回修改…", labelKey: "core.action.requestChanges" },
            ],
          },
        };
      }
      if (gate.ok) {
        const ready = deriveReadyAcceptanceBanner(state, coverage, reviewValidity, hasVerifyCommands);
        if (state.needsHuman && state.reviewReport?.verdict !== "pass") {
          const escalateBtn =
            state.tier === "standard"
              ? [{ id: "escalate_sota" as const, label: "升级 SOTA 主程接管", labelKey: "core.action.escalateSota" }]
              : [];
          return {
            needsDecision: true,
            decisionReason: "需人工接管",
            decisionReasonKey: "core.decision.needsHuman",
            banner: {
              headline: `自动闭环已达上限，需人工接管：${state.needsHuman.reason}`,
              headlineKey: "core.banner.needsHuman",
              headlineParams: { reason: state.needsHuman.reason },
              tone: "danger",
              primaryAction:
                escalateBtn[0] ?? {
                  id: "revise_plan",
                  label: "退回修改方案",
                  labelKey: "core.action.revisePlan",
                },
              secondaryActions: [
                ...(escalateBtn.length > 0
                  ? [{ id: "revise_plan" as const, label: "退回修改方案", labelKey: "core.action.revisePlan" }]
                  : []),
                ...(ready.banner.primaryAction ? [ready.banner.primaryAction] : []),
                ...ready.banner.secondaryActions.filter((a) => a.id !== "revise_plan"),
              ],
            },
          };
        }
        return ready;
      }
      const escalateAction =
        state.tier === "standard"
          ? [{ id: "escalate_sota" as const, label: "升级 SOTA 主程接管", labelKey: "core.action.escalateSota" }]
          : [];
      const revisePlanAction = [
        { id: "revise_plan" as const, label: "退回修改方案", labelKey: "core.action.revisePlan" },
      ];
      if (state.needsHuman) {
        const overrideAction =
          approval.valid && coverage.requiredTotal > 0
            ? [{ id: "accept_override" as const, label: "带理由人工验收…", labelKey: "core.action.acceptWithOverride" }]
            : [];
        return {
          needsDecision: true,
          decisionReason: "需人工接管",
          decisionReasonKey: "core.decision.needsHuman",
          banner: {
            headline: `自动修复已达上限，需人工接管：${state.needsHuman.reason}`,
            headlineKey: "core.banner.needsHuman",
            headlineParams: { reason: state.needsHuman.reason },
            tone: "danger",
            primaryAction: escalateAction[0] ?? revisePlanAction[0]!,
            secondaryActions: [
              ...(escalateAction.length > 0 ? revisePlanAction : []),
              { id: "dispatch_fix", label: "让 Agent 修复失败项", labelKey: "core.action.dispatchFix" },
              ...(hasVerifyCommands
                ? [{ id: "run_all_verifications" as const, label: "重新运行验证", labelKey: "core.action.rerun" }]
                : []),
              ...overrideAction,
            ],
          },
        };
      }
      const manualPending = deriveManualCheckPendingState(
        state,
        approval,
        coverage,
        currentCodeSnapshotHash,
      );
      if (manualPending) {
        const pendingCount = manualPending.pendingItems.length;
        const pendingIds = manualPending.pendingIds.join(", ");
        const baseParams: UiMessageParams = { count: pendingCount, ids: pendingIds };
        const requestChangesAction = {
          id: "request_changes" as const,
          label: "打回修改…",
          labelKey: "core.action.sendBack",
        };
        const focusManualAction = {
          id: "focus_manual_checks" as const,
          label: "去完成人工核验",
          labelKey: "core.action.focusManualChecks",
        };
        const reviewReport = state.reviewReport;
        if (reviewValidity.effectiveState === "current" && reviewReport) {
          if (reviewReport.verdict === "block") {
            const highCnt = (reviewReport.findings ?? []).filter((f) => f.severity === "high").length;
            const medCnt = (reviewReport.findings ?? []).filter((f) => f.severity === "medium").length;
            const countTag = highCnt > 0 || medCnt > 0 ? `（高 ${highCnt} / 中 ${medCnt}）` : "";
            return {
              needsDecision: true,
              decisionReason: "审查建议阻塞",
              decisionReasonKey: "core.decision.reviewBlock",
              banner: {
                headline: `跨模型审查建议阻塞${countTag}：${reviewReport.summary}；另有 ${pendingCount} 项人工核验待确认（${pendingIds}）`,
                headlineKey: "core.banner.manualCheckPending.block",
                headlineParams: {
                  counts:
                    highCnt > 0 || medCnt > 0
                      ? { key: "core.review.counts", params: { high: highCnt, medium: medCnt } }
                      : "",
                  summary: reviewReport.summary,
                  ...baseParams,
                },
                tone: "danger",
                primaryAction: {
                  id: "dispatch_fix_review",
                  label: "让 Agent 按审查意见修复",
                  labelKey: "core.action.dispatchFixReview",
                },
                secondaryActions: [
                  focusManualAction,
                  { id: "dispatch_review", label: "重新审查", labelKey: "core.action.dispatchReview" },
                  requestChangesAction,
                ],
              },
            };
          }
          if (reviewReport.verdict === "concern") {
            return {
              needsDecision: true,
              decisionReason: "审查有关注点",
              decisionReasonKey: "core.decision.reviewConcern",
              banner: {
                headline: `跨模型审查存在关注点：${reviewReport.summary}；另有 ${pendingCount} 项人工核验待确认（${pendingIds}）`,
                headlineKey: "core.banner.manualCheckPending.concern",
                headlineParams: {
                  summary: reviewReport.summary,
                  ...baseParams,
                },
                tone: "warning",
                primaryAction: {
                  id: "dispatch_fix_review",
                  label: "按审查意见修复",
                  labelKey: "core.action.fixPerReview",
                },
                secondaryActions: [
                  focusManualAction,
                  { id: "dispatch_review", label: "重新审查", labelKey: "core.action.dispatchReview" },
                  requestChangesAction,
                ],
              },
            };
          }
          return {
            needsDecision: true,
            decisionReason: "待人工核验",
            decisionReasonKey: "core.decision.manualCheckPending",
            banner: {
              headline: `自动化验证与跨模型审查均已通过，剩余 ${pendingCount} 项人工核验待确认（${pendingIds}）`,
              headlineKey: "core.banner.manualCheckPending.reviewPassed",
              headlineParams: baseParams,
              tone: "warning",
              primaryAction: focusManualAction,
              secondaryActions: [requestChangesAction],
            },
          };
        }
        const reviewMissing = reviewValidity.effectiveState === "missing";
        if (!reviewMissing && state.reviewReport?.verdict === "block") {
          return {
            needsDecision: true,
            decisionReason: "阻塞审查已过期",
            decisionReasonKey: "core.decision.reviewBlock",
            banner: {
              headline: `自动化验证已通过，但上轮阻塞级（block）审查已过期；剩余 ${pendingCount} 项人工核验待确认（${pendingIds}），需复审或填理由放行`,
              headlineKey: "core.banner.manualCheckPending.staleBlock",
              headlineParams: baseParams,
              tone: "danger",
              primaryAction: {
                id: "dispatch_review",
                label: "重新跨模型审查",
                labelKey: "core.action.dispatchReview",
              },
              secondaryActions: [focusManualAction, requestChangesAction],
            },
          };
        }
        return {
          needsDecision: true,
          decisionReason: "待人工核验",
          decisionReasonKey: "core.decision.manualCheckPending",
          banner: {
            headline: `自动化验证已通过，剩余 ${pendingCount} 项人工核验待确认（${pendingIds}）`,
            headlineKey: "core.banner.manualCheckPending.verifyPassed",
            headlineParams: baseParams,
            tone: "warning",
            primaryAction: focusManualAction,
            secondaryActions: [
              {
                id: "dispatch_review",
                label: reviewMissing ? "发起跨模型审查" : "重新跨模型审查",
                labelKey: reviewMissing ? "core.action.dispatchReviewStart" : "core.action.dispatchReview",
              },
              requestChangesAction,
            ],
          },
        };
      }
      if (failedCount > 0) {
        const overrideAction =
          approval.valid && coverage.requiredTotal > 0
            ? [{ id: "accept_override" as const, label: "带理由人工验收…", labelKey: "core.action.acceptWithOverride" }]
            : [];
        const failedVerifications = verifications.filter((ev) => ev.effectiveState === "failed");
        const isEnvFailureOnly =
          failedVerifications.length > 0 && failedVerifications.every((ev) => isEnvironmentVerificationFailure(ev.record));
        if (isEnvFailureOnly) {
          return {
            needsDecision: true,
            decisionReason: "验证环境异常",
            decisionReasonKey: "core.decision.envFailure",
            banner: {
              headline: `有 ${failedCount} 项验证因环境/基础设施故障失败（命令不存在或执行超时），请排查环境后重跑`,
              headlineKey: "core.banner.envFailure",
              headlineParams: { count: failedCount },
              tone: "danger",
              primaryAction: hasVerifyCommands
                ? { id: "run_all_verifications", label: "重新运行验证", labelKey: "core.action.rerun" }
                : { id: "dispatch_fix", label: "让 Agent 修复失败项", labelKey: "core.action.dispatchFix" },
              secondaryActions: [
                ...(hasVerifyCommands
                  ? [{ id: "dispatch_fix" as const, label: "让 Agent 修复失败项", labelKey: "core.action.dispatchFix" }]
                  : []),
                ...escalateAction,
                ...overrideAction,
              ],
            },
          };
        }
        return {
          needsDecision: false,
          decisionReason: null,
          banner: {
            headline: `有 ${failedCount} 项验收条件验证失败，请修复后重新验证`,
            headlineKey: "core.banner.implementing.failed",
            headlineParams: { count: failedCount },
            tone: "danger",
            primaryAction: { id: "dispatch_fix", label: "让 Agent 修复失败项", labelKey: "core.action.dispatchFix" },
            secondaryActions: [
              ...escalateAction,
              ...(hasVerifyCommands
                ? [{ id: "run_all_verifications" as const, label: "重新运行验证", labelKey: "core.action.rerun" }]
                : []),
              ...overrideAction,
            ],
          },
        };
      }
      if (staleCount > 0) {
        return {
          needsDecision: false,
          decisionReason: null,
          banner: {
            headline: `代码或规范已变化，有 ${staleCount} 项验证结果已过期，需重新验证`,
            headlineKey: "core.banner.implementing.stale",
            headlineParams: { count: staleCount },
            tone: "warning",
            primaryAction: hasVerifyCommands
              ? { id: "run_all_verifications", label: "重新运行验证", labelKey: "core.action.rerun" }
              : { id: "dispatch_implement", label: "让 Agent 重新验证", labelKey: "core.action.agentReverify" },
            secondaryActions: hasVerifyCommands
              ? [{ id: "dispatch_implement", label: "继续让 Agent 实施", labelKey: "core.action.continueImplement" }]
              : [],
          },
        };
      }
      const lastRunFailed = latestRun?.status === "failed";
      const prefix = state.track === "fast_track" ? "快速通道已开启" : "方案已批准";
      const readyKey =
        state.track === "fast_track"
          ? "core.banner.implementing.readyFast"
          : "core.banner.implementing.readyApproved";
      return {
        needsDecision: false,
        decisionReason: null,
        banner: {
          headline: `${prefix} · 待完成开发并运行验证`,
          headlineKey: readyKey,
          tone: lastRunFailed ? "warning" : "info",
          primaryAction: {
            id: "dispatch_implement",
            label: latestRun ? "继续让 Agent 实施" : "开始实施",
            labelKey: latestRun ? "core.action.continueImplement" : "core.action.startImplement",
          },
          secondaryActions: [
            ...(lastRunFailed ? escalateAction : []),
            ...(hasVerifyCommands
              ? [{ id: "run_all_verifications" as const, label: "运行全部验证", labelKey: "core.action.runAll" }]
              : []),
          ],
        },
      };
    }

    case "done": {
      const completion = deriveRequirementCompletion(state);
      const progress = completionProgress(completion);
      return {
        needsDecision: false,
        decisionReason: null,
        banner: {
          headline: progress.text,
          headlineKey: progress.key,
          tone: completion.status === "complete" ? "success" : "info",
          primaryAction: null,
          secondaryActions: [{ id: "reopen", label: "重新打开", labelKey: "core.action.reopen" }],
        },
      };
    }

    case "cancelled":
      return {
        needsDecision: false,
        decisionReason: null,
        banner: {
          headline: `需求已取消${state.cancelReason ? `：${state.cancelReason}` : ""}`,
          headlineKey: state.cancelReason ? "core.banner.cancelledReason" : "core.banner.cancelled",
          ...(state.cancelReason ? { headlineParams: { reason: state.cancelReason } } : {}),
          tone: "neutral",
          primaryAction: null,
          secondaryActions: [{ id: "reopen", label: "重新打开", labelKey: "core.action.reopen" }],
        },
      };
  }
}
