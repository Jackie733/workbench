import { WorkbenchError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { mutateRequirement } from "../store.ts";
import type { GitRemoteProvider, RequirementDetail, RequirementGitHubIssueLink, RequirementGitHubLink, RequirementGitHubPrLink } from "../types.ts";
import { validateGiteeEnterpriseSlug, validateGiteeRepoSlug, validateGitHubRepoSlug } from "../validate.ts";
import { appendTimeline, makeEvent, toDetail } from "./shared.ts";

export async function linkRequirementGitHubIssue(
  root: string,
  id: string,
  input: {
    provider?: GitRemoteProvider;
    repo: string;
    enterprise?: string | null;
    issue: RequirementGitHubIssueLink;
    summary?: string;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const base = canonicalRoot(root);
  const provider = input.provider ?? "github";
  const enterprise = input.enterprise?.trim() ? validateGiteeEnterpriseSlug(input.enterprise) : undefined;
  const repo = input.repo.trim()
    ? provider === "gitee"
      ? validateGiteeRepoSlug(input.repo)
      : validateGitHubRepoSlug(input.repo)
    : "";
  if (!repo && !(provider === "gitee" && enterprise)) {
    throw new WorkbenchError("invalid_input", "请提供有效的仓库标识或企业空间标识");
  }
  const bundle = await mutateRequirement(base, id, undefined, (current, now) => {
    const { state } = current;
    const nextGithub: RequirementGitHubLink = {
      ...(state.github ?? { repo }),
      provider,
      repo,
      ...(enterprise ? { enterprise } : {}),
      issue: input.issue,
    };
    return {
      state: {
        ...state,
        github: nextGithub,
        timeline: appendTimeline(
          state.timeline,
          makeEvent(
            now,
            "github_issue_linked",
            "human",
            input.summary?.trim() ||
              (provider === "gitee"
                ? `已关联 Gitee 工作项 #${input.issue.number}`
                : `已关联 GitHub Issue #${input.issue.number}`),
            input.issue.url,
          ),
        ),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}

export async function recordRequirementGitHubSync(
  root: string,
  id: string,
  input: {
    issuePatch?: Partial<RequirementGitHubIssueLink>;
    prPatch?: RequirementGitHubPrLink;
    eventKind: "github_issue_synced" | "github_pr_synced";
    summary: string;
    detail?: string;
    currentCodeSnapshotHash?: string | null;
  },
): Promise<RequirementDetail> {
  const base = canonicalRoot(root);
  const bundle = await mutateRequirement(base, id, undefined, (current, now) => {
    const { state } = current;
    if (!state.github) {
      throw new WorkbenchError("not_found", `需求 ${id} 尚未绑定 GitHub 仓库或 Issue/PR`);
    }
    const nextIssue =
      input.issuePatch && state.github.issue
        ? { ...state.github.issue, ...input.issuePatch, lastSyncedAt: now }
        : state.github.issue;
    const nextPr = input.prPatch ? { ...input.prPatch, lastSyncedAt: now } : state.github.pr;
    return {
      state: {
        ...state,
        github: {
          ...state.github,
          ...(nextIssue !== undefined ? { issue: nextIssue } : {}),
          ...(nextPr !== undefined ? { pr: nextPr } : {}),
        },
        timeline: appendTimeline(state.timeline, makeEvent(now, input.eventKind, "system", input.summary, input.detail)),
      },
    };
  });
  return toDetail(bundle, input.currentCodeSnapshotHash ?? null);
}
