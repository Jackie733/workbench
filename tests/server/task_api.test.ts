import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: WorkbenchServerHandle[] = [];
const prevHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-v7-srv-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("Workbench v7 Server Task API", () => {
  test("creates task with worktree, dispatches turn, serves diff, plan, files, and merges cleanly", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SrvTest",
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          fs.writeFileSync(path.join(options.cwd, "index.ts"), "export const v = 7;\n", "utf8");
          options.onReplyText("已更新 `v = 7`。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startWorkbenchServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    // 1. Health check
    const health = await fetch(`${server.url}/api/health`).then((r) => r.json() as Promise<{ ok: boolean; schemaVersion: number }>);
    expect(health.ok).toBe(true);
    expect(health.schemaVersion).toBe(7);

    // 2. Create task with initial prompt
    const createRes = await fetch(`${server.url}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initialPrompt: "把 v 改成 7" }),
    }).then((r) => r.json() as Promise<{ detail: { state: { id: string; worktree: { path: string | null } } } }>);
    const taskId = createRes.detail.state.id;
    expect(taskId).toMatch(/^task-/);
    expect(createRes.detail.state.worktree.path).toBeTruthy();

    // Wait for mock turn to finish.
    for (let i = 0; i < 60 && executor.getActiveTaskIdsForRoot(repoRoot).size > 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // 3. Fuzzy file search for @file mentions
    const filesRes = await fetch(`${server.url}/api/tasks/${taskId}/files?q=index`).then(
      (r) => r.json() as Promise<{ files: string[] }>,
    );
    expect(filesRes.files).toContain("index.ts");

    // 4. Optional plan.md CRUD
    await fetch(`${server.url}/api/tasks/${taskId}/plan`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Plan\nUpdate v to 7" }),
    });
    const planRes = await fetch(`${server.url}/api/tasks/${taskId}/plan`).then(
      (r) => r.json() as Promise<{ planMarkdown: string }>,
    );
    expect(planRes.planMarkdown).toContain("Update v to 7");

    // 5. Diff endpoint
    const diffRes = await fetch(`${server.url}/api/tasks/${taskId}/diff`).then(
      (r) => r.json() as Promise<{ diffStats: { filesChanged: number }; observation: { diff: string } }>,
    );
    expect(diffRes.diffStats.filesChanged).toBe(1);
    expect(diffRes.observation.diff).toContain("+export const v = 7;");

    // 6. Merge directly to main (no hard gate!)
    const mergeRes = await fetch(`${server.url}/api/tasks/${taskId}/deliver/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMessage: "feat: set v = 7" }),
    }).then((r) => r.json() as Promise<{ detail: { state: { status: string } } }>);
    expect(mergeRes.detail.state.status).toBe("closed");
    expect(fs.readFileSync(path.join(repoRoot, "index.ts"), "utf8")).toContain("v = 7");
  });
});
