import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveDesign,
  createRequirement,
  getProjectStatus,
  initProject,
  propose,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { PreviewManager } from "../../src/hub/preview.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";

const tempDirs: string[] = [];
const managers: PreviewManager[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;

function makeTempHub(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-preview-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
}

function makeGitRepo(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-preview-${name}-`));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  while (managers.length > 0) {
    managers.pop()!.stopAll();
  }
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WB-28 Sandbox PreviewManager & Config", () => {
  test("persists worktree.previewCommand via engine and project API settings patch", async () => {
    makeTempHub();
    const repo = makeGitRepo("cfg");
    await initProject(repo, {
      name: "PreviewCfgRepo",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });

    const updated = await updateProjectConfig(repo, {
      worktree: { previewCommand: "  bun run preview --port $PORT  " },
    });
    expect(updated.worktree?.previewCommand).toBe("bun run preview --port $PORT");

    const handler = createProjectApiHandler({
      executor: new HubExecutor({ initialHarnesses: [] }),
      broadcastUi: () => {},
      ensureWatcherFor: () => {},
      reloadWebBundle: async () => ({ reloaded: false }),
      getHubOutputLanguage: () => "zh-CN",
    });

    const patchRes = await handler(
      new Request("http://127.0.0.1/api/project/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktree: { previewCommand: "node server.js --port=$PORT" } }),
      }),
      new URL("http://127.0.0.1/api/project/settings"),
      repo,
    );
    expect(patchRes?.status).toBe(200);
    expect(getProjectStatus(repo).project?.worktree?.previewCommand).toBe("node server.js --port=$PORT");

    const clearRes = await handler(
      new Request("http://127.0.0.1/api/project/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktree: { previewCommand: "   " } }),
      }),
      new URL("http://127.0.0.1/api/project/settings"),
      repo,
    );
    expect(clearRes?.status).toBe(200);
    expect(getProjectStatus(repo).project?.worktree?.previewCommand).toBeUndefined();
  });

  test("starts real server on allocated free port, is idempotent, reaps grandchild PIDs on stop and idle timeout", async () => {
    makeTempHub();
    const repo = makeGitRepo("lifecycle");
    const grandchildPidFile = path.join(os.tmpdir(), `wb-preview-child-${Date.now()}.pid`);
    const serverScript = path.join(repo, "preview_srv.ts");
    tempDirs.push(grandchildPidFile);

    fs.writeFileSync(
      serverScript,
      [
        `import * as fs from "node:fs";`,
        `import { spawn } from "node:child_process";`,
        `const child = spawn("sleep", ["60"], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid ?? ""));`,
        `Bun.serve({`,
        `  port: Number(process.env.PORT),`,
        `  hostname: "127.0.0.1",`,
        `  fetch() { return new Response("preview-ready:" + process.env.WORKBENCH_REQ_ID); },`,
        `});`,
      ].join("\n"),
    );

    const events: string[] = [];
    const manager = new PreviewManager({
      defaultIdleTimeoutMs: 500,
      onChange: (info) => events.push(`${info.requirementId}:${info.state}`),
    });
    managers.push(manager);

    const started = await manager.startPreview({
      projectRoot: repo,
      requirementId: "REQ-001",
      codeRoot: repo,
      command: `bun run ${JSON.stringify(serverScript)}`,
    });
    expect(started.state).toBe("running");
    expect(started.port).toBeGreaterThan(0);
    expect(started.url).toBe(`http://127.0.0.1:${started.port}`);
    expect(started.pid).toBeGreaterThan(0);

    const httpRes = await fetch(started.url!);
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toBe("preview-ready:REQ-001");

    // Idempotent second start returns same PID and port
    const second = await manager.startPreview({
      projectRoot: repo,
      requirementId: "REQ-001",
      codeRoot: repo,
      command: `bun run ${JSON.stringify(serverScript)}`,
    });
    expect(second.pid).toBe(started.pid);
    expect(second.port).toBe(started.port);

    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const stopped = manager.stopPreview(repo, "REQ-001", "manual");
    expect(stopped.stopped).toBe(true);
    expect(stopped.preview.state).toBe("stopped");
    expect(await waitPidDead(grandchildPid)).toBe(true);

    // Idle timeout automatically reaps server
    const shortLived = await manager.startPreview({
      projectRoot: repo,
      requirementId: "REQ-002",
      codeRoot: repo,
      command: `bun run ${JSON.stringify(serverScript)}`,
      idleTimeoutMs: 250,
    });
    expect(shortLived.state).toBe("running");
    expect(isPidAlive(shortLived.pid!)).toBe(true);
    expect(await waitPidDead(shortLived.pid!)).toBe(true);
    expect(manager.getPreview(repo, "REQ-002").state).toBe("stopped");
    expect(events).toContain("REQ-001:running");
    expect(events).toContain("REQ-001:stopped");
    expect(events).toContain("REQ-002:stopped");
  });

  test("records failed preview state and logTail when startup command exits early, and auto-stops on cancel route", async () => {
    makeTempHub();
    const repo = makeGitRepo("api-routes");
    await initProject(repo, {
      name: "PreviewRouteRepo",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });
    await createRequirement(repo, {
      goal: "测试预览 HTTP 路由与自动回收",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan" });
    await approveDesign(repo, "REQ-001");

    const manager = new PreviewManager();
    managers.push(manager);
    const handler = createProjectApiHandler({
      executor: new HubExecutor({ initialHarnesses: [] }),
      previewManager: manager,
      broadcastUi: () => {},
      ensureWatcherFor: () => {},
      reloadWebBundle: async () => ({ reloaded: false }),
      getHubOutputLanguage: () => "zh-CN",
    });

    // Failing command returns execution error and records logTail
    await expect(
      manager.startPreview({
        projectRoot: repo,
        requirementId: "REQ-001",
        codeRoot: repo,
        command: "echo 'preview boom' >&2; exit 2",
      }),
    ).rejects.toMatchObject({ code: "execution_failed" });
    const failedInfo = manager.getPreview(repo, "REQ-001");
    expect(failedInfo.state).toBe("failed");
    expect(failedInfo.logTail).toContain("preview boom");

    // Configure working command and verify start/get/cancel auto-stop routes
    const serverScript = path.join(repo, "route_srv.ts");
    fs.writeFileSync(
      serverScript,
      `Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("ok") });`,
    );
    await updateProjectConfig(repo, {
      worktree: { enabled: false, previewCommand: `bun run ${JSON.stringify(serverScript)}` },
    });

    const getBefore = await handler(
      new Request("http://127.0.0.1/api/requirements/REQ-001/preview"),
      new URL("http://127.0.0.1/api/requirements/REQ-001/preview"),
      repo,
    );
    expect(getBefore?.status).toBe(200);
    const beforeJson = (await getBefore!.json()) as { configured: boolean; preview: { state: string } };
    expect(beforeJson.configured).toBe(true);
    expect(beforeJson.preview.state).toBe("failed");

    const startRes = await handler(
      new Request("http://127.0.0.1/api/requirements/REQ-001/preview/start", { method: "POST", body: "{}" }),
      new URL("http://127.0.0.1/api/requirements/REQ-001/preview/start"),
      repo,
    );
    expect(startRes?.status).toBe(200);
    const startJson = (await startRes!.json()) as { preview: { state: string; pid: number; url: string } };
    expect(startJson.preview.state).toBe("running");
    expect(isPidAlive(startJson.preview.pid)).toBe(true);

    // Cancel requirement triggers automatic preview cleanup
    const cancelRes = await handler(
      new Request("http://127.0.0.1/api/requirements/REQ-001/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "取消测试并回收预览" }),
      }),
      new URL("http://127.0.0.1/api/requirements/REQ-001/cancel"),
      repo,
    );
    expect(cancelRes?.status).toBe(200);
    expect(await waitPidDead(startJson.preview.pid)).toBe(true);
    expect(manager.getPreview(repo, "REQ-001").state).toBe("stopped");
  });

  test("handles concurrent startPreview without leaking, decouples getPreview from touchPreview, gates LAN requests, and leaves preview running on rejected deliver/merge", async () => {
    makeTempHub();
    const repo = makeGitRepo("guards");
    await initProject(repo, {
      name: "PreviewGuardRepo",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });
    await createRequirement(repo, {
      goal: "测试并发启动、显式续期、LAN 隔离与拒绝交付误杀保护",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan" });
    await approveDesign(repo, "REQ-001");

    const spawnCounterFile = path.join(os.tmpdir(), `wb-preview-spawns-${Date.now()}.txt`);
    const serverScript = path.join(repo, "concurrent_srv.ts");
    tempDirs.push(spawnCounterFile);
    fs.writeFileSync(
      serverScript,
      [
        `import * as fs from "node:fs";`,
        `fs.appendFileSync(${JSON.stringify(spawnCounterFile)}, String(process.pid) + "\\n");`,
        `Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("ok-concurrent") });`,
      ].join("\n"),
    );
    await updateProjectConfig(repo, {
      worktree: { enabled: false, previewCommand: `bun run ${JSON.stringify(serverScript)}` },
    });

    const manager = new PreviewManager({ defaultIdleTimeoutMs: 320 });
    managers.push(manager);

    // 1. Concurrent startPreview must reserve before awaiting port allocation and spawn only 1 process
    const [p1, p2] = await Promise.all([
      manager.startPreview({
        projectRoot: repo,
        requirementId: "REQ-001",
        codeRoot: repo,
        command: `bun run ${JSON.stringify(serverScript)}`,
        idleTimeoutMs: 320,
      }),
      manager.startPreview({
        projectRoot: repo,
        requirementId: "REQ-001",
        codeRoot: repo,
        command: `bun run ${JSON.stringify(serverScript)}`,
        idleTimeoutMs: 320,
      }),
    ]);
    expect(p1.pid).toBe(p2.pid);
    expect(p1.port).toBe(p2.port);
    const spawnedPids = fs.readFileSync(spawnCounterFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    expect(spawnedPids).toHaveLength(1);

    // 2. Stopping mid-reservation cancels cleanly before spawn
    const cancelRace = manager.startPreview({
      projectRoot: repo,
      requirementId: "REQ-002",
      codeRoot: repo,
      command: `bun run ${JSON.stringify(serverScript)}`,
    });
    const immediateStop = manager.stopPreview(repo, "REQ-002", "manual");
    expect(immediateStop.stopped).toBe(true);
    await expect(cancelRace).rejects.toMatchObject({ code: "invalid_transition" });
    expect(fs.readFileSync(spawnCounterFile, "utf8").trim().split(/\r?\n/).filter(Boolean)).toHaveLength(1);

    // 3. getPreview does NOT extend idle timer, while touchPreview extends it
    const firstAccessAt = manager.getPreview(repo, "REQ-001").lastAccessAt!;
    await new Promise((r) => setTimeout(r, 120));
    expect(manager.getPreview(repo, "REQ-001").lastAccessAt).toBe(firstAccessAt);
    const touched = manager.touchPreview(repo, "REQ-001");
    expect(touched.touched).toBe(true);
    expect(touched.preview.lastAccessAt!).toBeGreaterThan(firstAccessAt);
    await new Promise((r) => setTimeout(r, 220));
    expect(manager.getPreview(repo, "REQ-001").state).toBe("running");

    // 4. LAN request sees localOnly=true & url=null, cannot start, CAN stop; rejected deliver/merge do NOT stop
    const handler = createProjectApiHandler({
      executor: new HubExecutor({ initialHarnesses: [] }),
      previewManager: manager,
      isLocalClient: (req) => req.headers.get("x-test-lan") !== "1",
      broadcastUi: () => {},
      ensureWatcherFor: () => {},
      reloadWebBundle: async () => ({ reloaded: false }),
      getHubOutputLanguage: () => "zh-CN",
    });

    const lanGet = await handler(
      new Request("http://192.168.1.50:4318/api/requirements/REQ-001/preview", {
        headers: { "x-test-lan": "1" },
      }),
      new URL("http://192.168.1.50:4318/api/requirements/REQ-001/preview"),
      repo,
    );
    const lanGetJson = (await lanGet!.json()) as { localOnly: boolean; preview: { url: string | null; state: string } };
    expect(lanGetJson.localOnly).toBe(true);
    expect(lanGetJson.preview.state).toBe("running");
    expect(lanGetJson.preview.url).toBeNull();

    await expect(
      handler(
        new Request("http://192.168.1.50:4318/api/requirements/REQ-001/preview/start", {
          method: "POST",
          headers: { "x-test-lan": "1" },
          body: "{}",
        }),
        new URL("http://192.168.1.50:4318/api/requirements/REQ-001/preview/start"),
        repo,
      ),
    ).rejects.toMatchObject({ code: "capability_unsupported" });

    // Rejected deliver / merge-local must keep preview running
    manager.touchPreview(repo, "REQ-001");
    await expect(
      handler(
        new Request("http://127.0.0.1:4318/api/requirements/REQ-001/deliver", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ files: ["app.ts"], commitMessage: "deliver", expectedRevision: 9999 }),
        }),
        new URL("http://127.0.0.1:4318/api/requirements/REQ-001/deliver"),
        repo,
      ),
    ).rejects.toThrow();
    await expect(
      handler(
        new Request("http://127.0.0.1:4318/api/requirements/REQ-001/merge-local", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: 9999 }),
        }),
        new URL("http://127.0.0.1:4318/api/requirements/REQ-001/merge-local"),
        repo,
      ),
    ).rejects.toThrow();
    expect(manager.getPreview(repo, "REQ-001").state).toBe("running");

    // LAN client CAN still stop a running preview
    const lanStop = await handler(
      new Request("http://192.168.1.50:4318/api/requirements/REQ-001/preview/stop", {
        method: "POST",
        headers: { "x-test-lan": "1" },
        body: "{}",
      }),
      new URL("http://192.168.1.50:4318/api/requirements/REQ-001/preview/stop"),
      repo,
    );
    expect(lanStop?.status).toBe(200);
    expect(await waitPidDead(p1.pid!)).toBe(true);
    expect(manager.getPreview(repo, "REQ-001").state).toBe("stopped");
  });
});
