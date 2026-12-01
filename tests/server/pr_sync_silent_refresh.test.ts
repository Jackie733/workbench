import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  createRequirement,
  initProject,
  linkRequirementGitHubIssue,
  propose,
  recordRequirementGitHubSync,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { runVerification } from "../../src/core/runner.ts";
import type { SandboxRecord } from "../../src/core/sandbox.ts";
import { createOrReuseWorktree } from "../../src/core/worktree.ts";
import type { HubExecutor } from "../../src/hub/executor.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";

const dirs: string[] = [];
const previousHub = process.env.WORKBENCH_HUB_DIR;

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function acceptedWebSandbox(): Promise<{ repo: string; sandbox: SandboxRecord }> {
  const repo = temp("wb-pr-sync-repo-");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "PR Sync Test");
  git(repo, "config", "user.email", "pr-sync@example.com");
  fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 0;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  const bare = temp("wb-pr-sync-origin-");
  git(bare, "init", "--bare", "-b", "main");
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-u", "origin", "main");

  await initProject(repo, { name: "PR Sync", privacyMode: "local" });
  await createRequirement(repo, {
    goal: "同步已合并 PR 时静默更新需求状态",
    criteria: [{ id: "AC-1", description: "通过", required: true, command: "echo ok" }],
  });
  await propose(repo, "REQ-001", { designMarkdown: "# 静默刷新" });
  const sandbox = await createOrReuseWorktree(repo, "REQ-001");
  await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(sandbox.worktreePath) });
  fs.mkdirSync(path.join(sandbox.worktreePath, "src/web"), { recursive: true });
  fs.writeFileSync(path.join(sandbox.worktreePath, "src/web/feature.ts"), "export const label = \"验收后静默刷新\";\n");
  git(sandbox.worktreePath, "add", "src/web/feature.ts");
  git(sandbox.worktreePath, "commit", "-m", "front-end feature");
  await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
  await acceptRequirement(repo, "REQ-001", {
    currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
  });
  await linkRequirementGitHubIssue(repo, "REQ-001", {
    provider: "github",
    repo: "owner/repo",
    issue: {
      number: 1,
      url: "https://github.com/owner/repo/issues/1",
      title: "静默刷新",
      state: "open",
      lastSyncedAt: Date.now(),
    },
  });
  await recordRequirementGitHubSync(repo, "REQ-001", {
    prPatch: {
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      title: "静默刷新",
      headBranch: sandbox.branch,
      baseBranch: "main",
      state: "open",
      lastSyncedAt: Date.now(),
    },
    eventKind: "github_pr_synced",
    summary: "已关联 PR",
  });
  return { repo, sandbox };
}

function squashOnRemote(repo: string, sandbox: SandboxRecord): string {
  git(repo, "push", "origin", sandbox.branch);
  const merger = temp("wb-pr-sync-merger-");
  git(merger, "clone", "--branch", "main", git(repo, "remote", "get-url", "origin"), ".");
  git(merger, "config", "user.name", "Remote Merger");
  git(merger, "config", "user.email", "merger@example.com");
  git(merger, "merge", "--squash", `origin/${sandbox.branch}`);
  git(merger, "commit", "-m", "provider squash merge");
  git(merger, "push", "origin", "main");
  return git(merger, "rev-parse", "HEAD");
}

function githubPr(sandbox: SandboxRecord, mergeCommit: string): GitHubCommandDeps {
  return {
    whichGh: () => "gh",
    runGh: async (_bin, args) => {
      if (args[0] !== "pr" || args[1] !== "view") throw new Error(`Unexpected GitHub call: ${args.join(" ")}`);
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          number: 7,
          url: "https://github.com/owner/repo/pull/7",
          title: "静默刷新",
          state: "MERGED",
          headRefName: sandbox.branch,
          baseRefName: "main",
          mergedAt: new Date().toISOString(),
          mergeCommit: { oid: mergeCommit },
        }),
      };
    },
  };
}

beforeEach(() => {
  process.env.WORKBENCH_HUB_DIR = temp("wb-pr-sync-hub-");
});

afterEach(() => {
  if (previousHub === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHub;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("REQ-034 PR 同步静默刷新", () => {
  test("已验收需求同步已合并 PR 时静默重建前端 Bundle，不广播 reload_ui 且需求状态原地完成", async () => {
    const { repo, sandbox } = await acceptedWebSandbox();
    const commit = squashOnRemote(repo, sandbox);

    const events: Array<Record<string, unknown>> = [];
    const reloadCalls: Array<{ manual?: boolean; broadcast?: boolean } | undefined> = [];
    const handleProjectApi = createProjectApiHandler({
      executor: {} as HubExecutor,
      broadcastUi: (event) => events.push(event),
      ensureWatcherFor: () => {},
      reloadWebBundle: async (opts) => {
        reloadCalls.push(opts);
        return { reloaded: true };
      },
      getHubOutputLanguage: () => "zh-CN",
      githubDeps: githubPr(sandbox, commit),
    });

    const response = await handleProjectApi(
      new Request("http://workbench.local/api/requirements/REQ-001/github/pr-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      new URL("http://workbench.local/api/requirements/REQ-001/github/pr-sync"),
      repo,
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const result = (await response!.json()) as {
      detail: { state: { stage: string }; completion?: { status: string } };
      mainUpdated: boolean;
      webReloaded: boolean;
      webBundleRebuilt: boolean;
    };

    expect(result.mainUpdated).toBe(true);
    expect(result.detail.state.stage).toBe("done");
    expect(result.detail.completion?.status).toBe("complete");
    expect(result.webReloaded).toBe(false);
    expect(result.webBundleRebuilt).toBe(true);

    expect(reloadCalls).toEqual([{ broadcast: false }]);
    expect(events.filter((event) => event.type === "workbench.reload_ui")).toHaveLength(0);
    expect(events.some((event) => event.type === "hub.updated" && event.reason === "sandbox.pr_synced")).toBe(true);
    expect(events.some((event) => event.type === "workbench.updated" && event.reason === "github.pr_synced")).toBe(true);
  }, 20_000);
});
