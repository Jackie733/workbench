import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-v7-hub-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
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

async function waitForIdle(executor: HubExecutor, repoRoot: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0) {
      await new Promise((r) => setTimeout(r, 40));
      if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0) return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for executor to become idle");
}

describe("Workbench v7 L1 HubExecutor", () => {
  test("executes conversational turn -> auto WIP -> auto check -> auto review (block posts to chat without auto-fix)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "ok", name: "Pass Check", command: "exit 0", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true, autoReview: true },
    });

    const dispatchedActions: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const isReview = options.permissionPolicy === "active_review";
        dispatchedActions.push(isReview ? "review" : "turn");
        const done = (async () => {
          if (!isReview) {
            fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const x = 2;\n", "utf8");
            options.onReplyText("已将 `x` 更新为 `2`。");
          } else {
            options.onReplyText(
              [
                "发现一个高危边界问题，建议人类决定是否修复。",
                "```workbench-review",
                JSON.stringify({
                  verdict: "block",
                  summary: "缺少边界校验",
                  findings: [{ id: "F-1", severity: "high", title: "x 未做范围校验" }],
                }),
                "```",
              ].join("\n"),
            );
          }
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
    const task = await createTask(repoRoot, { title: "Update x" });
    await createTaskWorktree(repoRoot, task.id);

    const res = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "把 x 改成 2" });
    expect(res.kind).toBe("dispatched");
    await waitForIdle(executor, repoRoot);

    // Must run turn -> autoReview, and MUST NOT auto-fix on block!
    expect(dispatchedActions).toEqual(["turn", "review"]);

    const detail = getTask(repoRoot, task.id);
    expect(detail.state.latestChecks?.allPassed).toBe(true);
    expect(detail.state.latestReview?.verdict).toBe("block");
    expect(detail.derivedStatus).toBe("review_concern");
    expect(detail.state.messages.some((m) => m.role === "assistant" && m.text.includes("更新为"))).toBe(true);
    expect(detail.state.messages.some((m) => m.role === "reviewer" && m.reviewReport?.verdict === "block")).toBe(true);
  });

  test("handles /check, /compact, and Queue auto-drain while a run is active", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "ok", name: "Smoke", command: "echo hi", runOnAutoCheck: true }] },
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
    });

    let releaseFirstRun!: () => void;
    let runNumber = 0;
    const seenPrompts: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", interactiveApproval: false, tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        runNumber += 1;
        seenPrompts.push(options.prompt);
        const currentNum = runNumber;
        const done = (async () => {
          if (currentNum === 1) {
            await new Promise<void>((r) => {
              releaseFirstRun = r;
            });
          }
          options.onReplyText(`reply-${currentNum}`);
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
    const task = await createTask(repoRoot);
    await createTaskWorktree(repoRoot, task.id);

    // 1. /check executes directly with zero LLM calls.
    const chk = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/check" });
    expect(chk.kind).toBe("checks");
    expect(chk.checksAllPassed).toBe(true);

    // 2. Start first turn, then queue a second turn while first is running.
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第一条指令" });
    const queued = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第二条排队指令", dispatch: "queue" });
    expect(queued.kind).toBe("queued");

    releaseFirstRun();
    await waitForIdle(executor, repoRoot);

    expect(runNumber).toBe(2);
    expect(seenPrompts[1]).toContain("第二条排队指令");

    // 3. /compact clears provider sessions and records compacted summary.
    const comp = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/compact" });
    expect(comp.kind).toBe("compacted");
    const afterCompact = getTask(repoRoot, task.id);
    expect(afterCompact.state.compactedSummary).toContain("Compacted");
    expect(Object.keys(afterCompact.state.providerSessions)).toEqual([]);
  });
});
