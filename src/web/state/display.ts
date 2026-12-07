import type { AgentRunRecord, CompletionStatus, CriterionCoverageState, EffectiveVerificationState, RequirementCompletion, RequirementDiffView, RequirementSummary, ReviewVerdict, Stage, ValidityReport } from "../../core/types.ts";
import type { ReasoningEffort } from "../../hub/types.ts";
import { formatDateTime as formatDateTimeIn, formatRelativeTime, formatNumber, pluralMessage, readStorageItem, t, translateRef, type MessageKey, type MessageParams, type UiLanguage } from "../i18n.ts";

export interface StatusMeta {
  labels: Record<UiLanguage, string>;
  tone: string;
}

export const STAGE_META: Record<Stage, StatusMeta> = {
  planning: { labels: { "zh-CN": "规划中", en: "Planning" }, tone: "info" },
  coding: { labels: { "zh-CN": "研发中", en: "Coding" }, tone: "warning" },
  done: { labels: { "zh-CN": "已验收", en: "Accepted" }, tone: "success" },
  cancelled: { labels: { "zh-CN": "已取消", en: "Cancelled" }, tone: "neutral" },
};

export type AgentRunTone = "info" | "success" | "danger" | "neutral";

export const AGENT_RUN_TONE: Record<AgentRunRecord["status"], AgentRunTone> = {
  running: "info",
  succeeded: "success",
  failed: "danger",
  cancelled: "neutral",
};

export const COVERAGE_META: Record<CriterionCoverageState, StatusMeta> = {
  passed: { labels: { "zh-CN": "通过", en: "Passed" }, tone: "success" },
  failed: { labels: { "zh-CN": "失败", en: "Failed" }, tone: "danger" },
  stale: { labels: { "zh-CN": "需重跑", en: "Needs rerun" }, tone: "warning" },
  unverified: { labels: { "zh-CN": "未验证", en: "Unverified" }, tone: "neutral" },
  unavailable: { labels: { "zh-CN": "证据不可用", en: "Evidence unavailable" }, tone: "warning" },
};

export interface EvidenceDisplaySummary {
  isHistorical: boolean;
  tone: "success" | "warning" | "info";
  title: string;
  acceptedAtText: string | null;
  provenanceText: string;
  unavailableReason: string | null;
  truncationFlags: string[];
  scopeNote: string | null;
}

/** Formats shared accepted/legacy/live evidence provenance consistently for UI rendering & tests. */
export function describeEvidenceContext(
  validity: ValidityReport,
  diffView?: Pick<
    RequirementDiffView,
    | "context"
    | "status"
    | "reason"
    | "reasonKey"
    | "reasonParams"
    | "acceptedAt"
    | "snapshotId"
    | "scopeNote"
    | "scopeNoteKey"
    | "observation"
  > | null,
  language: UiLanguage = "zh-CN",
): EvidenceDisplaySummary {
  const p = validity.provenance;
  const acceptedAt = diffView?.acceptedAt ?? p.acceptedAt;
  const acceptedAtText = acceptedAt ? formatDateTimeIn(language, acceptedAt) : null;
  const obs = diffView?.observation ?? null;
  const truncationFlags: string[] = [];
  if (obs?.diffTruncated || p.diffTruncated) truncationFlags.push(t(language, "evidence.trunc.diff"));
  if ((obs?.binaryFiles?.length ?? 0) > 0) {
    truncationFlags.push(
      pluralMessage(language, obs!.binaryFiles.length, "evidence.trunc.binaryOne", "evidence.trunc.binaryOther", {
        count: formatNumber(language, obs!.binaryFiles.length),
      }),
    );
  }
  if ((obs?.omittedFiles?.length ?? 0) > 0) {
    truncationFlags.push(
      pluralMessage(language, obs!.omittedFiles.length, "evidence.trunc.omittedOne", "evidence.trunc.omittedOther", {
        count: formatNumber(language, obs!.omittedFiles.length),
      }),
    );
  }
  const scopeNote =
    p.scopeNoteKey || diffView?.scopeNoteKey
      ? t(language, (p.scopeNoteKey ?? diffView?.scopeNoteKey) as MessageKey)
      : (diffView?.scopeNote ?? p.scopeNote);

  const resolveEvidenceReason = (): string | null => {
    if (diffView?.reasonKey) {
      return localizedReason(diffView.reasonKey, diffView.reason ?? p.reason ?? null, language, diffView.reasonParams);
    }
    if (diffView?.status === "unavailable" && diffView.reason) {
      return localizedReason(undefined, diffView.reason, language, undefined);
    }
    return localizedReason(p.reasonKey, p.reason ?? diffView?.reason ?? null, language, p.reasonParams);
  };

  if (p.context === "accepted") {
    const shortSpec = p.specHash ? p.specHash.slice(0, 8) : "-";
    const shortSnap = p.codeSnapshotHash ? p.codeSnapshotHash.slice(0, 8) : "-";
    return {
      isHistorical: true,
      tone: "success",
      title: t(language, "evidence.title.accepted"),
      acceptedAtText,
      provenanceText: t(language, "evidence.provenance.accepted", {
        snapshot: p.snapshotId ?? "-",
        spec: shortSpec,
        code: shortSnap,
        count: formatNumber(language, p.verificationIds.length),
      }),
      unavailableReason: diffView?.status === "unavailable" ? resolveEvidenceReason() : null,
      truncationFlags,
      scopeNote,
    };
  }

  if (p.context === "aggregated") {
    const childCount = validity.aggregateClose?.childIds.length ?? 0;
    const evidenceHash = p.codeSnapshotHash ? p.codeSnapshotHash.slice(0, 8) : "-";
    return {
      isHistorical: true,
      tone: "success",
      title: t(language, "evidence.title.aggregated"),
      acceptedAtText,
      provenanceText: t(language, "evidence.provenance.aggregated", {
        count: formatNumber(language, childCount),
        hash: evidenceHash,
      }),
      unavailableReason: null,
      truncationFlags,
      scopeNote: null,
    };
  }

  if (p.context === "legacy-unavailable") {
    const shortSpec = p.specHash ? p.specHash.slice(0, 8) : "-";
    const shortSnap = p.codeSnapshotHash ? p.codeSnapshotHash.slice(0, 8) : "-";
    const reason = resolveEvidenceReason();
    const coverageSuffix = p.coverageReasonKey
      ? `${language === "en" ? "; " : "；"}${t(language, p.coverageReasonKey as MessageKey)}`
      : "";
    const unavailableReason = diffView?.status === "unavailable" || p.context === "legacy-unavailable"
      ? reason
        ? `${reason}${coverageSuffix}`
        : t(language, "evidence.unavailable.legacy")
      : null;
    return {
      isHistorical: true,
      tone: "warning",
      title:
        p.artifactStatus === "corrupt" || p.artifactStatus === "missing"
          ? t(language, "evidence.title.missing")
          : t(language, "evidence.title.legacy"),
      acceptedAtText,
      provenanceText: t(language, "evidence.provenance.legacy", {
        spec: shortSpec,
        code: shortSnap,
        count: formatNumber(language, p.verificationIds.length),
        source: p.coverageSource,
      }),
      unavailableReason,
      truncationFlags,
      scopeNote: null,
    };
  }

  return {
    isHistorical: false,
    tone: "info",
    title: t(language, "evidence.title.live"),
    acceptedAtText: null,
    provenanceText: t(language, "evidence.provenance.live", {
      spec: p.specHash?.slice(0, 8) ?? "-",
      code: p.codeSnapshotHash?.slice(0, 8) ?? (language === "en" ? "unknown" : "未知"),
    }),
    unavailableReason: diffView?.status === "unavailable" ? resolveEvidenceReason() : null,
    truncationFlags,
    scopeNote,
  };
}

function localizedReason(
  key: string | undefined | null,
  raw: string | null,
  language: UiLanguage,
  params?: MessageParams,
): string | null {
  const translated = translateRef(language, key, raw ?? "", params);
  if (translated) return translated;
  return language === "en" ? "Reason unavailable" : "原因不可用";
}

export const EVIDENCE_META: Record<EffectiveVerificationState, StatusMeta> = {
  passed: { labels: { "zh-CN": "当前有效通过", en: "Currently valid & passed" }, tone: "success" },
  failed: { labels: { "zh-CN": "验证失败", en: "Verification failed" }, tone: "danger" },
  stale: { labels: { "zh-CN": "已过期（代码/规范已变）", en: "Expired (code/spec changed)" }, tone: "warning" },
  unknown: { labels: { "zh-CN": "快照缺失", en: "Snapshot missing" }, tone: "warning" },
};

export const VERDICT_META: Record<ReviewVerdict, StatusMeta> = {
  pass: { labels: { "zh-CN": "建议通过", en: "Recommend pass" }, tone: "success" },
  concern: { labels: { "zh-CN": "存在关注点", en: "Concerns" }, tone: "warning" },
  block: { labels: { "zh-CN": "建议阻塞修改", en: "Recommend blocking changes" }, tone: "danger" },
};

export const EFFORT_LABEL_KEYS: Record<ReasoningEffort, MessageKey> = {
  minimal: "effort.minimal",
  low: "effort.low",
  medium: "effort.medium",
  high: "effort.high",
  xhigh: "effort.xhigh",
  max: "effort.max",
  ultra: "effort.ultra",
  auto: "effort.auto",
};

export function effortLabel(language: UiLanguage, effort: ReasoningEffort): string {
  return t(language, EFFORT_LABEL_KEYS[effort]);
}

export function initialTheme(): "light" | "dark" {
  const saved = readStorageItem("wb-theme");
  if (saved === "light" || saved === "dark") return saved;
  try {
    return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function relativeTime(ms: number, language: UiLanguage = "zh-CN"): string {
  return formatRelativeTime(language, ms);
}

export function formatDateTime(ms: number, language: UiLanguage = "zh-CN"): string {
  return formatDateTimeIn(language, ms);
}


const COMPLETION_LABEL_KEYS: Record<CompletionStatus, MessageKey> = {
  not_accepted: "stage.awaiting_acceptance",
  pending_delivery: "progress.pendingDelivery",
  pending_wrapup: "progress.pendingWrapup",
  complete: "progress.done",
  unknown: "progress.completionUnknown",
};

/** Present core completion; missing legacy fixture data is never proof of completion. */
export function completionLabel(completion: RequirementCompletion | undefined, language: UiLanguage = "zh-CN"): string {
  return t(language, COMPLETION_LABEL_KEYS[completion?.status ?? "unknown"]);
}

/** 去除与阶段徽章重复的进度文本，仅保留增量信息。 */
export function progressDetail(item: RequirementSummary, language: UiLanguage = "zh-CN"): string {
  switch (item.stage) {
    case "planning":
      return item.designVersion > 0
        ? t(language, "progress.designVersion", { version: item.designVersion })
        : "";
    case "coding":
      return item.requiredTotal > 0
        ? t(language, "progress.verify", { passed: item.requiredPassed, total: item.requiredTotal })
        : "";
    case "done":
      return completionLabel(item.completion, language);
    case "cancelled":
      return "";
  }
}

export function formatDurationHuman(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const m = Math.floor(totalSec / 60);
  const s = Math.floor(totalSec % 60);
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export function formatTokenCount(n: number | undefined | null): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatUsd(n: number | undefined | null): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function formatPercent(ratio: number | undefined | null): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) return "0%";
  return `${Math.round(Math.min(1, ratio) * 100)}%`;
}

export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
