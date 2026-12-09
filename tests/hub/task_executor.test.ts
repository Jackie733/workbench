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
  readProjectMeta,
  updateProjectConfig,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import type { HarnessInfo, ReasoningEffort } from "../../src/hub/types.ts";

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

async function waitForIdle(executor: HubExecutor, repoRoot: string, completed = () => true): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0) {
      await new Promise((r) => setTimeout(r, 40));
      if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0 && completed()) return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for executor to become idle");
}

function makeHydrogenHarness(overrides: {
  installed?: boolean;
  efforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
} = {}): HarnessInfo {
  const installed = overrides.installed ?? true;
  const efforts = overrides.efforts ?? ["low", "medium", "high"];
  const effortVariants: Partial<Record<ReasoningEffort, string>> = {};
  for (const effort of efforts) effortVariants[effort] = `gemini-4-hydrogen-${effort}`;
  return {
    id: "agy",
    label: "AGY",
    subscription: "none",
    installed,
    executable: installed ? "agy" : null,
    defaultModel: installed ? "gemini-4-hydrogen" : null,
    detectedAt: Date.now(),
    models: installed
      ? [{
          id: "gemini-4-hydrogen",
          label: "Gemini 4 Hydrogen",
          tier: "sota",
          source: "detected",
          supportedEfforts: efforts,
          defaultEffort: overrides.defaultEffort ?? "high",
          effortVariants,
        }]
      : [],
  };
}

function makeCodexHarness(installed = true): HarnessInfo {
  return {
    id: "codex",
    label: "Codex",
    subscription: "none",
    installed,
    executable: installed ? "codex" : null,
    models: [],
    defaultModel: installed ? "gpt" : null,
    detectedAt: Date.now(),
  };
}

function makeNoopMockDriver(): HarnessRunDriver {
  return {
    id: "headless_cli",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText(options.permissionPolicy === "active_review" ? "审查完成。" : "已完成。");
        return { exitCode: 0 };
      })();
      return {
        driverId: "headless_cli",
        capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
        done,
        cancel: () => {},
        steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
}

function makeArgCaptureDriver(capture: { args?: string[]; action?: string }): HarnessRunDriver {
  return {
    id: "headless_cli",
    canHandle: () => true,
    resolveSpawn: (ctx) => {
      capture.args = ctx.built.args;
      capture.action = ctx.action;
      return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
    },
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText(options.permissionPolicy === "active_review" ? "审查完成。" : "已完成。");
        return { exitCode: 0 };
      })();
      return {
        driverId: "headless_cli",
        capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
        done,
        cancel: () => {},
        steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
}

describe("Workbench v7 L1 HubExecutor", () => {
  test("Plan refuses to launch when the required system sandbox is disabled", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot);
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    const previous = process.env.WORKBENCH_DISABLE_OS_SANDBOX;
    process.env.WORKBENCH_DISABLE_OS_SANDBOX = "1";
    try {
      await expect(executor.dispatchTaskTurn(repoRoot, task.id, { text: "/plan inspect app" }))
        .rejects.toThrow("所需系统沙箱不可用");
      expect(getTask(repoRoot, task.id).state.runs).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.WORKBENCH_DISABLE_OS_SANDBOX;
      else process.env.WORKBENCH_DISABLE_OS_SANDBOX = previous;
    }
  });

  test.skipIf(!isOsSandboxAvailable()).each(["app-server", "CLI fallback"])(
    "Codex Plan can read source and create or update plan.md but cannot modify source (%s)",
    async (transport) => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot);
      const task = await createTask(repoRoot);
      const worktree = await createTaskWorktree(repoRoot, task.id);
      const executable = path.join(path.dirname(repoRoot), "codex");
      const planPath = path.join(repoRoot, ".workbench", "tasks", task.id, "plan.md");
      const useFallback = transport === "CLI fallback";
      fs.writeFileSync(executable, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const send = (message) => console.log(JSON.stringify(message));
function savePlan(cwd) {
  const source = Bun.spawnSync(["cat", "app.ts"], { cwd });
  if (source.exitCode !== 0) throw new Error(source.stderr.toString());
  for (const src of new Set([join(cwd, "app.ts"), ${JSON.stringify(path.join(repoRoot, "app.ts"))}])) {
    try {
      appendFileSync(src, "// Plan must not be able to write this\\n");
    } catch (error) {
      if (["EROFS", "EACCES", "EPERM"].includes(error.code)) continue;
      throw error;
    }
    throw new Error("Plan source is writable: " + src);
  }
  appendFileSync(${JSON.stringify(planPath)}, "- Inspect " + source.stdout.toString());
}
if (process.argv[2] === "exec") {
  if (!process.argv.includes("--dangerously-bypass-approvals-and-sandbox")) process.exit(2);
  savePlan(process.cwd());
  send({ type: "thread.started", thread_id: "fixture-headless-thread" });
  send({ type: "turn.completed" });
  process.exit(0);
}
if (${useFallback}) process.exit(1);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: {} });
  } else if (method === "thread/start" || method === "thread/resume") {
    send({ id, result: { thread: { id: "fixture-rpc-thread" } } });
  } else if (method === "turn/start") {
    if (params.sandboxPolicy.type !== "externalSandbox" || params.approvalPolicy !== "never") {
      throw new Error("Plan should use only the external sandbox");
    }
    savePlan(params.cwd);
    send({ id, result: { turn: { id: "plan-turn" } } });
    send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
}
`, { mode: 0o755 });
      const executor = new HubExecutor({ initialHarnesses: [{ ...makeCodexHarness(), executable }] });
      const runnerOverride = { harness: "codex", model: "gpt" } as const;
      await executor.dispatchTaskTurn(repoRoot, task.id, { mode: "plan", text: "Inspect app", runnerOverride });
      await waitForIdle(executor, repoRoot);
      await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/plan verify app", runnerOverride });
      await waitForIdle(executor, repoRoot);

      const { state, planMarkdown } = getTask(repoRoot, task.id);
      expect(state.attentionReason).toBeNull();
      expect(state.runs.map(({ status }) => status)).toEqual(useFallback
        ? ["failed", "succeeded", "failed", "succeeded"]
        : ["succeeded", "succeeded"]);
      const successfulPlans = state.runs.filter(({ status }) => status === "succeeded");
      expect(successfulPlans.map(({ action, handoffMode }) => [action, handoffMode])).toEqual([
        ["plan", useFallback ? "fresh_handoff" : "first_run"],
        ["plan", "native_resume"],
      ]);
      expect(planMarkdown).toBe("- Inspect export const x = 1;\n".repeat(2));
      for (const root of [repoRoot, worktree.path!]) {
        expect(fs.readFileSync(path.join(root, "app.ts"), "utf8")).toBe("export const x = 1;\n");
      }
    },
  );

  test("uses the selected model for turns and heals, and the configured reviewer for both review paths", async () => {
    const repoRoot = makeTempGitRepo();
    const reviewer = { harness: "agy", model: "review-model", reasoningEffort: "medium" } as const;
    const conversationModel = { harness: "codex", model: "chosen-model", reasoningEffort: "high" } as const;
    await initProject(repoRoot, { routing: { reviewer } });
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "check", name: "Check x", command: "grep -q 'x = 3' app.ts", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true, autoReview: true },
    });

    let codingRuns = 0;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const isReview = options.permissionPolicy === "active_review";
        const done = (async () => {
          if (!isReview) {
            codingRuns += 1;
            const value = codingRuns === 1 ? 2 : 3;
            fs.writeFileSync(path.join(options.cwd, "app.ts"), `export const x = ${value};\n`, "utf8");
            options.onReplyText(`已将 x 更新为 ${value}。`);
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
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const task = await createTask(repoRoot, { title: "Update x", tier: "sota" });
    await createTaskWorktree(repoRoot, task.id);

    const res = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "把 x 改成 2",
      runnerOverride: conversationModel,
    });
    expect(res.kind).toBe("dispatched");
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    // The failed check triggers one heal. A review block leaves the decision to the user.
    const detail = getTask(repoRoot, task.id);
    expect(detail.state.runs.map(({ action, harness, model, reasoningEffort }) => ({
      action, harness, model, reasoningEffort,
    }))).toEqual([
      { action: "turn", ...conversationModel },
      { action: "heal", ...conversationModel },
      { action: "review", ...reviewer },
    ]);
    expect(detail.state.latestChecks?.allPassed).toBe(true);
    expect(detail.state.latestReview?.verdict).toBe("block");
    expect(detail.derivedStatus).toBe("review_concern");
    expect(detail.state.messages.some((m) => m.role === "assistant" && m.text.includes("更新为"))).toBe(true);
    expect(detail.state.messages.some((m) => m.role === "reviewer" && m.reviewReport?.verdict === "block")).toBe(true);

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/review",
      runnerOverride: conversationModel,
    });
    await waitForIdle(executor, repoRoot);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...reviewer });

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "turn", ...conversationModel });
  });

  test("migrates a legacy reviewer rule to an installed CLI before running review", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const fallbackReviewer = { harness: "codex", model: "codex-auto-review" } as const;
    fs.writeFileSync(projectFile, JSON.stringify({
      ...project,
      routing: {
        reviewer: {
          primary: { harness: "agy", model: "gemini-4-argon" },
          fallbacks: [fallbackReviewer],
        },
      },
    }));

    const harnesses: HarnessInfo[] = [
      { id: "agy", label: "AGY", subscription: "none", installed: false, executable: null, models: [], defaultModel: null, detectedAt: Date.now() },
      { id: "codex", label: "Codex", subscription: "none", installed: true, executable: "codex", models: [], defaultModel: "gpt", detectedAt: Date.now() },
    ];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("审查完成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: harnesses, driverRegistry: new RunDriverRegistry([mockDriver]) });
    const task = await createTask(repoRoot, { title: "Legacy reviewer" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...fallbackReviewer });
    expect(readProjectMeta(repoRoot).routing).toEqual({ reviewer: fallbackReviewer });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: fallbackReviewer });
  });

  test("keeps legacy reviewer candidates when the project is renamed before the first run", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const fallbackReviewer = { harness: "codex", model: "codex-auto-review" } as const;
    const legacyRouting = {
      reviewer: {
        primary: { harness: "agy", model: "gemini-4-argon" },
        fallbacks: [fallbackReviewer],
      },
    };
    fs.writeFileSync(projectFile, JSON.stringify({ ...project, routing: legacyRouting }));

    // Rename happens before any harness discovery or review run.
    await updateProjectConfig(repoRoot, { name: "Renamed project" });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual(legacyRouting);

    const harnesses: HarnessInfo[] = [
      { id: "agy", label: "AGY", subscription: "none", installed: false, executable: null, models: [], defaultModel: null, detectedAt: Date.now() },
      { id: "codex", label: "Codex", subscription: "none", installed: true, executable: "codex", models: [], defaultModel: "gpt", detectedAt: Date.now() },
    ];
    const executor = new HubExecutor({ initialHarnesses: harnesses, driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]) });
    const task = await createTask(repoRoot, { title: "Renamed reviewer" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...fallbackReviewer });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: fallbackReviewer });
  });

  test("keeps the legacy reviewer list when only unrelated CLIs are installed and migrates once a candidate appears", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const fallbackReviewer = { harness: "codex", model: "codex-auto-review" } as const;
    const legacyRouting = {
      reviewer: {
        primary: { harness: "agy", model: "gemini-4-argon" },
        fallbacks: [fallbackReviewer],
      },
    };
    fs.writeFileSync(projectFile, JSON.stringify({ ...project, routing: legacyRouting }));

    const task = await createTask(repoRoot, { title: "Deferred reviewer" });
    await createTaskWorktree(repoRoot, task.id);

    // First run: only an unrelated CLI (opencode) is installed.
    let harnesses: HarnessInfo[] = [
      { id: "agy", label: "AGY", subscription: "none", installed: false, executable: null, models: [], defaultModel: null, detectedAt: Date.now() },
      { id: "codex", label: "Codex", subscription: "none", installed: false, executable: null, models: [], defaultModel: null, detectedAt: Date.now() },
      { id: "opencode", label: "OpenCode", subscription: "none", installed: true, executable: "opencode", models: [], defaultModel: null, detectedAt: Date.now() },
    ];
    const executor = new HubExecutor({
      harnessProbe: async () => harnesses,
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    // None of the candidates are installed, so the list survives and runtime falls back to primary.
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual(legacyRouting);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "review",
      harness: "agy",
      model: "gemini-4-argon",
    });

    // The old candidate CLI (codex) is installed later; the next run migrates to the fallback.
    harnesses = [
      { id: "agy", label: "AGY", subscription: "none", installed: false, executable: null, models: [], defaultModel: null, detectedAt: Date.now() },
      { id: "codex", label: "Codex", subscription: "none", installed: true, executable: "codex", models: [], defaultModel: "gpt", detectedAt: Date.now() },
    ];
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(
      executor,
      repoRoot,
      () => getTask(repoRoot, task.id).state.runs.filter((r) => r.action === "review").length >= 2,
    );

    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...fallbackReviewer });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: fallbackReviewer });
  });

  test("resolves a legacy AGY reviewer variant to its configured thinking depth", async () => {
    const repoRoot = makeTempGitRepo();
    const configuredReviewer = { harness: "agy", model: "gemini-4-hydrogen-low" } as const;
    await initProject(repoRoot, {
      routing: { reviewer: configuredReviewer },
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
      checks: { commands: [] },
    });

    const harnesses: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "none",
        installed: true,
        executable: "agy",
        defaultModel: "gemini-4-hydrogen",
        detectedAt: Date.now(),
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            tier: "sota",
            source: "detected",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "high",
            effortVariants: {
              low: "gemini-4-hydrogen-low",
              medium: "gemini-4-hydrogen-medium",
              high: "gemini-4-hydrogen-high",
            },
          },
        ],
      },
    ];

    let reviewArgs: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        if (ctx.action === "review") reviewArgs = ctx.built.args;
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("审查完成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: harnesses, driverRegistry: new RunDriverRegistry([mockDriver]) });
    const task = await createTask(repoRoot, { title: "Variant reviewer" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    // The run records the family model plus the effort implied by the configured variant id.
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "review",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
    // The actual CLI command launches the configured variant, not the family default (high).
    expect(reviewArgs).toContain("gemini-4-hydrogen-low");
    expect(reviewArgs).not.toContain("gemini-4-hydrogen-high");
  });

  test("re-probes installed CLIs before migrating a legacy reviewer so an uninstalled primary is skipped", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const fallbackReviewer = { harness: "codex", model: "codex-auto-review" } as const;
    fs.writeFileSync(projectFile, JSON.stringify({
      ...project,
      routing: {
        reviewer: {
          primary: { harness: "agy", model: "gemini-4-argon" },
          fallbacks: [fallbackReviewer],
        },
      },
    }));

    // The cache still believes the primary AGY is installed; a fresh probe sees it uninstalled.
    const cachedHarnesses: HarnessInfo[] = [makeHydrogenHarness(), makeCodexHarness()];
    const freshHarnesses: HarnessInfo[] = [makeHydrogenHarness({ installed: false }), makeCodexHarness()];
    let probes = 0;
    const executor = new HubExecutor({
      initialHarnesses: cachedHarnesses,
      harnessProbe: async () => {
        probes += 1;
        return freshHarnesses;
      },
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    const task = await createTask(repoRoot, { title: "Stale reviewer cache" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    expect(probes).toBeGreaterThan(0);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...fallbackReviewer });
    expect(readProjectMeta(repoRoot).routing).toEqual({ reviewer: fallbackReviewer });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: fallbackReviewer });
  });

  test("dispatches the explicitly selected model while the initial catalog probe is pending", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
      checks: { commands: [] },
    });
    const task = await createTask(repoRoot, { title: "Dispatch while discovery is pending" });
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<HarnessInfo[]>();
    const executor = new HubExecutor({
      harnessProbe: () => {
        started.resolve();
        return pending.promise;
      },
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    const selected = { harness: "agy", model: "new-model-not-in-catalog" } as const;
    const refresh = executor.refreshHarnesses();
    try {
      await started.promise;
      const dispatch = await executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "Run with the selected model",
        runnerOverride: selected,
      });
      await waitForIdle(executor, repoRoot, () =>
        getTask(repoRoot, task.id).state.runs.some((run) => run.id === dispatch.runId && run.status === "succeeded"),
      );
      expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject(selected);
    } finally {
      pending.resolve([makeHydrogenHarness()]);
      await refresh;
      await executor.shutdownAll();
    }
  });

  test("resumes a historical AGY variant conversation at its implied thinking depth", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
      checks: { commands: [] },
    });

    const task = await createTask(repoRoot, { title: "Historical variant turn" });
    await createTaskWorktree(repoRoot, task.id);
    // Simulate a run recorded before variant resolution existed: variant id, no separate depth.
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-historical",
      taskId: task.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      status: "succeeded",
      startedAt: Date.now() - 2_000,
      endedAt: Date.now() - 1_000,
      exitCode: 0,
      durationMs: 1_000,
      logPath: "runs/run-historical.log",
    });
    // The old code keyed the cursor by the variant id; the normalized family key is absent.
    await updateTaskProviderSession(repoRoot, task.id, "lead::agy::gemini-4-hydrogen-low", {
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      sessionId: "sess-legacy-agy",
      lastSyncedMessageId: "msg-historical",
      lastSyncedRunId: "run-historical",
      lastSyncedAt: Date.now() - 1_000,
      lastDispatchId: "run-historical",
      healthy: true,
    });

    const capture: { args?: string[]; action?: string } = {};
    const executor = new HubExecutor({
      initialHarnesses: [makeHydrogenHarness()],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot, () =>
      getTask(repoRoot, task.id).state.runs.some((run) => run.id !== "run-historical" && run.action === "turn"),
    );

    expect(capture.action).toBe("turn");
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
      handoffMode: "native_resume",
    });
    // The legacy cursor resumes the original native session at the implied depth.
    expect(capture.args).toContain("--conversation");
    expect(capture.args).toContain("sess-legacy-agy");
    expect(capture.args).toContain("gemini-4-hydrogen-low");
    expect(capture.args).not.toContain("gemini-4-hydrogen-high");
  });

  test("resumes an AGY conversation keyed by the default effort variant when no depth is configured", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
      checks: { commands: [] },
    });

    const task = await createTask(repoRoot, { title: "Default variant turn" });
    await createTaskWorktree(repoRoot, task.id);
    // A prior run recorded the family model without a separate depth; the CLI actually launched
    // the default (high) variant and keyed its cursor by that variant id.
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-family-default",
      taskId: task.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      status: "succeeded",
      startedAt: Date.now() - 2_000,
      endedAt: Date.now() - 1_000,
      exitCode: 0,
      durationMs: 1_000,
      logPath: "runs/run-family-default.log",
    });
    await updateTaskProviderSession(repoRoot, task.id, "lead::agy::gemini-4-hydrogen-high", {
      harness: "agy",
      model: "gemini-4-hydrogen-high",
      sessionId: "sess-default-agy",
      lastSyncedMessageId: "msg-default",
      lastSyncedRunId: "run-family-default",
      lastSyncedAt: Date.now() - 1_000,
      lastDispatchId: "run-family-default",
      healthy: true,
    });

    const capture: { args?: string[]; action?: string } = {};
    const executor = new HubExecutor({
      initialHarnesses: [makeHydrogenHarness()],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot, () =>
      getTask(repoRoot, task.id).state.runs.some((run) => run.id !== "run-family-default" && run.action === "turn"),
    );

    expect(capture.action).toBe("turn");
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      handoffMode: "native_resume",
    });
    // The cursor lookup must find the default variant key and resume that native session.
    expect(capture.args).toContain("--conversation");
    expect(capture.args).toContain("sess-default-agy");
    expect(capture.args).toContain("gemini-4-hydrogen-high");
  });

  test("clamps a legacy reviewer depth to the current AGY variant range", async () => {
    const repoRoot = makeTempGitRepo();
    const configuredReviewer = {
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      reasoningEffort: "minimal",
    } as const;
    await initProject(repoRoot, {
      routing: { reviewer: configuredReviewer },
      automation: { autoCheck: false, autoHeal: false, autoReview: false },
      checks: { commands: [] },
    });

    const capture: { args?: string[]; action?: string } = {};
    const executor = new HubExecutor({
      // The current catalog only supports low and high; `minimal` must adapt to low.
      initialHarnesses: [makeHydrogenHarness({ efforts: ["low", "high"], defaultEffort: "high" })],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });
    const task = await createTask(repoRoot, { title: "Clamped reviewer depth" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "review",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
    expect(capture.args).toContain("gemini-4-hydrogen-low");
    expect(capture.args).not.toContain("gemini-4-hydrogen-high");
  });

  test("handles /check, /compact, and queues a Plan steer during an Auto run", async () => {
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
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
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
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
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

    // A Plan message cannot steer the active Full Access run; it must get its own sandbox.
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第一条指令" });
    const queued = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第二条排队指令", mode: "plan", dispatch: "steer" });
    expect(queued.kind).toBe("queued");

    releaseFirstRun();
    await waitForIdle(executor, repoRoot);

    expect(runNumber).toBe(2);
    expect(seenPrompts[1]).toContain("第二条排队指令");
    expect(getTask(repoRoot, task.id).state.runs.map(({ action }) => action)).toEqual(["turn", "plan"]);

    // 3. /compact clears provider sessions and records compacted summary.
    const comp = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/compact" });
    expect(comp.kind).toBe("compacted");
    const afterCompact = getTask(repoRoot, task.id);
    expect(afterCompact.state.compactedSummary).toContain("Compacted");
    expect(Object.keys(afterCompact.state.providerSessions)).toEqual([]);
  });
});
