import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  createRequirement,
  getRequirement,
  initProject,
  linkRequirementGitHubIssue,
  propose,
  recordLocalDelivery,
  recordRequirementGitHubSync,
  reopenRequirement,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { runVerification } from "../../src/core/runner.ts";
import { getSandboxForRequirement, readSandboxes, sandboxKey, type SandboxRecord } from "../../src/core/sandbox.ts";
import {
  createOrReuseWorktree,
  discardSandboxWorktree,
  mergeSandboxToMain,
  recommendSandboxMergeOrder,
  syncSandboxPrAndCleanup,
} from "../../src/core/worktree.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const dirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const previousHub = process.env.WORKBENCH_HUB_DIR;
const initialFeature = [
  "export const feature = 0;",
  "",
  "export const settings = {",
  '  label: "feature",',
  "  retries: 3,",
  "  timeout: 1000,",
  "};",
  "",
  "export const targetTweak = false;",
  "",
].join("\n");

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function acceptedSandbox(provider: "github" | "gitee" = "github"): Promise<{
  repo: string; sandbox: SandboxRecord;
}> {
  const repo = temp("wb-settlement-repo-");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Settlement Test");
  git(repo, "config", "user.email", "settlement@example.com");
  fs.writeFileSync(path.join(repo, "feature.ts"), initialFeature);
  fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 0;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  const bare = temp("wb-settlement-origin-");
  git(bare, "init", "--bare", "-b", "main");
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-u", "origin", "main");
  await initProject(repo, { name: "Settlement", privacyMode: "local" });
  await createRequirement(repo, {
    goal: "Deliver the accepted feature without losing work",
    criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
  });
  await propose(repo, "REQ-001", { designMarkdown: "# Delivery settlement" });
  const sandbox = await createOrReuseWorktree(repo, "REQ-001");
  await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(sandbox.worktreePath) });
  fs.writeFileSync(path.join(sandbox.worktreePath, "feature.ts"), initialFeature.replace("feature = 0", "feature = 1"));
  git(sandbox.worktreePath, "add", "feature.ts");
  git(sandbox.worktreePath, "commit", "-m", "accepted feature");
  await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
  await acceptRequirement(repo, "REQ-001", {
    currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
  });
  await linkRequirementGitHubIssue(repo, "REQ-001", {
    provider, repo: "owner/repo",
    issue: {
      number: 1, url: `https://${provider}.com/owner/repo/issues/1`, title: "Delivery",
      state: "open", lastSyncedAt: Date.now(),
    },
  });
  await recordRequirementGitHubSync(repo, "REQ-001", {
    prPatch: {
      number: 7, url: `https://${provider}.com/owner/repo/${provider === "gitee" ? "pulls" : "pull"}/7`,
      title: "Accepted feature", headBranch: sandbox.branch, baseBranch: "main", state: "open",
      lastSyncedAt: Date.now(),
    },
    eventKind: "github_pr_synced", summary: "Linked PR",
  });
  return { repo, sandbox };
}

function squashOnRemote(repo: string, sandbox: SandboxRecord): string {
  git(repo, "push", "origin", sandbox.branch);
  const merger = temp("wb-settlement-merger-");
  git(merger, "clone", "--branch", "main", git(repo, "remote", "get-url", "origin"), ".");
  git(merger, "config", "user.name", "Remote Merger");
  git(merger, "config", "user.email", "merger@example.com");
  git(merger, "merge", "--squash", `origin/${sandbox.branch}`);
  git(merger, "commit", "-m", "provider squash merge");
  git(merger, "push", "origin", "main");
  return git(merger, "rev-parse", "HEAD");
}

function githubPr(sandbox: SandboxRecord, mergeCommit: string | null, state = "MERGED"): GitHubCommandDeps {
  return {
    whichGh: () => "gh",
    runGh: async (_bin, args) => {
      if (args[0] !== "pr" || args[1] !== "view") throw new Error(`Unexpected GitHub call: ${args.join(" ")}`);
      return {
        code: 0, stderr: "",
        stdout: JSON.stringify({
          number: 7, url: "https://github.com/owner/repo/pull/7", title: "Accepted feature", state,
          headRefName: sandbox.branch, baseRefName: "main",
          mergedAt: state === "MERGED" ? new Date().toISOString() : null,
          mergeCommit: mergeCommit ? { oid: mergeCommit } : null,
        }),
      };
    },
  };
}

beforeEach(() => {
  process.env.WORKBENCH_HUB_DIR = temp("wb-settlement-hub-");
});

afterEach(() => {
  while (servers.length) servers.pop()!.stop();
  if (previousHub === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHub;
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("durable delivery settlement", () => {
  test("local cleanup failure keeps proof and registry and resumes after the directory disappears", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    git(repo, "worktree", "lock", sandbox.worktreePath, "--reason", "deterministic cleanup failure");
    const merged = await mergeSandboxToMain(repo, "REQ-001");
    expect(merged.detail.completion?.status).toBe("pending_wrapup");
    expect(merged.detail.state.deliverySettlement?.landedCommit).toBe(merged.delivery.commitHash);
    expect(merged.detail.state.deliverySettlement?.sandboxCleanup).toBe("pending");
    expect(merged.detail.state.deliverySettlement?.reason).toContain("清理失败");
    expect(fs.existsSync(sandbox.worktreePath)).toBe(true);
    expect(readSandboxes()[sandboxKey(repo, "REQ-001")]).toBeDefined();
    const head = git(repo, "rev-parse", "HEAD");
    fs.rmSync(sandbox.worktreePath, { recursive: true, force: true });
    const stillLocked = await mergeSandboxToMain(repo, "REQ-001");
    expect(stillLocked.detail.completion?.status).toBe("pending_wrapup");
    expect(readSandboxes()[sandboxKey(repo, "REQ-001")]).toBeDefined();
    // Retained registrations are actionable, not new merge candidates or fake drift measurements.
    expect((await recommendSandboxMergeOrder(repo)).ordered).toEqual([]);
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false });
    servers.push(server);
    const snapshot = await (await fetch(`${server.url}/api/project/sandboxes`)).json() as {
      sandboxes: Array<{ requirementId: string; canApply: boolean; drift?: unknown }>;
    };
    expect(snapshot.sandboxes.map((item) => item.requirementId)).toContain("REQ-001");
    expect(snapshot.sandboxes[0]?.canApply).toBe(false);
    expect(snapshot.sandboxes[0]?.drift).toBeUndefined();
    git(repo, "worktree", "unlock", sandbox.worktreePath);
    const resumed = await mergeSandboxToMain(repo, "REQ-001");
    expect(resumed.detail.completion?.status).toBe("complete");
    expect(resumed.squashedCount).toBe(0);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(readSandboxes()[sandboxKey(repo, "REQ-001")]).toBeUndefined();
    expect((await recommendSandboxMergeOrder(repo)).ordered).toEqual([]);
    expect((await mergeSandboxToMain(repo, "REQ-001")).detail.completion?.status).toBe("complete");
  });

  test("merged PR leaves dirty main untouched and retries sync after sandbox cleanup", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const commit = squashOnRemote(repo, sandbox);
    const deps = githubPr(sandbox, commit);
    const before = git(repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 99;\n");
    const pending = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(pending.mainUpdated).toBe(false);
    expect(pending.mainSyncReasonRef?.key).toBe("git.ff.dirtyWorktree");
    expect(pending.detail.completion?.status).toBe("pending_wrapup");
    expect(pending.detail.state.deliverySettlement?.landedCommit).toBe(commit);
    expect(pending.detail.state.deliverySettlement?.mainSync).toBe("pending");
    expect(pending.cleanedSandbox).toBe(true);
    expect(getSandboxForRequirement(repo, "REQ-001")).toBeNull();
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(repo, "main-only.ts"), "utf8")).toContain("99");
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 0;\n");
    const resumed = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(resumed.mainUpdated).toBe(true);
    expect(resumed.detail.completion?.status).toBe("complete");
    const latest = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(latest.mainUpdated).toBe(false);
    expect(latest.mainSyncReason).toBeNull();
    expect(latest.detail.completion?.status).toBe("complete");
  });

  for (const mergeMode of ["squash", "fast-forward"] as const) {
    test(`post-acceptance PR file tampering cannot settle via ${mergeMode} ancestry or delivery timestamp`, async () => {
      const { repo, sandbox } = await acceptedSandbox();
      const acceptedCommit = git(sandbox.worktreePath, "rev-parse", "HEAD");
      await recordLocalDelivery(repo, "REQ-001", {
        delivery: {
          deliveredAt: Date.now(), commitHash: acceptedCommit, shortHash: acceptedCommit.slice(0, 7),
          commitMessage: "accepted PR content", files: ["feature.ts"], branch: sandbox.branch,
          prNumber: 7, prUrl: "https://github.com/owner/repo/pull/7",
        },
      });
      fs.writeFileSync(path.join(sandbox.worktreePath, "feature.ts"), "export const feature = 999; // unverified\n");
      git(sandbox.worktreePath, "add", "feature.ts");
      git(sandbox.worktreePath, "commit", "-m", "unverified PR file tampering");
      let candidate: string;
      if (mergeMode === "squash") {
        candidate = squashOnRemote(repo, sandbox);
      } else {
        git(repo, "push", "origin", `${sandbox.branch}:main`);
        candidate = git(sandbox.worktreePath, "rev-parse", "HEAD");
      }
      const before = git(repo, "rev-parse", "HEAD");
      const pending = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, githubPr(sandbox, candidate));
      expect(pending.detail.completion?.status).toBe("pending_delivery");
      expect(pending.detail.state.deliverySettlement?.landedCommit).toBeNull();
      expect(pending.cleanedSandbox).toBe(false);
      expect(pending.mainUpdated).toBe(false);
      expect(git(repo, "rev-parse", "HEAD")).toBe(before);
      expect(fs.readFileSync(path.join(sandbox.worktreePath, "feature.ts"), "utf8")).toContain("999");
      expect(readSandboxes()[sandboxKey(repo, "REQ-001")]).toBeDefined();
    });
  }

  test("accepted delivery delta verifies a squash with unrelated target edits after sandbox removal", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const acceptedCommit = git(sandbox.worktreePath, "rev-parse", "HEAD");
    await recordLocalDelivery(repo, "REQ-001", {
      delivery: {
        deliveredAt: Date.now(), commitHash: acceptedCommit, shortHash: acceptedCommit.slice(0, 7),
        commitMessage: "accepted PR content", files: ["feature.ts"], branch: sandbox.branch,
        prNumber: 7, prUrl: "https://github.com/owner/repo/pull/7",
      },
    });
    git(repo, "push", "origin", sandbox.branch);
    const merger = temp("wb-settlement-target-edits-");
    git(merger, "clone", "--branch", "main", git(repo, "remote", "get-url", "origin"), ".");
    git(merger, "config", "user.name", "Remote Merger");
    git(merger, "config", "user.email", "merger@example.com");
    fs.writeFileSync(path.join(merger, "main-only.ts"), "export const mainOnly = 123;\n");
    git(merger, "add", "main-only.ts");
    git(merger, "commit", "-m", "unrelated target edits");
    git(merger, "merge", "--squash", `origin/${sandbox.branch}`);
    git(merger, "commit", "-m", "provider squash merge");
    git(merger, "push", "origin", "main");
    const candidate = git(merger, "rev-parse", "HEAD");
    discardSandboxWorktree(repo, "REQ-001");
    const settled = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, githubPr(sandbox, candidate));
    expect(settled.detail.completion?.status).toBe("complete");
    expect(settled.detail.state.deliverySettlement?.landedCommit).toBe(candidate);
    expect(fs.readFileSync(path.join(repo, "feature.ts"), "utf8")).toContain("feature = 1;");
    expect(fs.readFileSync(path.join(repo, "main-only.ts"), "utf8")).toContain("123");
  });

  for (const mode of ["automatic", "automatic-without-sandbox", "conflict-preserved", "conflict-overwritten", "ours", "tampered-automatic"] as const) {
    test(`overlapping target edits require merge-result evidence: ${mode}`, async () => {
      const { repo, sandbox } = await acceptedSandbox();
      const acceptedCommit = git(sandbox.worktreePath, "rev-parse", "HEAD");
      git(repo, "push", "origin", sandbox.branch);
      const merger = temp("wb-settlement-overlap-");
      git(merger, "clone", "--branch", "main", git(repo, "remote", "get-url", "origin"), ".");
      git(merger, "config", "user.name", "Remote Merger");
      git(merger, "config", "user.email", "merger@example.com");
      const conflicting = mode === "conflict-preserved" || mode === "conflict-overwritten";
      const targetContent = initialFeature.replace("targetTweak = false", "targetTweak = true")
        .replace("feature = 0", conflicting ? "feature = 2" : "feature = 0");
      fs.writeFileSync(path.join(merger, "feature.ts"), targetContent);
      git(merger, "add", "feature.ts");
      git(merger, "commit", "-m", "target edits delivered path");
      if (conflicting) {
        expect(() => git(merger, "merge", "--no-ff", "--no-edit", `origin/${sandbox.branch}`)).toThrow();
        const resolvedValue = mode === "conflict-preserved" ? 1 : 999;
        fs.writeFileSync(path.join(merger, "feature.ts"), targetContent.replace("feature = 2", `feature = ${resolvedValue}`));
        git(merger, "add", "feature.ts");
        git(merger, "commit", "--no-edit");
      } else {
        git(merger, "merge", "--no-ff", "--no-edit", ...(mode === "ours" ? ["-s", "ours"] : []), `origin/${sandbox.branch}`);
        if (mode === "tampered-automatic") {
          const featurePath = path.join(merger, "feature.ts");
          fs.writeFileSync(featurePath, fs.readFileSync(featurePath, "utf8").replace("feature = 1", "feature = 999"));
          git(merger, "add", "feature.ts");
          git(merger, "commit", "--amend", "--no-edit");
        }
      }
      git(merger, "push", "origin", "main");
      const candidate = git(merger, "rev-parse", "HEAD");
      if (mode === "automatic-without-sandbox") {
        await recordLocalDelivery(repo, "REQ-001", {
          delivery: {
            deliveredAt: Date.now(), commitHash: acceptedCommit, shortHash: acceptedCommit.slice(0, 7),
            commitMessage: "accepted PR content", files: ["feature.ts"], branch: sandbox.branch,
            prNumber: 7, prUrl: "https://github.com/owner/repo/pull/7",
          },
        });
        discardSandboxWorktree(repo, "REQ-001");
      }
      const before = git(repo, "rev-parse", "HEAD");
      const settled = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, githubPr(sandbox, candidate));
      if (mode === "automatic" || mode === "automatic-without-sandbox") {
        expect(settled.detail.completion?.status).toBe("complete");
        expect(settled.detail.state.deliverySettlement?.landedCommit).toBe(candidate);
        expect(settled.cleanedSandbox).toBe(mode === "automatic");
        expect(getSandboxForRequirement(repo, "REQ-001")).toBeNull();
        const landed = fs.readFileSync(path.join(repo, "feature.ts"), "utf8");
        expect(landed).toContain("feature = 1;");
        expect(landed).toContain("targetTweak = true;");
      } else {
        expect(settled.detail.completion?.status).toBe("pending_delivery");
        expect(settled.detail.state.deliverySettlement?.landedCommit).toBeNull();
        expect(settled.cleanedSandbox).toBe(false);
        expect(settled.mainUpdated).toBe(false);
        expect(git(repo, "rev-parse", "HEAD")).toBe(before);
        expect(git(sandbox.worktreePath, "rev-parse", "HEAD")).toBe(acceptedCommit);
        expect(fs.readFileSync(path.join(sandbox.worktreePath, "feature.ts"), "utf8")).toContain("feature = 1;");
        expect(readSandboxes()[sandboxKey(repo, "REQ-001")]).toBeDefined();
      }
    });
  }

  test("squash cleanup retains dirty files and extra commits until only delivered content remains", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const commit = squashOnRemote(repo, sandbox);
    const deps = githubPr(sandbox, commit);
    fs.writeFileSync(path.join(sandbox.worktreePath, "keep.txt"), "not delivered\n");
    const dirty = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(dirty.detail.completion?.status).toBe("pending_wrapup");
    expect(dirty.cleanedSandbox).toBe(false);
    expect(fs.readFileSync(path.join(sandbox.worktreePath, "keep.txt"), "utf8")).toBe("not delivered\n");
    git(sandbox.worktreePath, "add", "keep.txt");
    git(sandbox.worktreePath, "commit", "-m", "unique undelivered follow-up");
    const unique = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(unique.cleanedSandbox).toBe(false);
    expect(unique.detail.state.deliverySettlement?.sandboxCleanup).toBe("pending");
    expect(git(repo, "rev-parse", sandbox.branch)).toBe(git(sandbox.worktreePath, "rev-parse", "HEAD"));
    git(sandbox.worktreePath, "revert", "--no-edit", "HEAD");
    // The original feature commit is NOT an ancestor of the provider squash.
    expect(git(sandbox.worktreePath, "rev-parse", "HEAD")).not.toBe(commit);
    const delivered = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(delivered.cleanedSandbox).toBe(true);
    expect(delivered.detail.completion?.status).toBe("complete");
  });

  test("fetch failure cannot turn stale tracking refs into landed proof and is retryable", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const commit = squashOnRemote(repo, sandbox);
    const deps = githubPr(sandbox, commit);
    const failed = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, {
      ...deps, fetchRemoteBranch: async () => ({ ok: false, error: "injected fetch failure" }),
    });
    expect(failed.detail.completion?.status).toBe("pending_delivery");
    expect(failed.detail.state.deliverySettlement?.landedCommit).toBeNull();
    expect(failed.detail.state.deliverySettlement?.reason).toContain("injected fetch failure");
    expect(failed.cleanedSandbox).toBe(false);
    expect(getSandboxForRequirement(repo, "REQ-001")).not.toBeNull();
    expect((await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps)).detail.completion?.status).toBe("complete");
  });

  test("diverged main preserves unique commits and settles after a manual non-destructive merge", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const commit = squashOnRemote(repo, sandbox);
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 42;\n");
    git(repo, "add", "main-only.ts");
    git(repo, "commit", "-m", "unique local main commit");
    const local = git(repo, "rev-parse", "HEAD");
    const deps = githubPr(sandbox, commit);
    const pending = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(pending.detail.completion?.status).toBe("pending_wrapup");
    expect(pending.mainUpdated).toBe(false);
    expect(git(repo, "rev-parse", "HEAD")).toBe(local);
    expect(fs.readFileSync(path.join(repo, "main-only.ts"), "utf8")).toContain("42");
    git(repo, "merge", "--no-edit", "origin/main");
    const manual = git(repo, "rev-parse", "HEAD");
    const settled = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(settled.detail.completion?.status).toBe("complete");
    expect(settled.mainUpdated).toBe(false);
    expect(git(repo, "rev-parse", "HEAD")).toBe(manual);
  });

  test("closed unmerged PR never supplies delivery proof even when explicitly discarded", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const deps = {
      ...githubPr(sandbox, null, "CLOSED"),
      fetchRemoteBranch: async (): Promise<{ ok: boolean }> => { throw new Error("closed PR must not fetch"); },
    };
    const closed = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, deps);
    expect(closed.cleanedSandbox).toBe(false);
    expect(closed.detail.completion?.status).toBe("pending_delivery");
    const discarded = await syncSandboxPrAndCleanup(repo, "REQ-001", { forceCleanup: true }, deps);
    expect(discarded.cleanedSandbox).toBe(true);
    expect(discarded.detail.completion?.status).toBe("pending_delivery");
    expect(discarded.detail.state.deliverySettlement?.landedCommit).toBeNull();
  });

  test("old merged PR cannot settle a newer acceptance with different content", async () => {
    const { repo, sandbox } = await acceptedSandbox();
    const commit = squashOnRemote(repo, sandbox);
    await reopenRequirement(repo, "REQ-001", { reason: "new accepted work", preserveApproval: true });
    fs.writeFileSync(path.join(sandbox.worktreePath, "new.ts"), "export const added = true;\n");
    git(sandbox.worktreePath, "add", "new.ts");
    git(sandbox.worktreePath, "commit", "-m", "new acceptance content");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    await acceptRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
    });
    const pending = await syncSandboxPrAndCleanup(repo, "REQ-001", {}, githubPr(sandbox, commit));
    expect(pending.detail.completion?.status).toBe("pending_delivery");
    expect(pending.detail.state.deliverySettlement?.landedCommit).toBeNull();
    expect(pending.cleanedSandbox).toBe(false);
    expect(fs.existsSync(path.join(sandbox.worktreePath, "new.ts"))).toBe(true);
  });

  test("Gitee PR sync API runs the same wrapup after sandbox removal", async () => {
    const { repo, sandbox } = await acceptedSandbox("gitee");
    const commit = squashOnRemote(repo, sandbox);
    discardSandboxWorktree(repo, "REQ-001");
    let providerReads = 0;
    const enterpriseToken = "enterprise-secret";
    const server = await startWorkbenchServer({
      root: repo, port: 0, writeDiscovery: false, hubMode: false,
      githubDeps: { whichGh: () => { throw new Error("Gitee must not invoke GitHub"); } },
      giteeDeps: {
        enterpriseToken,
        fetch: async (url, init) => {
          const parsed = new URL(url);
          expect(parsed.origin).toBe("https://api.gitee.com");
          expect(url).not.toContain(enterpriseToken);
          expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${enterpriseToken}`);
          const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
          if (parsed.pathname === "/enterprises/list") {
            return json({ total_count: 1, data: [{ id: 8, path: "owner" }] });
          }
          if (parsed.pathname === "/enterprises/8/projects") {
            expect(parsed.searchParams.get("search")).toBe("repo");
            return json({ total_count: 1, data: [{ id: 17, path_with_namespace: "owner/repo" }] });
          }
          if (parsed.pathname === "/enterprises/8/projects/17/pull_requests") {
            providerReads++;
            return json({
              total_count: 1,
              data: [{
                id: 70,
                iid: 7,
                title: "Accepted feature",
                state: "merged",
                source_branch: sandbox.branch,
                target_branch: "main",
                merged_at: new Date().toISOString(),
              }],
            });
          }
          throw new Error(`Unexpected Gitee request: ${parsed.pathname}`);
        },
      },
    });
    servers.push(server);
    const response = await fetch(`${server.url}/api/requirements/REQ-001/github/pr-sync`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    const responseText = await response.text();
    expect(response.status, responseText).toBe(200);
    const result = JSON.parse(responseText) as { detail: { completion: { status: string } }; mainUpdated: boolean };
    expect(result.detail.completion.status).toBe("complete");
    expect(result.mainUpdated).toBe(true);
    expect(providerReads).toBe(1);
    expect(getRequirement(repo, "REQ-001").state.deliverySettlement?.landedCommit).toBe(commit);
  });
});
