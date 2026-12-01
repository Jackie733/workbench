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
  propose,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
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

type ReloadCall = { manual?: boolean; broadcast?: boolean } | undefined;

interface SilentRefreshHarness {
  events: Array<Record<string, unknown>>;
  reloadCalls: ReloadCall[];
  post: (suffix: string, body: Record<string, unknown>) => Promise<Response>;
}

function harness(repo: string): SilentRefreshHarness {
  const events: Array<Record<string, unknown>> = [];
  const reloadCalls: ReloadCall[] = [];
  const handleProjectApi = createProjectApiHandler({
    executor: {} as HubExecutor,
    broadcastUi: (event) => events.push(event),
    ensureWatcherFor: () => {},
    reloadWebBundle: async (opts) => {
      reloadCalls.push(opts);
      return { reloaded: true };
    },
    getHubOutputLanguage: () => "zh-CN",
  });
  return {
    events,
    reloadCalls,
    post: (suffix, body) => {
      const route = `/api/requirements/REQ-001/${suffix}`;
      return handleProjectApi(
        new Request(`http://workbench.local${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        new URL(`http://workbench.local${route}`),
        repo,
      ) as Promise<Response>;
    },
  };
}

function initRepo(prefix: string): string {
  const repo = temp(prefix);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Silent Refresh Test");
  git(repo, "config", "user.email", "silent-refresh@example.com");
  fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 0;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  return repo;
}

/** 创建并验收一个带沙箱的需求，沙箱内提交一个指定路径的文件。 */
async function acceptedSandbox(relFile: string, content: string): Promise<{ repo: string; sandbox: SandboxRecord }> {
  const repo = initRepo("wb-silent-refresh-repo-");
  await initProject(repo, { name: "Silent Refresh", privacyMode: "local" });
  await createRequirement(repo, {
    goal: "收尾路径静默重建前端 Bundle",
    criteria: [{ id: "AC-1", description: "通过", required: true, command: "echo ok" }],
  });
  await propose(repo, "REQ-001", { designMarkdown: "# 静默刷新" });
  const sandbox = await createOrReuseWorktree(repo, "REQ-001");
  await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(sandbox.worktreePath) });
  const target = path.join(sandbox.worktreePath, relFile);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  git(sandbox.worktreePath, "add", relFile);
  git(sandbox.worktreePath, "commit", "-m", `add ${relFile}`);
  await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
  await acceptRequirement(repo, "REQ-001", {
    currentCodeSnapshotHash: (await observeGitSnapshot(sandbox.worktreePath))!.fingerprint,
  });
  return { repo, sandbox };
}

/** 创建并验收一个无沙箱需求，主仓库内写入一个指定路径的文件（未提交）。 */
async function acceptedMainChange(relFile: string, content: string): Promise<string> {
  const repo = initRepo("wb-silent-refresh-deliver-");
  await initProject(repo, { name: "Silent Deliver", privacyMode: "local" });
  await createRequirement(repo, {
    goal: "本地交付静默重建前端 Bundle",
    criteria: [{ id: "AC-1", description: "通过", required: true, command: "echo ok" }],
  });
  await propose(repo, "REQ-001", { designMarkdown: "# 本地交付静默刷新" });
  const baseSnap = await observeGitSnapshot(repo);
  await approveDesign(repo, "REQ-001", { baseline: baseSnap });
  const target = path.join(repo, relFile);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
  await acceptRequirement(repo, "REQ-001", {
    currentCodeSnapshotHash: (await observeGitSnapshot(repo))!.fingerprint,
  });
  return repo;
}

function reloadEvents(events: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return events.filter((event) => event.type === "workbench.reload_ui");
}

beforeEach(() => {
  process.env.WORKBENCH_HUB_DIR = temp("wb-silent-refresh-hub-");
});

afterEach(() => {
  if (previousHub === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHub;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("REQ-039 统一交付路径静默刷新", () => {
  test("merge-local 静默重建前端 Bundle，不广播 reload_ui 且数据广播保留", async () => {
    const { repo } = await acceptedSandbox("src/web/feature.ts", "export const label = \"merge-local\";\n");
    const { events, reloadCalls, post } = harness(repo);

    const response = await post("merge-local", { commitMessage: "feat(req-001): merge local" });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      detail: { state: { stage: string }; completion?: { status: string } };
      touchesWeb: boolean;
      webReloaded: boolean;
      webBundleRebuilt: boolean;
    };

    expect(result.touchesWeb).toBe(true);
    expect(result.webReloaded).toBe(false);
    expect(result.webBundleRebuilt).toBe(true);
    expect(result.detail.state.stage).toBe("done");
    expect(result.detail.completion?.status).toBe("complete");

    expect(reloadCalls).toEqual([{ broadcast: false }]);
    expect(reloadEvents(events)).toHaveLength(0);
    expect(events.some((event) => event.type === "hub.updated" && event.reason === "sandbox.merged_local")).toBe(true);
    expect(events.some((event) => event.type === "workbench.updated" && event.reason === "delivered")).toBe(true);
  }, 20_000);

  test("apply-sandbox 静默重建前端 Bundle，不广播 reload_ui 且数据广播保留", async () => {
    const { repo } = await acceptedSandbox("src/web/panel.tsx", "export const Panel = () => null;\n");
    const { events, reloadCalls, post } = harness(repo);

    const response = await post("apply-sandbox", {});
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      appliedFiles: string[];
      touchesWeb: boolean;
      webReloaded: boolean;
      webBundleRebuilt: boolean;
    };

    expect(result.appliedFiles).toContain("src/web/panel.tsx");
    expect(result.touchesWeb).toBe(true);
    expect(result.webReloaded).toBe(false);
    expect(result.webBundleRebuilt).toBe(true);

    expect(reloadCalls).toEqual([{ broadcast: false }]);
    expect(reloadEvents(events)).toHaveLength(0);
    expect(events.some((event) => event.type === "hub.updated" && event.reason === "sandbox.applied")).toBe(true);
    expect(events.some((event) => event.type === "workbench.updated" && event.reason === "sandbox.applied")).toBe(true);
  }, 20_000);

  test("本地 deliver 静默重建前端 Bundle，不广播 reload_ui 且交付广播保留", async () => {
    const repo = await acceptedMainChange("src/web/feature.ts", "export const label = \"deliver\";\n");
    const { events, reloadCalls, post } = harness(repo);

    const response = await post("deliver", {
      files: ["src/web/feature.ts"],
      commitMessage: "feat(req-001): local deliver",
      createPr: false,
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      detail: { state: { stage: string }; completion?: { status: string } };
      touchesWeb: boolean;
      webReloaded: boolean;
      webBundleRebuilt: boolean;
    };

    expect(result.webReloaded).toBe(false);
    expect(result.webBundleRebuilt).toBe(true);
    expect(result.detail.state.stage).toBe("done");
    expect(result.detail.completion?.status).toBe("complete");

    expect(reloadCalls).toEqual([{ broadcast: false }]);
    expect(reloadEvents(events)).toHaveLength(0);
    expect(events.some((event) => event.type === "workbench.updated" && event.reason === "delivered")).toBe(true);
  }, 20_000);

  test("收尾路径未触及前端时不重建 Bundle", async () => {
    const repo = await acceptedMainChange("src/shared/helper.ts", "export const helper = 1;\n");
    const { events, reloadCalls, post } = harness(repo);

    const response = await post("deliver", {
      files: ["src/shared/helper.ts"],
      commitMessage: "feat(req-001): non-web change",
      createPr: false,
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      webReloaded: boolean;
      webBundleRebuilt: boolean;
    };

    expect(result.webReloaded).toBe(false);
    expect(result.webBundleRebuilt).toBe(false);
    expect(reloadCalls).toHaveLength(0);
    expect(reloadEvents(events)).toHaveLength(0);
  }, 20_000);
});
