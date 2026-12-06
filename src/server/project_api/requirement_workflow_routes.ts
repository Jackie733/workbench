import {
  acceptRequirement,
  appendBugRegressionCriteria,
  applyDecisionSelectionsToItems,
  approveDesign,
  authorizeFastTrack,
  getProjectStatus,
  getRequirement,
  requestChanges,
  revisePlan,
  saveDecisionSelections,
  setManualCriterionCheck,
  setRequirementNeedsHuman,
  submitDecisionsAndRevise,
  type DecisionSelectionInput,
} from "../../core/engine.ts";
import { WorkbenchError, type StructuredMessageRef } from "../../core/errors.ts";
import { canDirectApproveWithDecisions } from "../../core/validity.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { runAllVerifications, runVerification } from "../../core/runner.ts";
import { getSandboxForRequirement, resolveCodeRoot } from "../../core/sandbox.ts";
import { type CriterionInput } from "../../core/types.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../hub/types.ts";
import { isRecord } from "../../core/validate.ts";
import { createOrReuseWorktree, resetSandboxToBaseHead, syncRequirementMirrorToSandbox } from "../../core/worktree.ts";
import { ProjectApiContext, jsonResponse, readBody, readStringArray } from "./shared.ts";

export async function handleRequirementWorkflowRoutes(req: Request, url: URL, method: string, sub: string, id: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps, trySyncIssueMilestone } = ctx;
  if (method === "POST" && sub === "manual-check") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const detail = await setManualCriterionCheck(base, id, {
      criterionId: typeof body.criterionId === "string" ? body.criterionId : "",
      checked: body.checked !== false,
      note: typeof body.note === "string" ? body.note : undefined,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
    deps.broadcastUi({ type: "workbench.updated", reason: "manual.checked", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "PATCH" && sub === "decisions") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const selections: DecisionSelectionInput[] = Array.isArray(body.selections)
      ? body.selections
          .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
          .map((s) => ({
            id: String(s.id),
            ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
              ? { selectedOptionId: s.selectedOptionId }
              : {}),
            ...(typeof s.customAnswer === "string" || s.customAnswer === null
              ? { customAnswer: s.customAnswer }
              : {}),
          }))
      : [];
    const detail = await saveDecisionSelections(base, id, {
      selections,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
    deps.broadcastUi({ type: "workbench.updated", reason: "decisions.updated", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "decisions/revise") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const selections: DecisionSelectionInput[] | undefined = Array.isArray(body.selections)
      ? body.selections
          .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
          .map((s) => ({
            id: String(s.id),
            ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
              ? { selectedOptionId: s.selectedOptionId }
              : {}),
            ...(typeof s.customAnswer === "string" || s.customAnswer === null
              ? { customAnswer: s.customAnswer }
              : {}),
          }))
      : undefined;
    const out = await submitDecisionsAndRevise(base, id, {
      selections,
      note: typeof body.note === "string" ? body.note : undefined,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
    deps.broadcastUi({ type: "workbench.updated", reason: "decisions.revised", root: base, id, at: Date.now() });
    if (body.dispatchAgent === true) {
      const started = await deps.executor.startRun({
        root: base,
        requirementId: id,
        action: "design",
        message: out.feedback,
        anchorIds: out.unresolvedAnnotationIds,
        mode: "refine",
      });
      return jsonResponse({ ...out, detail: started.detail, run: started.run, target: started.target }, 202);
    }
    return jsonResponse(out);
  }

  if (method === "POST" && sub === "revise-plan") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const detail = await revisePlan(base, id, {
      reason: typeof body.reason === "string" ? body.reason : "",
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
    deps.broadcastUi({ type: "workbench.updated", reason: "plan.revised", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "approve") {
    const body = await readBody(req);
    const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
    const decisionSelections: DecisionSelectionInput[] | undefined = Array.isArray(body.decisionSelections)
      ? body.decisionSelections
          .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
          .map((s) => ({
            id: String(s.id),
            ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
              ? { selectedOptionId: s.selectedOptionId }
              : {}),
            ...(typeof s.customAnswer === "string" || s.customAnswer === null
              ? { customAnswer: s.customAnswer }
              : {}),
          }))
      : undefined;

    // Pre-validate stage, CAS revision, design presence, and decision/criteria gates BEFORE creating/resetting sandbox!
    const preDetail = getRequirement(base, id);
    if (preDetail.state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${preDetail.state.stage}）无法执行方案批准`);
    }
    if (expectedRevision !== undefined && preDetail.state.revision !== expectedRevision) {
      throw new WorkbenchError(
        "revision_conflict",
        `版本冲突：期望 revision=${expectedRevision}，实际 revision=${preDetail.state.revision}`,
        { requirementId: id, expectedRevision, currentRevision: preDetail.state.revision },
      );
    }
    if (!preDetail.designMarkdown.trim() || preDetail.state.designHash === "" || preDetail.state.designVersion < 1) {
      throw new WorkbenchError("approval_required", "尚未提交可批准的技术方案正文（design.md）");
    }
    const previewPending =
      preDetail.state.pendingDecisions && preDetail.state.pendingDecisions.length > 0 && decisionSelections
        ? applyDecisionSelectionsToItems(preDetail.state.pendingDecisions, decisionSelections, Date.now())
        : (preDetail.state.pendingDecisions ?? []);
    const previewDirectCheck = canDirectApproveWithDecisions({
      ...preDetail.state,
      ...(previewPending.length > 0 ? { pendingDecisions: previewPending } : {}),
    });
    if (!previewDirectCheck.allowed) {
      const code = preDetail.state.criteria.some((c) => c.required) ? "invalid_input" : "approval_required";
      throw new WorkbenchError(code, previewDirectCheck.reason ?? "当前不满足直接批准条件，请先修订方案", {
        ...(previewDirectCheck.reasonKey ? { messageKey: previewDirectCheck.reasonKey } : {}),
      });
    }

    const projectMeta = getProjectStatus(base).project;
    const baseSnap = await observeGitSnapshot(base);
    const wantsSandbox =
      body.createSandbox === true ||
      (body.createSandbox !== false && projectMeta?.worktree?.enabled !== false && Boolean(baseSnap?.head));
    let sandbox = getSandboxForRequirement(base, id);
    if (wantsSandbox) {
      sandbox = await createOrReuseWorktree(base, id, {
        branchPrefix: preDetail.state.kind === "bug" ? "fix" : "feat",
        ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
          ? { stackedOnReqId: body.stackedOnReqId.trim() }
          : {}),
        ...(body.ignoreSetupFailure === true ? { ignoreSetupFailure: true } : {}),
      });
    }
    if (body.resetSandbox === true && sandbox) {
      await resetSandboxToBaseHead(base, id);
    }
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    let detail = await approveDesign(base, id, {
      expectedRevision,
      baseline: snapshot,
      note: typeof body.note === "string" ? body.note : undefined,
      ...(decisionSelections ? { decisionSelections } : {}),
      resetSandbox: body.resetSandbox === true,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (sandbox) syncRequirementMirrorToSandbox(base, id, sandbox.worktreePath);
    deps.broadcastUi({ type: "workbench.updated", reason: "approved", root: base, id, at: Date.now() });
    // “批准并开始实施”必须在服务端原子完成：批准提交后立即启动实施运行。
    // 若只靠浏览器在批准响应返回后再发一次 /run，慢请求（如 Worktree setupScript）或断网会丢失第二次请求，
    // 导致需求停在“已批准但未实施”，按钮退化为“继续让 Agent 实施”。运行在批准请求内启动后，
    // 即使响应未能送达浏览器，Agent 仍会执行，界面可通过 WebSocket 的 agent.run.started 恢复运行态。
    if (body.autoImplement === true) {
      // 批准与普通 /run 共用同一套运行目标校验，确保用户选择的实施模型与思考强度不会在批准入口丢失。
      const harness = typeof body.harness === "string" && body.harness.trim() ? body.harness.trim() : undefined;
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
      const reasoningEffort =
        typeof body.reasoningEffort === "string" &&
        (REASONING_EFFORTS as readonly string[]).includes(body.reasoningEffort)
          ? (body.reasoningEffort as ReasoningEffort)
          : undefined;
      try {
        const started = await deps.executor.startRun({
          root: base,
          requirementId: id,
          action: "implement",
          ...(harness ? { harness } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        });
        detail = started.detail;
        return jsonResponse({
          detail,
          ...(sandbox ? { sandbox } : {}),
          run: started.run,
          target: started.target,
        });
      } catch {
        // Approval remains committed if starting implementation fails.
        return jsonResponse({
          detail,
          ...(sandbox ? { sandbox } : {}),
        });
      }
    }
    return jsonResponse({ detail, ...(sandbox ? { sandbox } : {}) });
  }

  if (method === "POST" && sub === "fast-track") {
    const body = await readBody(req);
    const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
    const preDetail = getRequirement(base, id);
    if (preDetail.state.stage !== "planning") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${preDetail.state.stage}）不能启用快速通道`);
    }
    if (expectedRevision !== undefined && preDetail.state.revision !== expectedRevision) {
      throw new WorkbenchError(
        "revision_conflict",
        `版本冲突：期望 revision=${expectedRevision}，实际 revision=${preDetail.state.revision}`,
        { requirementId: id, expectedRevision, currentRevision: preDetail.state.revision },
      );
    }

    const projectMeta = getProjectStatus(base).project;
    const baseSnap = await observeGitSnapshot(base);
    const wantsSandbox =
      body.createSandbox === true ||
      (body.createSandbox !== false && projectMeta?.worktree?.enabled !== false && Boolean(baseSnap?.head));
    let sandbox = getSandboxForRequirement(base, id);
    if (wantsSandbox) {
      sandbox = await createOrReuseWorktree(base, id, {
        branchPrefix: preDetail.state.kind === "bug" ? "fix" : "feat",
        ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
          ? { stackedOnReqId: body.stackedOnReqId.trim() }
          : {}),
        ...(body.ignoreSetupFailure === true ? { ignoreSetupFailure: true } : {}),
      });
    }
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await authorizeFastTrack(base, id, {
      expectedRevision,
      baseline: snapshot,
      note: typeof body.note === "string" ? body.note : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (sandbox) syncRequirementMirrorToSandbox(base, id, sandbox.worktreePath);
    deps.broadcastUi({ type: "workbench.updated", reason: "fast_tracked", root: base, id, at: Date.now() });
    return jsonResponse({ detail, ...(sandbox ? { sandbox } : {}) });
  }

  if (method === "POST" && sub === "bug-criteria") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const detail = await appendBugRegressionCriteria(base, id, {
      criteria: Array.isArray(body.criteria) ? (body.criteria as CriterionInput[]) : [],
      actor: body.actor === "agent" ? "agent" : "human",
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
    deps.broadcastUi({ type: "workbench.updated", reason: "bug.criteria_appended", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "bug-pause") {
    const body = await readBody(req);
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason) {
      throw new WorkbenchError("invalid_input", "请提供 Bug 暂停上报原因");
    }
    const preDetail = getRequirement(base, id);
    if (preDetail.state.kind !== "bug" || preDetail.state.stage !== "coding") {
      throw new WorkbenchError(
        "invalid_transition",
        `仅处于 coding 阶段的 Bug 需求允许执行暂停上报（当前：${preDetail.state.kind ?? "feature"} / ${preDetail.state.stage}）`,
      );
    }
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const detail = await setRequirementNeedsHuman(
      base,
      id,
      { source: "bug_pause", reason: reason.slice(0, 1000), at: Date.now() },
      snapshot?.fingerprint ?? null,
    );
    deps.broadcastUi({ type: "workbench.updated", reason: "bug.paused", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "design-review") {
    const body = await readBody(req);
    const current = getRequirement(base, id);
    if (current.state.stage !== "planning" || !current.state.designHash) {
      throw new WorkbenchError("invalid_transition", "仅在方案阶段且已存在技术方案正文时可发起异构方案评审");
    }
    const started = await deps.executor.startRun({
      root: base,
      requirementId: id,
      action: "review",
      ...(typeof body.harness === "string" && body.harness.trim() ? { harness: body.harness.trim() } : {}),
      ...(typeof body.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
      dispatchReasonOverride: "design_review",
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "design_review.started", root: base, id, at: Date.now() });
    return jsonResponse(started, 202);
  }

  if (method === "POST" && sub === "request-changes") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    const detail = await requestChanges(base, id, {
      feedback: typeof body.feedback === "string" ? body.feedback : "",
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    if (codeRoot !== base) {
      syncRequirementMirrorToSandbox(base, id, codeRoot);
    }
    deps.broadcastUi({ type: "workbench.updated", reason: "changes_requested", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "verify") {
    const body = await readBody(req);
    const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
    deps.broadcastUi({ type: "verify.started", root: base, id, at: Date.now() });
    try {
      if (body.all === true || typeof body.command !== "string") {
        const force = body.force !== false;
        const res = await runAllVerifications(base, id, { timeoutMs, force });
        deps.broadcastUi({ type: "workbench.updated", reason: "verified", root: base, id, at: Date.now() });
        return jsonResponse({ detail: res.detail, runs: res.runs.map((r) => r.record) });
      }
      const criterionIds = Array.isArray(body.criterionIds)
        ? body.criterionIds.filter((c): c is string => typeof c === "string")
        : [];
      const res = await runVerification(base, id, {
        command: body.command,
        criterionIds,
        timeoutMs,
      });
      deps.broadcastUi({ type: "workbench.updated", reason: "verified", root: base, id, at: Date.now() });
      return jsonResponse({ detail: res.detail, runs: [res.record] });
    } finally {
      deps.broadcastUi({ type: "verify.finished", root: base, id, at: Date.now() });
    }
  }

  if (method === "POST" && sub === "accept") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    let detail = await acceptRequirement(base, id, {
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
      overrideReason: typeof body.overrideReason === "string" ? body.overrideReason : undefined,
      acceptedRisks: readStringArray(body.acceptedRisks),
    });
    // Non-blocking review: once the human accepts, stop any in-flight read-only background review immediately.
    for (const activeRun of deps.executor.getActiveRuns(base)) {
      if (activeRun.requirementId === id && activeRun.action === "review") {
        deps.executor.cancelRun(activeRun.id);
      }
    }
    const projectMeta = getProjectStatus(base).project;
    let githubSyncWarning: string | undefined;
    let githubSyncWarningRef: StructuredMessageRef | undefined;
    if (
      detail.state.github?.provider !== "gitee" &&
      detail.state.github?.issue &&
      projectMeta?.github?.autoSyncIssue !== false
    ) {
      const synced = await trySyncIssueMilestone(
        base,
        detail,
        `需求 \`${id}\` 已通过人类最终验收（必需验收条件 ${detail.validity.coverage.requiredPassed}/${detail.validity.coverage.requiredTotal}${detail.state.acceptance?.snapshot ? ` · 快照 \`${detail.state.acceptance.snapshot.id}\`` : ""}）。`,
        { snapHash: snapshot?.fingerprint ?? null },
      );
      detail = synced.detail;
      githubSyncWarning = synced.warning;
      githubSyncWarningRef = synced.warningRef;
    }
    deps.broadcastUi({ type: "workbench.updated", reason: "accepted", root: base, id, at: Date.now() });
    return jsonResponse({
      detail,
      ...(githubSyncWarning ? { githubSyncWarning } : {}),
      ...(githubSyncWarningRef ? { githubSyncWarningRef } : {}),
    });
  }

  return null;
}
