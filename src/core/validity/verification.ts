import type { VerificationRecord } from "../types/evidence.ts";
import type { ChangedFile } from "../types/git.ts";
import type { RequirementState, Criterion } from "../types/requirement.ts";
import type { EvaluatedVerification, CriteriaCoverage, CriterionCoverageItem, UiMessageParams } from "../types/validity.ts";

/**
 * Classifies deterministic environment/infrastructure verification failures (missing binary or timeout)
 * that should NOT trigger blind model auto-heal loops.
 */
export function isEnvironmentVerificationFailure(record: VerificationRecord): boolean {
  if (record.passed) return false;
  if (record.timedOut) return true;
  return record.exitCode === 127 || record.exitCode === 126;
}

const TEST_FILE_PATH_RE = /(?:^|\/)(?:__tests__\/.*|test_[^/]+\.py|.*_test\.go|.*\.(?:test|spec)\.[A-Za-z0-9]+)$/i;

const TEST_SKIP_LINE_RE = /^\+(?!\+\+)(?:.*\b(?:describe|it|test|suite)\.(?:skip|only)\s*\(|.*\b(?:xit|xtest|xdescribe)\s*\(|.*@pytest\.mark\.skip\b|.*#\[\s*ignore\b|.*\bt\.(?:Skip|Skipf|SkipNow)\s*\()/;

const ASSERTION_CALL_RE = /\b(?:expect|assert|assertEquals|assertEqual|assertThrows|assert_eq!|assert_ne!|assert!)\s*\(/;

/**
 * Deterministically inspects changed files and diff hunks for signs of deleted tests,
 * newly skipped tests, or removed assertions without replacement. Advisory only.
 */
export function detectTestTamperingSignals(files: ChangedFile[], diff: string): string[] {
  const signals: string[] = [];
  const deletedTests = files
    .filter((f) => TEST_FILE_PATH_RE.test(f.path) && (f.status === "D" || f.status.startsWith("D")))
    .map((f) => f.path);
  if (deletedTests.length > 0) {
    signals.push(`删除了测试文件：${deletedTests.slice(0, 8).join("、")}`);
  }

  if (!diff.trim()) return signals;

  let currentFile = "";
  let inTestFile = false;
  let inRustCfgTest = false;
  const perFileAssertions = new Map<string, { removed: number; added: number }>();
  const skippedLocations: string[] = [];

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
      currentFile = m ? m[1]! : "";
      inTestFile = TEST_FILE_PATH_RE.test(currentFile);
      inRustCfgTest = false;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ ")) continue;
    if (!inTestFile && currentFile.endsWith(".rs") && /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(line)) {
      inRustCfgTest = true;
    }
    if (inTestFile || inRustCfgTest) {
      if (TEST_SKIP_LINE_RE.test(line)) {
        const label = currentFile || "diff";
        if (!skippedLocations.includes(label)) skippedLocations.push(label);
      }
      if (line.startsWith("-") && ASSERTION_CALL_RE.test(line)) {
        const counts = perFileAssertions.get(currentFile) ?? { removed: 0, added: 0 };
        counts.removed += 1;
        perFileAssertions.set(currentFile, counts);
      } else if (line.startsWith("+") && ASSERTION_CALL_RE.test(line)) {
        const counts = perFileAssertions.get(currentFile) ?? { removed: 0, added: 0 };
        counts.added += 1;
        perFileAssertions.set(currentFile, counts);
      }
    }
  }

  if (skippedLocations.length > 0) {
    signals.push(`新增跳过测试标记（skip/ignore）：${skippedLocations.slice(0, 8).join("、")}`);
  }
  const droppedAssertionFiles = [...perFileAssertions.entries()]
    .filter(([, counts]) => counts.removed >= 2 && counts.removed > counts.added)
    .map(([filePath, counts]) => `${filePath}（-${counts.removed}/+${counts.added}）`);
  if (droppedAssertionFiles.length > 0) {
    signals.push(`测试文件中净移除了断言：${droppedAssertionFiles.slice(0, 8).join("、")}`);
  }
  return signals;
}

export function evaluateVerifications(
  state: RequirementState,
  currentCodeSnapshotHash: string | null,
): EvaluatedVerification[] {
  return state.verifications.map((record) => {
    if (record.specHash !== state.specHash) {
      return {
        record,
        effectiveState: "stale",
        staleReason: "需求规范或验收条件已更新",
        staleReasonKey: "core.verify.specUpdated",
      };
    }
    if (!currentCodeSnapshotHash) {
      return record.passed
        ? {
            record,
            effectiveState: "unknown",
            staleReason: "无法读取当前代码快照，暂不能确认通过状态",
            staleReasonKey: "core.verify.noSnapshot",
          }
        : {
            record,
            effectiveState: "failed",
            staleReason: record.timedOut ? "执行超时" : `退出码 ${record.exitCode}`,
            ...(record.timedOut
              ? { staleReasonKey: "core.verify.timeout" }
              : { staleReasonKey: "core.verify.exitCode", staleReasonParams: { code: record.exitCode ?? "-" } }),
          };
    }
    if (record.codeSnapshotHash !== currentCodeSnapshotHash) {
      return {
        record,
        effectiveState: "stale",
        staleReason: "验证后代码已有新改动，需重跑验证",
        staleReasonKey: "core.verify.codeChanged",
      };
    }
    if (record.timedOut) {
      return { record, effectiveState: "failed", staleReason: "命令执行超时", staleReasonKey: "core.verify.timeoutCommand" };
    }
    if (record.passed) {
      return { record, effectiveState: "passed", staleReason: null };
    }
    return {
      record,
      effectiveState: "failed",
      staleReason: `退出码 ${record.exitCode ?? "未知"}`,
      staleReasonKey: "core.verify.exitCode",
      staleReasonParams: { code: record.exitCode ?? "-" },
    };
  });
}

export function isManualCriterion(criterion: Pick<Criterion, "kind" | "command" | "steps">): boolean {
  return criterion.kind === "manual" || (!criterion.command?.trim() && Boolean(criterion.steps?.trim()));
}

export function evaluateCriteriaCoverage(
  state: RequirementState,
  evaluatedVerifications: EvaluatedVerification[],
  currentCodeSnapshotHash: string | null = null,
): CriteriaCoverage {
  const items: CriterionCoverageItem[] = [];
  let requiredTotal = 0;
  let requiredPassed = 0;
  let optionalTotal = 0;
  let optionalPassed = 0;
  const manualChecksById = new Map((state.manualChecks ?? []).map((mc) => [mc.criterionId, mc]));
  const verificationsByCriterion = new Map<string, EvaluatedVerification[]>();
  for (const ev of evaluatedVerifications) {
    for (const cid of ev.record.criterionIds) {
      let bucket = verificationsByCriterion.get(cid);
      if (!bucket) {
        bucket = [];
        verificationsByCriterion.set(cid, bucket);
      }
      bucket.push(ev);
    }
  }

  for (const criterion of state.criteria) {
    const isManual = isManualCriterion(criterion);
    const manualCheck = manualChecksById.get(criterion.id);

    const matching = isManual ? [] : (verificationsByCriterion.get(criterion.id) ?? []);
    const verificationIds = matching.map((ev) => ev.record.id);
    const currentPass = matching.find((ev) => ev.effectiveState === "passed");
    const latest = matching.length > 0 ? matching[matching.length - 1]! : null;

    let coverageState: CriterionCoverageItem["state"] = "unverified";
    let reason: string | null = isManual ? "待人工核验并勾选确认" : "尚未运行验证";
    let reasonKey: string | undefined = isManual ? "core.coverage.manualUnverified" : "core.coverage.notRun";
    let reasonParams: UiMessageParams | undefined;

    if (isManual) {
      if (manualCheck?.checked) {
        if (
          manualCheck.specHash === state.specHash &&
          Boolean(currentCodeSnapshotHash) &&
          manualCheck.codeSnapshotHash === currentCodeSnapshotHash
        ) {
          coverageState = "passed";
          reason = null;
          reasonKey = undefined;
        } else {
          coverageState = "stale";
          reason =
            manualCheck.specHash !== state.specHash
              ? "需求规范或验收条件已更新，需重新人工核验"
              : "代码已有新改动，需重新人工核验";
          reasonKey =
            manualCheck.specHash !== state.specHash
              ? "core.coverage.manualStaleSpec"
              : "core.coverage.manualStaleCode";
        }
      }
    } else if (currentPass) {
      coverageState = "passed";
      reason = null;
      reasonKey = undefined;
    } else if (latest) {
      if (latest.effectiveState === "failed") {
        coverageState = "failed";
        reason = latest.staleReason;
        reasonKey = latest.staleReasonKey;
        reasonParams = latest.staleReasonParams;
      } else {
        coverageState = "stale";
        reason = latest.staleReason;
        reasonKey = latest.staleReasonKey;
        reasonParams = latest.staleReasonParams;
      }
    }

    if (criterion.required) {
      requiredTotal += 1;
      if (coverageState === "passed") requiredPassed += 1;
    } else {
      optionalTotal += 1;
      if (coverageState === "passed") optionalPassed += 1;
    }

    items.push({ criterion, state: coverageState, verificationIds, reason, ...(reasonKey ? { reasonKey } : {}), ...(reasonParams ? { reasonParams } : {}) });
  }

  return { items, requiredTotal, requiredPassed, optionalTotal, optionalPassed };
}
