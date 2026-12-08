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
  /** Standard workhorse lead running conversational turns, planning, and auto-heal. */
  defaultLead: RoleRouteRule;
  /** Flagship SOTA lead used when the task is switched to SOTA tier. */
  sotaLead: RoleRouteRule;
  /** Independent heterogeneous reviewer for blind review after checks pass or on /review. */
  reviewer: RoleRouteRule;
  /** Automatically dispatch cross-model blind review after code changes pass checks (defaults to true). */
  autoReview?: boolean;
  /** Automatically attempt up to 2 fix rounds when auto checks fail (defaults to true). */
  autoHeal?: boolean;
  /** Execution speed & cost profile. */
  speedProfile?: ExecutionSpeedProfile;
  /** Default execution autonomy level. */
  autonomyMode?: ExecutionAutonomyMode;
  adaptiveEffort?: boolean;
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

export interface ProjectAutomationConfig {
  /** Automatically run configured project checks after a coding turn changes code (defaults to true). */
  autoCheck: boolean;
  /** Automatically heal failing compilation/test checks up to 2 rounds (defaults to true). */
  autoHeal: boolean;
  /** Automatically dispatch heterogeneous reviewer after checks pass; findings are posted to the chat for human decision (defaults to true). */
  autoReview: boolean;
}

export const DEFAULT_PROJECT_AUTOMATION: ProjectAutomationConfig = {
  autoCheck: true,
  autoHeal: true,
  autoReview: true,
};

export interface ProjectCheckCommand {
  id: string;
  name: string;
  command: string;
  /** Run automatically after code-modifying turns when autoCheck is enabled (defaults to true). */
  runOnAutoCheck?: boolean;
}

export interface ProjectChecksConfig {
  commands: ProjectCheckCommand[];
}

export interface ProjectGitHubConfig {
  repo?: string;
  defaultBaseBranch?: string;
}

export interface ProjectGiteeConfig {
  repo?: string;
  enterprise?: string;
  defaultBaseBranch?: string;
}

export interface ProjectWorktreeConfig {
  /** Default true for Git repos; tasks automatically allocate isolated worktrees on creation. */
  enabled?: boolean;
  /** Additional gitignored local files to copy into newly created worktrees (complements .worktreeinclude). */
  copyFiles?: string[];
  /** Optional shell command executed once inside a newly created worktree (e.g. offline install / CoW clone). */
  setupScript?: string;
  /** Optional shell command to start an interactive sandbox preview in codeRoot with PORT / WORKBENCH_PREVIEW_PORT / HOST=127.0.0.1 injected. */
  previewCommand?: string;
  /** Automatically recycle idle zero-change worktrees after this many hours (0 disables; defaults to 24). */
  autoCleanupIdleHours?: number;
}

export interface ProjectMetadata {
  schemaVersion: typeof SCHEMA_VERSION;
  projectId: string;
  name: string;
  privacyMode: PrivacyMode;
  outputLanguage?: OutputLanguage;
  routing?: RoutingConfig;
  automation?: ProjectAutomationConfig;
  checks?: ProjectChecksConfig;
  github?: ProjectGitHubConfig;
  gitee?: ProjectGiteeConfig;
  worktree?: ProjectWorktreeConfig;
  createdAt: number;
  updatedAt: number;
}
