import type { GiteeIssueFilter } from "../../core/gitee.ts";
import type { AttachmentMeta, GitRemoteProvider, OutputLanguage, PrivacyMode, RequirementKind, RequirementScope, RequirementTier, ReviewVerdict, Track } from "../../core/types.ts";
import type { RoutingConfig } from "../../hub/types.ts";
import type { BrowseResponse, GiteeIssueListItem } from "../api.ts";

export type Scope = Exclude<RequirementScope, "archived"> | "decisions";
export type MainView = "workspace" | "insights";
export type WorkspaceTab = "spec" | "diff" | "changes" | "timeline" | "audit";
export type DrawerTab = "discuss" | "console" | "diff";
export type ProjectSortMode = "attention" | "recent" | "name" | "added";
export type ProjectGroupMode = "none" | "status";
export type DiffViewMode = "split" | "unified";
export type SettingsTab = "routing" | "verification" | "repository" | "global" | "project";

export interface CriterionDraft {
  id: string;
  description: string;
  required: boolean;
  kind?: "command" | "manual";
  command: string;
  steps?: string;
}

export type ModalState =
  | null
  | { kind: "requirement_restore"; projectId: string; id: string }
  | {
      kind: "new_req";
      goal: string;
      reqKind?: RequirementKind;
      tier?: RequirementTier;
      mode?: "create" | "import_issue";
      issueRef?: string;
      giteeFilter?: GiteeIssueFilter;
      giteeStatuses?: string[];
      giteeProjects?: string[];
      giteeSearch?: string;
      selectedGiteeIssue?: GiteeIssueListItem | null;
      createGitHubIssue?: boolean;
      createSandbox?: boolean;
      stackedOnReqId?: string;
      attachments?: AttachmentMeta[];
    }
  | { kind: "feedback"; feedback: string; dispatchAgent: boolean }
  | { kind: "revise_plan"; reason: string; dispatchAgent: boolean }
  | { kind: "accept"; reason: string; openDeliverAfter?: boolean }
  | {
      kind: "accept_override";
      verdict: ReviewVerdict | "stale" | "missing";
      summary: string;
      reason: string;
      acceptedRisks: string[];
      openDeliverAfter?: boolean;
    }
  | { kind: "lifecycle"; action: "cancel" | "reopen"; reason: string; preserveApproval?: boolean }
  | {
      kind: "add_project";
      browse: BrowseResponse | null;
      pathInput: string;
      nameInput: string;
      initPrivacy: PrivacyMode | "none";
    }
  | {
      kind: "edit_project";
      projectId: string;
      originalName: string;
      originalRoot: string;
      nameInput: string;
      pathInput: string;
      browse: BrowseResponse | null;
    }
  | {
      kind: "routing";
      tab?: SettingsTab;
      draft: RoutingConfig | null;
      hubLangDraft?: OutputLanguage;
      giteeTokenDraft?: string;
      clearGiteeToken?: boolean;
      projLangDraft?: OutputLanguage | "inherit";
      projProviderDraft?: GitRemoteProvider;
      ghRepoDraft?: string;
      ghBaseBranchDraft?: string;
      ghAutoCreateDraft?: boolean;
      ghAutoSyncDraft?: boolean;
      giteeRepoDraft?: string;
      giteeEnterpriseDraft?: string;
      giteeBaseBranchDraft?: string;
      fastCmdDraft?: string;
      fullCmdDraft?: string;
      autoScreenshotsDraft?: boolean;
      worktreeEnabledDraft?: boolean;
      worktreeSetupScriptDraft?: string;
      worktreeCopyFilesDraft?: string;
      worktreePreviewCommandDraft?: string;
    }
  | {
      kind: "spawn_children";
      parentId: string;
      items: Array<{ title: string; goal: string }>;
      track: Track;
    }
  | { kind: "annotate_anchor"; anchor: string; message: string; mode: "ask" | "refine" }
  | { kind: "handoff_preview"; markdown: string }
  | {
      kind: "deliver";
      commitMessage: string;
      selectedFiles: string[];
      note: string;
      createPr?: boolean;
      deliveryMode?: "local" | "pr" | "local_merge";
      branchName?: string;
      baseBranch?: string;
      prTitle?: string;
      forceWithLease?: boolean;
    }
  | {
      kind: "link_issue";
      requirementId: string;
      provider?: GitRemoteProvider;
      mode: "create" | "link";
      issueRef: string;
    }
  | { kind: "observability_pricing" }
  | { kind: "debug_info"; text: string };
