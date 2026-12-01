import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequirement, getRequirement, initProject, propose, updateProjectConfig } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const runningServers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;

const HARNESSES: HarnessInfo[] = [
  {
    id: "codex",
    label: "Codex",
    subscription: "Test",
    installed: true,
    executable: "codex",
    models: [
      { id: "gpt-5-mini", tier: "balanced", source: "detected" },
      { id: "gpt-5.2-codex", tier: "sota", source: "detected" },
    ],
    defaultModel: "gpt-5-mini",
    detectedAt: Date.now(),
  },
];

beforeEach(() => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-approve-auto-hub-"));
  tempDirs.push(hubDir);
  process.env.WORKBENCH_HUB_DIR = hubDir;
});

afterEach(() => {
  while (runningServers.length > 0) runningServers.pop()!.stop();
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-approve-auto-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const ready = true;\n");
  execFileSync("git", ["add", "index.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return fs.realpathSync(dir);
}

function makeExecutor(): HubExecutor {
  return new HubExecutor({
    initialHarnesses: HARNESSES,
    commandBuilder: () => ({
      command: process.execPath,
      args: ["-e", "console.log('mock implement done')"],
      displayCommand: "mock-agent",
    }),
  });
}

/** 预置一个方案待批准的 Git 项目；可选 Worktree 初始化脚本用于拖慢批准请求。 */
async function setupRepo(options: { setupScript?: string } = {}): Promise<string> {
  const repo = initGitRepo();
  await initProject(repo, {
    name: "ApproveAutoImplement",
    privacyMode: "local",
    routing: { ...buildInitialProjectRouting(HARNESSES), autoReview: false, autoHeal: false },
  });
  if (options.setupScript) {
    await updateProjectConfig(repo, { worktree: { enabled: true, setupScript: options.setupScript } });
  }
  await createRequirement(repo, {
    goal: "批准方案后必须立即开始实施",
    criteria: [{ id: "AC-1", description: "echo 验证", required: true, command: "echo ok" }],
  });
  await propose(repo, "REQ-001", { designMarkdown: "# 方案\n批准后自动开始实施。", actor: "agent" });
  return repo;
}

async function startServer(repo: string): Promise<WorkbenchServerHandle> {
  const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, executor: makeExecutor() });
  runningServers.push(server);
  return server;
}

function approveUrl(server: WorkbenchServerHandle): string {
  return `${server.url}/api/requirements/REQ-001/approve`;
}

function revision(repo: string): number {
  return getRequirement(repo, "REQ-001").state.revision;
}

function implementRuns(repo: string) {
  return (getRequirement(repo, "REQ-001").state.agentRuns ?? []).filter((run) => run.action === "implement");
}

async function waitForImplementRun(repo: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = implementRuns(repo)[0];
    if (run) return run;
    await delay(50);
  }
  return null;
}

/** 等运行收尾，避免测试清理临时仓库时 finalize 仍在校验目录。 */
async function waitForRunSettled(repo: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = implementRuns(repo)[0];
    if (!run || run.status !== "running") break;
    await delay(50);
  }
  // 状态落盘后 finalize 还会写交接包；留出收尾窗口再删除临时仓库。
  await delay(250);
}

describe("POST /approve autoImplement", () => {
  test("autoImplement 在批准请求内直接启动实施运行并返回运行记录", async () => {
    const repo = await setupRepo();
    const server = await startServer(repo);

    const resp = await fetch(approveUrl(server), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: revision(repo), autoImplement: true }),
    });

    expect(resp.ok).toBe(true);
    const body = (await resp.json()) as {
      detail?: { state?: { stage?: string } };
      run?: { action?: string; status?: string };
      target?: { harness?: string; model?: string };
    };
    expect(body.detail?.state?.stage).toBe("coding");
    expect(body.run?.action).toBe("implement");
    expect(body.target?.harness).toBe("codex");
    expect(implementRuns(repo)).toHaveLength(1);
    await waitForRunSettled(repo);
  }, 30_000);

  test("autoImplement 会按用户选择的实施模型与思考强度启动，而不是退回默认路由", async () => {
    const repo = await setupRepo();
    const server = await startServer(repo);

    const resp = await fetch(approveUrl(server), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: revision(repo),
        autoImplement: true,
        harness: "codex",
        model: "gpt-5.2-codex",
        reasoningEffort: "high",
      }),
    });

    expect(resp.ok).toBe(true);
    const body = (await resp.json()) as {
      run?: { action?: string; harness?: string; model?: string; reasoningEffort?: string };
      target?: { harness?: string; model?: string; reasoningEffort?: string };
    };
    expect(body.target).toMatchObject({ harness: "codex", model: "gpt-5.2-codex", reasoningEffort: "high" });
    expect(body.run).toMatchObject({
      action: "implement",
      harness: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
    expect(implementRuns(repo)[0]).toMatchObject({
      harness: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
    await waitForRunSettled(repo);
  }, 30_000);

  test("批准响应在途丢失时，服务端仍会启动实施运行", async () => {
    // 1.5s 的 Worktree 初始化脚本让客户端有机会在批准提交前中断连接。
    const repo = await setupRepo({ setupScript: "sleep 1.5" });
    const server = await startServer(repo);

    const controller = new AbortController();
    const pending = fetch(approveUrl(server), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: revision(repo), autoImplement: true }),
      signal: controller.signal,
    }).catch(() => null);
    await delay(150);
    controller.abort();
    await pending;

    const run = await waitForImplementRun(repo);
    expect(run?.action).toBe("implement");
    expect(getRequirement(repo, "REQ-001").state.stage).toBe("coding");
    await waitForRunSettled(repo);
  }, 30_000);

  test("未请求 autoImplement 的仅批准行为不会启动实施运行", async () => {
    const repo = await setupRepo();
    const server = await startServer(repo);

    const resp = await fetch(approveUrl(server), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: revision(repo) }),
    });

    expect(resp.ok).toBe(true);
    const body = (await resp.json()) as { run?: unknown };
    expect(body.run).toBeUndefined();
    expect(getRequirement(repo, "REQ-001").state.stage).toBe("coding");
    expect(implementRuns(repo)).toHaveLength(0);
  }, 30_000);
});
