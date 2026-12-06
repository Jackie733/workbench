import { isRecord, assertSafeExtensionKeys, isSafeText, TOKEN_ID_RE, isSafeInt } from "./primitives.ts";
import { GITHUB_REPO_RE, GIT_BRANCH_RE, GITEE_ENTERPRISE_RE } from "./git.ts";
import { type ProjectGitHubConfig, type ProjectGiteeConfig, type ProjectVerificationConfig, type ProjectWorktreeConfig, type ModelTarget, HARNESS_IDS, REASONING_EFFORTS, EXECUTION_SPEED_PROFILES, type ExecutionSpeedProfile, EXECUTION_AUTONOMY_MODES, type ExecutionAutonomyMode, type HarnessId, type ReasoningEffort, type RoutingConfig, type RoutingRole, type RoleRouteRule, ROUTING_ROLES, type ProjectMetadata, OUTPUT_LANGUAGES, type OutputLanguage } from "../types/project.ts";
import { WorkbenchError } from "../errors.ts";
import { SCHEMA_VERSION } from "../types/shared.ts";

function validateProjectGitHubConfig(raw: unknown): ProjectGitHubConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json github 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.github");
  if (raw.repo !== undefined && (typeof raw.repo !== "string" || !GITHUB_REPO_RE.test(raw.repo.trim()))) {
    throw new WorkbenchError("corrupt_record", "project.github.repo 格式不合法");
  }
  if (raw.autoCreateIssue !== undefined && typeof raw.autoCreateIssue !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.github.autoCreateIssue 必须是布尔值");
  }
  if (raw.autoSyncIssue !== undefined && typeof raw.autoSyncIssue !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.github.autoSyncIssue 必须是布尔值");
  }
  if (
    raw.defaultBaseBranch !== undefined &&
    (typeof raw.defaultBaseBranch !== "string" || !GIT_BRANCH_RE.test(raw.defaultBaseBranch.trim()) || raw.defaultBaseBranch.includes("//"))
  ) {
    throw new WorkbenchError("corrupt_record", "project.github.defaultBaseBranch 格式不合法");
  }
  return raw as unknown as ProjectGitHubConfig;
}

function validateProjectGiteeConfig(raw: unknown): ProjectGiteeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json gitee 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.gitee");
  if (raw.repo !== undefined && (typeof raw.repo !== "string" || !GITHUB_REPO_RE.test(raw.repo.trim()))) {
    throw new WorkbenchError("corrupt_record", "project.gitee.repo 格式不合法");
  }
  if (raw.enterprise !== undefined && (typeof raw.enterprise !== "string" || !GITEE_ENTERPRISE_RE.test(raw.enterprise.trim()))) {
    throw new WorkbenchError("corrupt_record", "project.gitee.enterprise 格式不合法");
  }
  if (
    raw.defaultBaseBranch !== undefined &&
    (typeof raw.defaultBaseBranch !== "string" || !GIT_BRANCH_RE.test(raw.defaultBaseBranch.trim()) || raw.defaultBaseBranch.includes("//"))
  ) {
    throw new WorkbenchError("corrupt_record", "project.gitee.defaultBaseBranch 格式不合法");
  }
  return raw as unknown as ProjectGiteeConfig;
}

function validateProjectVerificationConfig(raw: unknown): ProjectVerificationConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json verification 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.verification");
  if (raw.fastCommand !== undefined && !isSafeText(raw.fastCommand, 512, true)) {
    throw new WorkbenchError("corrupt_record", "project.verification.fastCommand 格式不合法");
  }
  if (raw.fullCommand !== undefined && !isSafeText(raw.fullCommand, 512, true)) {
    throw new WorkbenchError("corrupt_record", "project.verification.fullCommand 格式不合法");
  }
  if (raw.autoScreenshots !== undefined && typeof raw.autoScreenshots !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.verification.autoScreenshots 必须是布尔值");
  }
  return raw as unknown as ProjectVerificationConfig;
}

function validateProjectWorktreeConfig(raw: unknown): ProjectWorktreeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json worktree 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.worktree");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.worktree.enabled 必须是布尔值");
  }
  if (raw.copyFiles !== undefined) {
    if (
      !Array.isArray(raw.copyFiles) ||
      raw.copyFiles.length > 64 ||
      raw.copyFiles.some((f) => !isSafeText(f, 256))
    ) {
      throw new WorkbenchError("corrupt_record", "project.worktree.copyFiles 格式不合法");
    }
  }
  if (raw.setupScript !== undefined && !isSafeText(raw.setupScript, 2048, true)) {
    throw new WorkbenchError("corrupt_record", "project.worktree.setupScript 格式不合法");
  }
  if (raw.previewCommand !== undefined && !isSafeText(raw.previewCommand, 2048, true)) {
    throw new WorkbenchError("corrupt_record", "project.worktree.previewCommand 格式不合法");
  }
  return raw as unknown as ProjectWorktreeConfig;
}

function validateModelTarget(raw: unknown, label: string): ModelTarget {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", `${label} 必须是对象`);
  assertSafeExtensionKeys(raw, label);
  const rawHarness = typeof raw.harness === "string" ? raw.harness.trim() : "";
  const rawModel = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!(HARNESS_IDS as readonly string[]).includes(rawHarness)) {
    throw new WorkbenchError("corrupt_record", `${label}.harness 格式不合法: ${String(raw.harness)}`);
  }
  if (!isSafeText(rawModel, 200)) {
    throw new WorkbenchError("corrupt_record", `${label}.model 格式不合法`);
  }
  if (
    raw.reasoningEffort !== undefined &&
    (typeof raw.reasoningEffort !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(raw.reasoningEffort))
  ) {
    throw new WorkbenchError("corrupt_record", `${label}.reasoningEffort 格式不合法`);
  }
  return {
    harness: rawHarness as HarnessId,
    model: rawModel,
    ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort as ReasoningEffort } : {}),
  };
}

export function validateProjectRoutingConfig(raw: unknown): RoutingConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json routing 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.routing");
  const rules = {} as Record<RoutingRole, RoleRouteRule>;
  for (const role of ROUTING_ROLES) {
    const rule = raw[role];
    if (!isRecord(rule)) {
      throw new WorkbenchError("corrupt_record", `project.routing.${role} 必须是对象`);
    }
    assertSafeExtensionKeys(rule, `project.routing.${role}`);
    const primary = validateModelTarget(rule.primary, `project.routing.${role}.primary`);
    if (!Array.isArray(rule.fallbacks) || rule.fallbacks.length > 6) {
      throw new WorkbenchError("corrupt_record", `project.routing.${role}.fallbacks 格式不合法`);
    }
    const fallbacks = rule.fallbacks.map((item, idx) =>
      validateModelTarget(item, `project.routing.${role}.fallbacks[${idx}]`),
    );
    rules[role] = { primary, fallbacks };
  }
  if (raw.autoReview !== undefined && typeof raw.autoReview !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.routing.autoReview 必须是布尔值");
  }
  if (raw.autoHeal !== undefined && typeof raw.autoHeal !== "boolean") {
    throw new WorkbenchError("corrupt_record", "project.routing.autoHeal 必须是布尔值");
  }
  if (
    raw.speedProfile !== undefined &&
    (typeof raw.speedProfile !== "string" || !(EXECUTION_SPEED_PROFILES as readonly string[]).includes(raw.speedProfile))
  ) {
    throw new WorkbenchError("corrupt_record", "project.routing.speedProfile 格式不合法");
  }
  if (
    raw.autonomyMode !== undefined &&
    (typeof raw.autonomyMode !== "string" || !(EXECUTION_AUTONOMY_MODES as readonly string[]).includes(raw.autonomyMode))
  ) {
    throw new WorkbenchError("corrupt_record", "project.routing.autonomyMode 格式不合法");
  }
  for (const boolKey of ["reuseDesignSession", "smartReviewSkip", "adaptiveEffort", "autoCascade"] as const) {
    if (raw[boolKey] !== undefined && typeof raw[boolKey] !== "boolean") {
      throw new WorkbenchError("corrupt_record", `project.routing.${boolKey} 必须是布尔值`);
    }
  }
  return {
    defaultLead: rules.defaultLead,
    sotaLead: rules.sotaLead,
    reviewer: rules.reviewer,
    ...(raw.autoReview !== undefined ? { autoReview: raw.autoReview } : {}),
    ...(raw.autoHeal !== undefined ? { autoHeal: raw.autoHeal } : {}),
    ...(raw.speedProfile !== undefined ? { speedProfile: raw.speedProfile as ExecutionSpeedProfile } : {}),
    ...(raw.autonomyMode !== undefined ? { autonomyMode: raw.autonomyMode as ExecutionAutonomyMode } : {}),
    ...(raw.reuseDesignSession !== undefined ? { reuseDesignSession: raw.reuseDesignSession as boolean } : {}),
    ...(raw.smartReviewSkip !== undefined ? { smartReviewSkip: raw.smartReviewSkip as boolean } : {}),
    ...(raw.adaptiveEffort !== undefined ? { adaptiveEffort: raw.adaptiveEffort as boolean } : {}),
    ...(raw.autoCascade !== undefined ? { autoCascade: raw.autoCascade as boolean } : {}),
  };
}

export function validateProjectMetadata(raw: unknown): ProjectMetadata {
  if (!isRecord(raw)) throw new WorkbenchError("corrupt_record", "project.json 必须是对象");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new WorkbenchError("unsupported_schema", `不支持的 project.json 版本: ${String(raw.schemaVersion)}`);
  }
  assertSafeExtensionKeys(raw, "project.json");
  if (
    typeof raw.projectId !== "string" ||
    !TOKEN_ID_RE.test(raw.projectId) ||
    !isSafeText(raw.name, 200) ||
    !isSafeInt(raw.nextNumber, 1) ||
    (raw.privacyMode !== "local" && raw.privacyMode !== "tracked") ||
    (raw.outputLanguage !== undefined && !OUTPUT_LANGUAGES.includes(raw.outputLanguage as OutputLanguage)) ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeInt(raw.updatedAt, 0)
  ) {
    throw new WorkbenchError("corrupt_record", "project.json 字段不合法");
  }
  const routing = validateProjectRoutingConfig(raw.routing);
  validateProjectGitHubConfig(raw.github);
  validateProjectGiteeConfig(raw.gitee);
  validateProjectVerificationConfig(raw.verification);
  validateProjectWorktreeConfig(raw.worktree);
  const meta = raw as unknown as ProjectMetadata;
  return routing ? { ...meta, routing } : meta;
}
