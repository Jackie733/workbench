import type { SCHEMA_VERSION } from "./shared.ts";

export type PrivacyMode = "local" | "tracked";

export const OUTPUT_LANGUAGES = ["zh-CN", "en", "auto"] as const;

export type OutputLanguage = (typeof OUTPUT_LANGUAGES)[number];

export const GIT_REMOTE_PROVIDERS = ["github", "gitee"] as const;

export type GitRemoteProvider = (typeof GIT_REMOTE_PROVIDERS)[number];

export const HARNESS_IDS = ["codex", "qodercn", "opencode", "agy", "omp"] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const ROUTING_ROLES = ["defaultLead", "sotaLead", "reviewer"] as const;

export type RoutingRole = (typeof ROUTING_ROLES)[number];

export const EXECUTION_SPEED_PROFILES = ["standard", "turbo"] as const;

export type ExecutionSpeedProfile = (typeof EXECUTION_SPEED_PROFILES)[number];

export const EXECUTION_AUTONOMY_MODES = ["sandbox_auto", "full_auto", "cautious"] as const;

export type ExecutionAutonomyMode = (typeof EXECUTION_AUTONOMY_MODES)[number];

export interface ModelTarget {
  harness: HarnessId;
  model: string;
  reasoningEffort?: ReasoningEffort;
}

export interface RoleRouteRule {
  primary: ModelTarget;
  fallbacks: ModelTarget[];
}

export interface RoutingConfig {
  /** Standard workhorse lead running ask/design/implement/fix end-to-end. */
  defaultLead: RoleRouteRule;
  /** Flagship SOTA lead running complex/escalated tasks end-to-end (or auto-escalated in turbo cascade). */
  sotaLead: RoleRouteRule;
  /** Independent heterogeneous reviewer for blind review after verification passes. */
  reviewer: RoleRouteRule;
  /** Automatically dispatch cross-model blind review after coding verification passes (defaults to true). */
  autoReview?: boolean;
  /** Automatically resume same session to fix failing verification commands after implement/fix exit 0 (defaults to true). */
  autoHeal?: boolean;
  /** Execution speed & cost profile: "turbo" enables session reuse, adaptive effort, fast-first cascade, and small-diff review skip. */
  speedProfile?: ExecutionSpeedProfile;
  /** Execution autonomy level: "sandbox_auto" (default, 0-popup inside worktree/sandbox), "full_auto" (never block on human), or "cautious" (strict command allowlist). */
  autonomyMode?: ExecutionAutonomyMode;
  /** Fine-grained override: allow reusing a healthy same-model `design` session on first `implement`. */
  reuseDesignSession?: boolean;
  /** Fine-grained override: skip auto-review for small, low-risk, test-verified diffs (manual review remains available). */
  smartReviewSkip?: boolean;
  /** Fine-grained override: dynamically calibrate reasoningEffort by action, complexity, and retry attempt. */
  adaptiveEffort?: boolean;
  /** Fine-grained override: route low-complexity/initial steps to faster/cheaper models and auto-escalate on failure. */
  autoCascade?: boolean;
}

export const DEFAULT_PROJECT_ROUTING: RoutingConfig = {
  defaultLead: {
    primary: { harness: "qodercn", model: "Qwen4-Max" },
    fallbacks: [
      { harness: "codex", model: "gpt-6.1-terra" },
      { harness: "opencode", model: "opencode/deepseek-v4.1-flash-free" },
    ],
  },
  sotaLead: {
    primary: { harness: "codex", model: "gpt-6.2-astra", reasoningEffort: "high" },
    fallbacks: [
      { harness: "agy", model: "claude-opus-5-5", reasoningEffort: "high" },
      { harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" },
    ],
  },
  reviewer: {
    primary: { harness: "agy", model: "gemini-4-argon" },
    fallbacks: [
      { harness: "codex", model: "codex-auto-review" },
      { harness: "qodercn", model: "Qwen4-Max" },
    ],
  },
  autoReview: true,
  autoHeal: true,
};

export interface ProjectGitHubConfig {
  repo?: string;
  autoCreateIssue?: boolean;
  autoSyncIssue?: boolean;
  defaultBaseBranch?: string;
}

export interface ProjectGiteeConfig {
  /** Gitee repository slug (owner/repo); auto-detected from origin remote when omitted. */
  repo?: string;
  /** Gitee enterprise path (e.g. openstring) used to list enterprise issues without a repository binding. */
  enterprise?: string;
  /** Default PR target branch (e.g. master). */
  defaultBaseBranch?: string;
}

export interface ProjectVerificationConfig {
  fastCommand?: string;
  fullCommand?: string;
  autoScreenshots?: boolean;
}

export interface ProjectWorktreeConfig {
  /** Default true for Git repos; set false to opt out of automatic worktree isolation on entering coding. */
  enabled?: boolean;
  /** Additional gitignored local files to copy into newly created worktrees (complements .worktreeinclude). */
  copyFiles?: string[];
  /** Optional shell command executed once inside a newly created worktree (e.g. offline install / CoW clone). */
  setupScript?: string;
  /** Optional shell command to start an interactive sandbox preview in `codeRoot` with `PORT` / `WORKBENCH_PREVIEW_PORT` / `HOST=127.0.0.1` injected. */
  previewCommand?: string;
}

export interface ProjectMetadata {
  schemaVersion: typeof SCHEMA_VERSION;
  projectId: string;
  name: string;
  nextNumber: number;
  privacyMode: PrivacyMode;
  outputLanguage?: OutputLanguage;
  routing?: RoutingConfig;
  github?: ProjectGitHubConfig;
  gitee?: ProjectGiteeConfig;
  verification?: ProjectVerificationConfig;
  worktree?: ProjectWorktreeConfig;
  createdAt: number;
  updatedAt: number;
}
