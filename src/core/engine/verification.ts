import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { detectOmittedDiffContent, observeGitChanges, observeGitSnapshot } from "../git.ts";
import { resolveCodeRoot } from "../sandbox.ts";
import { pendingDeliverySettlement } from "../completion.ts";
import { mutateRequirement, readRequirementBundle } from "../store.ts";
import {
  ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION,
  MAX_ACCEPTANCE_DIFF_BYTES,
  MAX_SNAPSHOT_VERIFICATIONS,
  type AcceptanceSnapshot,
  type AcceptanceVerificationEvidence,
  type GitObservation,
  type RequirementDetail,
  type RequirementDiffView,
  type RequirementState,
  type ReviewDisposition,
  type ScreenshotBatch,
  type VerificationRecord,
} from "../types.ts";
import { normalizeReason, sanitizeOutput, validateScreenshotBatch, validateVerificationRecord } from "../validate.ts";
import {
  BASELINE_SCOPE_NOTE,
  WORKTREE_SCOPE_NOTE,
  detectTestTamperingSignals,
  evaluateRequirement,
  isManualCriterion,
} from "../validity.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

export async function recordVerification(
  root: string,
  id: string,
  input: {
    record: VerificationRecord;
    rawLog: string;
    currentCodeSnapshotHash?: string | null;
    /** 父需求收口前的可选总回归允许在 planning 阶段记录证据。 */
    allowPlanning?: boolean;
  },
): Promise<RequirementDetail> {
  const record = validateVerificationRecord(input.record);
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `终态需求（${state.stage}）不能记录新的验证结果`);
    }
    if (state.stage !== "coding" && !(input.allowPlanning === true && state.stage === "planning")) {
      throw new WorkbenchError(
        "approval_required",
        `当前阶段（${state.stage}）不能记录验证证据；必须先获得人类方案批准并进入编码阶段`,
      );
    }
    const criteriaById = new Map(state.criteria.map((c) => [c.id, c]));
    for (const criterionId of record.criterionIds) {
      const criterion = criteriaById.get(criterionId);
      if (!criterion) {
        throw new WorkbenchError("invalid_input", `验证关联的验收条件 ID 不存在: ${criterionId}`);
      }
      if (isManualCriterion(criterion)) {
        throw new WorkbenchError("invalid_input", `验收条件 ${criterionId} 为人工核验项，必须由人类手动勾选，禁止写入自动化验证记录`);
      }
    }

    const summary = record.passed
      ? `验证通过：${record.command}（${record.durationMs}ms）`
      : `验证失败：${record.command}（${record.timedOut ? "超时" : `退出码 ${record.exitCode ?? "未知"}`}）`;

    return {
      evidenceWrite: { record, rawLog: input.rawLog },
      state: {
        ...state,
        verifications: [...state.verifications, record],
        timeline: appendTimeline(state.timeline, makeEvent(now, "verified", "system", summary)),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? record.codeSnapshotHash);
}

export async function isUiRelatedRequirement(
  state: RequirementState,
  codeRoot: string,
  preObservedFiles?: ReadonlyArray<{ path: string }>,
): Promise<boolean> {
  if (state.uiRelated === true) return true;
  if (preObservedFiles) {
    return preObservedFiles.some((file) => file.path.startsWith("src/web/"));
  }
  try {
    const observed = await observeGitChanges(codeRoot, {
      sinceHead: state.baseline?.head ?? null,
      includeDiff: false,
      includeCommits: false,
    });
    return observed.files.some((file) => file.path.startsWith("src/web/"));
  } catch {
    return false;
  }
}

export async function recordScreenshotBatch(
  root: string,
  id: string,
  input: {
    batch: ScreenshotBatch;
    files?: Array<{ shotId: string; bytes: Buffer }>;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const batch = validateScreenshotBatch(input.batch);
  const files = input.files ?? [];
  const bundle = await mutateRequirement(root, id, undefined, (current, now) => {
    const { state } = current;
    if (state.stage === "done" || state.stage === "cancelled") {
      throw new WorkbenchError("invalid_transition", `终态需求（${state.stage}）不能记录新的截图证据`);
    }
    if (state.stage !== "coding") {
      throw new WorkbenchError(
        "approval_required",
        `当前阶段（${state.stage}）不能记录截图证据；仅编码阶段允许采集`,
      );
    }
    const existing = state.screenshotBatches ?? [];
    if (existing.some((item) => item.id === batch.id)) {
      throw new WorkbenchError("invalid_input", `截图批次 ID 已存在: ${batch.id}`);
    }
    const nextBatches = [...existing, batch];
    const evidenceKind = batch.source === "scenario" ? "需求场景截图" : "通用页面巡检截图";
    const summary =
      batch.status === "skipped"
        ? `已记录${evidenceKind}跳过：${batch.skipReason ?? "浏览器环境不可用"}`
        : batch.status === "partial"
          ? `${evidenceKind}部分完成（${batch.shots.length} 张），存在跳过项`
          : `已采集${evidenceKind}（${batch.shots.length} 张）`;
    return {
      screenshotWrite: { batch, files },
      state: {
        ...state,
        screenshotBatches: nextBatches,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(now, "screenshots_captured", batch.actor, summary, batch.skipReason ?? undefined),
        ),
      },
    };
  });

  return toDetail(bundle, input.currentCodeSnapshotHash ?? batch.codeSnapshotHash);
}

function selectSnapshotVerifications(
  evaluated: ReturnType<typeof evaluateRequirement>["verifications"],
  selectedIds: Set<string>,
): { items: AcceptanceVerificationEvidence[]; omittedCount: number } {
  const mapped: AcceptanceVerificationEvidence[] = evaluated.map((ev) => ({
    record: ev.record,
    effectiveState: ev.effectiveState,
    staleReason: ev.staleReason,
    selectedForAcceptance: selectedIds.has(ev.record.id),
  }));
  if (mapped.length <= MAX_SNAPSHOT_VERIFICATIONS) {
    return { items: mapped, omittedCount: 0 };
  }
  // Always keep every selected evidence record, filling remaining slots with the most recent runs.
  const keptIndices = new Set<number>();
  for (let i = 0; i < mapped.length; i++) {
    if (mapped[i]!.selectedForAcceptance && keptIndices.size < MAX_SNAPSHOT_VERIFICATIONS) {
      keptIndices.add(i);
    }
  }
  for (let i = mapped.length - 1; i >= 0 && keptIndices.size < MAX_SNAPSHOT_VERIFICATIONS; i--) {
    keptIndices.add(i);
  }
  const items = mapped.filter((_, idx) => keptIndices.has(idx));
  return { items, omittedCount: mapped.length - items.length };
}

function buildSnapshotGitObservation(snap: AcceptanceSnapshot): GitObservation {
  return {
    isGitRepo: snap.git.isGitRepo,
    head: snap.git.observedHead,
    fingerprint: snap.git.fingerprint,
    dirty: snap.git.dirty,
    files: snap.git.files,
    filesScope: snap.git.filesScope,
    diff: snap.git.diff,
    diffBytes: snap.git.diffBytes,
    diffTruncated: snap.git.diffTruncated,
    diffStatus: snap.git.diffStatus,
    diffReason: snap.git.reason,
    binaryFiles: snap.git.binaryFiles,
    omittedFiles: snap.git.omittedFiles,
    baselineRequested: snap.git.baselineRequested,
    baselineHead: snap.git.baselineHead,
    baselineAvailable: snap.git.baselineAvailable,
    commits: snap.git.commits,
    capturedAt: snap.git.capturedAt,
  };
}

/**
 * Returns diff evidence for a requirement. Done requirements default to their frozen acceptance
 * artifact (or explicit legacy-unavailable) without reading live Git unless `live: true` is passed.
 */
export async function getRequirementDiff(
  root: string,
  id: string,
  options: { live?: boolean; maxDiffBytes?: number } = {},
): Promise<RequirementDiffView> {
  const base = canonicalRoot(root);
  const bundle = readRequirementBundle(base, id);
  const { state } = bundle;

  if (state.stage === "done" && !options.live) {
    if (state.acceptance?.aggregate) {
      return {
        context: "aggregated",
        status: "unavailable",
        reason: "聚合收口没有独立的代码差异快照；请查看各子需求的验收证据",
        reasonKey: "core.diff.aggregateClose",
        acceptedAt: state.acceptance.acceptedAt,
        snapshotId: null,
        snapshotCapturedAt: null,
        scopeNote: null,
        observation: null,
      };
    }
    if (bundle.acceptanceSnapshotStatus === "available" && bundle.acceptanceSnapshot) {
      const snap = bundle.acceptanceSnapshot;
      const obs = buildSnapshotGitObservation(snap);
      return {
        context: "accepted",
        status: snap.git.diffStatus,
        reason: snap.git.reason,
        acceptedAt: state.acceptance?.acceptedAt ?? snap.acceptedAt,
        snapshotId: snap.id,
        snapshotCapturedAt: snap.capturedAt,
        scopeNote: snap.git.filesScope === "baseline-relative" ? BASELINE_SCOPE_NOTE : WORKTREE_SCOPE_NOTE,
        scopeNoteKey:
          snap.git.filesScope === "baseline-relative" ? "evidence.scope.baseline" : "evidence.scope.worktree",
        observation: obs,
      };
    }
    return {
      context: "legacy-unavailable",
      status: "unavailable",
      reason:
        bundle.acceptanceSnapshotReason ??
        "历史验收记录未固化代码差异快照，无法从当前工作区回溯",
      ...(bundle.acceptanceSnapshotReasonKey
        ? { reasonKey: bundle.acceptanceSnapshotReasonKey }
        : bundle.acceptanceSnapshotReason
          ? {}
          : { reasonKey: "core.diff.noSnapshot" }),
      ...(bundle.acceptanceSnapshotReasonParams ? { reasonParams: bundle.acceptanceSnapshotReasonParams } : {}),
      acceptedAt: state.acceptance?.acceptedAt ?? null,
      snapshotId: state.acceptance?.snapshot?.id ?? null,
      snapshotCapturedAt: state.acceptance?.snapshot?.capturedAt ?? null,
      scopeNote: null,
      observation: null,
    };
  }

  const codeRoot = resolveCodeRoot(base, id);
  const changes = await observeGitChanges(codeRoot, {
    sinceHead: state.baseline?.head ?? null,
    maxDiffBytes: options.maxDiffBytes ?? MAX_ACCEPTANCE_DIFF_BYTES,
  });
  let diffForTampering = changes.diff;
  if (changes.diffStatus === "captured" && changes.diffTruncated && changes.isGitRepo) {
    const testPaths = changes.files
      .map((f) => f.path)
      .filter((p) => /(?:^|\/)(?:__tests__\/.*|test_[^/]+\.py|.*_test\.go|.*\.(?:test|spec)\.[A-Za-z0-9]+)$/i.test(p) || p.endsWith(".rs"));
    if (testPaths.length > 0) {
      try {
        const diffArgs = changes.baselineAvailable && changes.baselineHead
          ? ["-C", codeRoot, "diff", "--no-color", changes.baselineHead, "--", ...testPaths.slice(0, 64)]
          : ["-C", codeRoot, "diff", "--no-color", "HEAD", "--", ...testPaths.slice(0, 64)];
        diffForTampering = execFileSync("git", diffArgs, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      } catch {
        // Fall back to truncated diff if targeted test diff fails.
      }
    }
  }
  const testTamperingSignals =
    changes.diffStatus === "captured" ? detectTestTamperingSignals(changes.files, diffForTampering) : [];
  return {
    context: "live",
    status: changes.diffStatus,
    reason: changes.diffReason,
    ...(changes.diffReasonKey ? { reasonKey: changes.diffReasonKey } : {}),
    ...(changes.diffReasonParams ? { reasonParams: changes.diffReasonParams } : {}),
    acceptedAt: null,
    snapshotId: null,
    snapshotCapturedAt: null,
    scopeNote: changes.filesScope === "baseline-relative" ? BASELINE_SCOPE_NOTE : changes.filesScope === "worktree" ? WORKTREE_SCOPE_NOTE : null,
    ...(changes.filesScope === "baseline-relative"
      ? { scopeNoteKey: "evidence.scope.baseline" }
      : changes.filesScope === "worktree"
        ? { scopeNoteKey: "evidence.scope.worktree" }
        : {}),
    observation: changes,
    ...(testTamperingSignals.length > 0 ? { testTamperingSignals } : {}),
  };
}

export async function acceptRequirement(
  root: string,
  id: string,
  input: {
    currentCodeSnapshotHash: string | null;
    expectedRevision?: number;
    note?: string;
    overrideReason?: string;
    acceptedRisks?: string[];
  },
): Promise<RequirementDetail> {
  if (!input.currentCodeSnapshotHash || !/^[a-f0-9]{64}$/.test(input.currentCodeSnapshotHash)) {
    throw new WorkbenchError("acceptance_gate_failed", "缺少有效的当前代码快照指纹，无法完成验收", {
      messageKey: "accept.errMissingSnapshotHash",
    });
  }
  const base = canonicalRoot(root);
  const snapshotHash = input.currentCodeSnapshotHash;
  const codeRoot = resolveCodeRoot(base, id);
  const codeRootKind = codeRoot !== base ? "sandbox" : "project";
  if (!fs.existsSync(codeRoot)) {
    throw new WorkbenchError("acceptance_gate_failed", "代码根目录不存在，无法捕获验收快照", {
      messageKey: "accept.errMissingCodeRoot",
    });
  }

  // Pre-flight gate & baseline-relative change capture outside the lock to keep lock hold minimal.
  const preBundle = readRequirementBundle(base, id);
  if (input.expectedRevision !== undefined && preBundle.state.revision !== input.expectedRevision) {
    throw new WorkbenchError(
      "revision_conflict",
      `版本冲突：期望 revision=${input.expectedRevision}，实际 revision=${preBundle.state.revision}`,
      {
        expectedRevision: input.expectedRevision,
        actualRevision: preBundle.state.revision,
        messageKey: "accept.errRevisionConflict",
        messageParams: {
          expected: input.expectedRevision,
          actual: preBundle.state.revision,
        },
      },
    );
  }
  if (preBundle.state.stage !== "coding") {
    throw new WorkbenchError("invalid_transition", `当前阶段（${preBundle.state.stage}）无法执行验收通过`, {
      messageKey: "accept.errInvalidStage",
      messageParams: { stage: preBundle.state.stage },
    });
  }
  const overrideReason = input.overrideReason?.trim()
    ? normalizeReason(input.overrideReason, "忽略审查阻塞/接受风险说明")
    : undefined;
  const preValidity = evaluateRequirement(preBundle.state, snapshotHash);
  const preNonWaivable =
    !preValidity.approval.valid || preValidity.coverage.requiredTotal === 0;
  if (!preValidity.acceptanceGate.ok && (preNonWaivable || !overrideReason)) {
    throw new WorkbenchError(
      "acceptance_gate_failed",
      `验收门禁未通过：${preValidity.acceptanceGate.blockers.join("；")}`,
      {
        blockers: preValidity.acceptanceGate.blockers,
        ...(preValidity.acceptanceGate.blockerRefs ? { blockerRefs: preValidity.acceptanceGate.blockerRefs } : {}),
      },
    );
  }
  if (
    (preValidity.reviewValidity.effectiveState === "current" || preValidity.reviewValidity.effectiveState === "stale") &&
    preBundle.state.reviewReport?.verdict === "block" &&
    !overrideReason
  ) {
    const isStaleBlock = preValidity.reviewValidity.effectiveState === "stale";
    throw new WorkbenchError(
      "acceptance_gate_failed",
      isStaleBlock
        ? "上一份跨模型审查为阻塞级（block）且因代码或规范变动已过期，跳过复审强行验收必须填写说明理由（overrideReason）"
        : "当前存在有效的阻塞级（block）跨模型审查意见，强行验收必须填写说明理由（overrideReason）",
      {
        reviewVerdict: "block",
        reviewState: preValidity.reviewValidity.effectiveState,
        messageKey: "accept.errReviewBlockRequiresOverride",
      },
    );
  }

  const baselineHead = preBundle.state.baseline?.head ?? null;
  const gitObs = await observeGitChanges(codeRoot, {
    sinceHead: baselineHead,
    maxDiffBytes: MAX_ACCEPTANCE_DIFF_BYTES,
  });

  if (gitObs.isGitRepo) {
    if (baselineHead && !gitObs.baselineAvailable) {
      throw new WorkbenchError(
        "acceptance_gate_failed",
        gitObs.diffReason ?? "验收基线在当前仓库中不可用，无法捕获可信的基线相对 Diff",
        {
          messageKey: gitObs.diffReasonKey ?? "accept.errBaselineUnavailable",
          ...(gitObs.diffReasonParams ? { messageParams: gitObs.diffReasonParams } : {}),
        },
      );
    }
    if (gitObs.diffStatus === "unavailable") {
      throw new WorkbenchError(
        "acceptance_gate_failed",
        gitObs.diffReason ?? "无法捕获验收代码差异快照",
        {
          messageKey: gitObs.diffReasonKey ?? "accept.errDiffUnavailable",
          ...(gitObs.diffReasonParams ? { messageParams: gitObs.diffReasonParams } : {}),
        },
      );
    }
    if (gitObs.fingerprint !== snapshotHash) {
      throw new WorkbenchError(
        "revision_conflict",
        "代码工作区在验收采集期间发生变化，请刷新状态与 Diff 后重试",
        { messageKey: "accept.errWorkspaceChanged" },
      );
    }
  } else if (baselineHead) {
    throw new WorkbenchError("acceptance_gate_failed", "目标目录已不再是 Git 仓库，无法捕获验收快照", {
      messageKey: "accept.errNotGitRepo",
    });
  }

  const sanitized = sanitizeOutput(gitObs.diff, MAX_ACCEPTANCE_DIFF_BYTES);
  const frozenDiff = gitObs.diffStatus === "captured" ? sanitized.text : "";
  const frozenDiffTruncated = gitObs.diffStatus === "captured" ? gitObs.diffTruncated || sanitized.truncated : false;
  const frozenOmitted =
    gitObs.diffStatus === "captured" ? detectOmittedDiffContent(frozenDiff) : { binaryFiles: [], omittedFiles: [] };

  const bundle = await mutateRequirement(base, id, input.expectedRevision, async (current, now) => {
    const { state } = current;
    if (state.stage !== "coding") {
      throw new WorkbenchError("invalid_transition", `当前阶段（${state.stage}）无法执行验收通过`, {
        messageKey: "accept.errInvalidStage",
        messageParams: { stage: state.stage },
      });
    }
    if ((state.baseline?.head ?? null) !== baselineHead) {
      throw new WorkbenchError("revision_conflict", "需求基线在验收期间发生变化，请刷新后重试", {
        messageKey: "accept.errBaselineChanged",
      });
    }

    const validity = evaluateRequirement(state, snapshotHash);
    const nonWaivable = !validity.approval.valid || validity.coverage.requiredTotal === 0;
    if (!validity.acceptanceGate.ok && (nonWaivable || !overrideReason)) {
      throw new WorkbenchError(
        "acceptance_gate_failed",
        `验收门禁未通过：${validity.acceptanceGate.blockers.join("；")}`,
        {
          blockers: validity.acceptanceGate.blockers,
          ...(validity.acceptanceGate.blockerRefs ? { blockerRefs: validity.acceptanceGate.blockerRefs } : {}),
        },
      );
    }
    if (
      (validity.reviewValidity.effectiveState === "current" || validity.reviewValidity.effectiveState === "stale") &&
      state.reviewReport?.verdict === "block" &&
      !overrideReason
    ) {
      const isStaleBlock = validity.reviewValidity.effectiveState === "stale";
      throw new WorkbenchError(
        "acceptance_gate_failed",
        isStaleBlock
          ? "上一份跨模型审查为阻塞级（block）且因代码或规范变动已过期，跳过复审强行验收必须填写说明理由（overrideReason）"
          : "当前存在有效的阻塞级（block）跨模型审查意见，强行验收必须填写说明理由（overrideReason）",
        {
          reviewVerdict: "block",
          reviewState: validity.reviewValidity.effectiveState,
          messageKey: "accept.errReviewBlockRequiresOverride",
        },
      );
    }

    if (gitObs.isGitRepo) {
      const postSnap = await observeGitSnapshot(codeRoot);
      if (!postSnap || postSnap.fingerprint !== snapshotHash) {
        throw new WorkbenchError(
          "revision_conflict",
          "代码工作区在验收提交期间发生变化，已拒绝落盘，请刷新后重试",
          { messageKey: "accept.errWorkspaceChangedOnSave" },
        );
      }
    }

    const passingIds = validity.verifications
      .filter((v) => v.effectiveState === "passed")
      .map((v) => v.record.id);
    const passingSet = new Set(passingIds);
    const note = input.note?.trim() ? normalizeReason(input.note, "验收备注") : undefined;
    const rawUserRisks = Array.isArray(input.acceptedRisks)
      ? input.acceptedRisks
          .filter((r): r is string => typeof r === "string")
          .map((r) => sanitizeOutput(r.trim(), 900).text.trim())
          .filter(Boolean)
      : [];
    const gateBlockersForAudit = !validity.acceptanceGate.ok ? validity.acceptanceGate.blockers : [];
    const mergedRisks = Array.from(new Set([...gateBlockersForAudit, ...rawUserRisks])).slice(0, 50);
    const acceptedRisks = mergedRisks.length > 0 ? mergedRisks : undefined;
    const reviewDisposition: ReviewDisposition | undefined =
      state.reviewReport || overrideReason
        ? {
            ...(state.reviewReport
              ? { reviewId: state.reviewReport.id, verdict: state.reviewReport.verdict }
              : {}),
            effectiveState: validity.reviewValidity.effectiveState,
            ...(acceptedRisks && acceptedRisks.length > 0 ? { acceptedRisks } : {}),
          }
        : undefined;
    const timelineDetailParts = [
      overrideReason ? `放行/风险接受理由：${overrideReason}` : "",
      acceptedRisks && acceptedRisks.length > 0 ? `已接受风险项（${acceptedRisks.length}）：${acceptedRisks.join("；")}` : "",
      note ?? "",
    ].filter(Boolean);
    const timelineDetail = timelineDetailParts.length > 0 ? timelineDetailParts.join("\n") : undefined;
    const { items: frozenVerifications, omittedCount } = selectSnapshotVerifications(
      validity.verifications,
      passingSet,
    );

    const snapshotId = `ACC-${now}-${randomUUID().slice(0, 6)}`;
    const snapshot: AcceptanceSnapshot = {
      schemaVersion: ACCEPTANCE_SNAPSHOT_SCHEMA_VERSION,
      id: snapshotId,
      requirementId: state.id,
      capturedAt: gitObs.capturedAt,
      acceptedAt: now,
      specHash: state.specHash,
      designHash: state.designHash,
      codeSnapshotHash: snapshotHash,
      codeRootKind,
      criteria: state.criteria.map((c) => ({ ...c })),
      coverage: validity.coverage.items.map((item) => ({
        criterion: { ...item.criterion },
        state: item.state,
        verificationIds: [...item.verificationIds],
        reason: item.reason,
      })),
      requiredTotal: validity.coverage.requiredTotal,
      requiredPassed: validity.coverage.requiredPassed,
      verifications: frozenVerifications,
      omittedVerificationCount: omittedCount,
      git: {
        diffStatus: gitObs.diffStatus,
        reason: gitObs.diffReason,
        isGitRepo: gitObs.isGitRepo,
        baselineRequested: gitObs.baselineRequested,
        baselineHead: gitObs.baselineHead,
        baselineAvailable: gitObs.baselineAvailable,
        observedHead: gitObs.head,
        fingerprint: gitObs.fingerprint,
        dirty: gitObs.dirty,
        files: gitObs.files,
        filesScope: gitObs.filesScope,
        commits: gitObs.commits,
        diff: frozenDiff,
        diffBytes: Buffer.byteLength(frozenDiff, "utf8"),
        diffTruncated: frozenDiffTruncated,
        maxDiffBytes: MAX_ACCEPTANCE_DIFF_BYTES,
        binaryFiles: frozenOmitted.binaryFiles,
        omittedFiles: frozenOmitted.omittedFiles,
        capturedAt: gitObs.capturedAt,
      },
      ...(state.screenshotBatches && state.screenshotBatches.length > 0
        ? {
            screenshots: state.screenshotBatches.map((batch) => ({
              ...batch,
              shots: batch.shots.map((shot) => ({ ...shot })),
            })),
          }
        : {}),
      contentDigest: "0".repeat(64),
    };

    return {
      acceptanceSnapshotWrite: { snapshot },
      state: {
        ...state,
        stage: "done",
        lastFeedback: null,
        needsHuman: null,
        acceptance: {
          acceptedAt: now,
          specHash: state.specHash,
          codeSnapshotHash: snapshotHash,
          verificationIds: passingIds,
          ...(note ? { note } : {}),
          ...(overrideReason ? { overrideReason } : {}),
          ...(reviewDisposition ? { reviewDisposition } : {}),
        },
        deliverySettlement: pendingDeliverySettlement(now),
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "accepted",
            "human",
            overrideReason
              ? `人工带理由验收通过（覆盖 ${validity.coverage.requiredPassed}/${validity.coverage.requiredTotal} 项必需条件 · 已记录风险放行）`
              : `人工验收通过（覆盖 ${validity.coverage.requiredPassed}/${validity.coverage.requiredTotal} 项必需条件）`,
            timelineDetail,
          ),
        ),
      },
    };
  });

  return toDetail(bundle, snapshotHash);
}
