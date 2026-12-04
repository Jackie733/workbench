import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getDaemonStatus, startDaemon, stopDaemon } from "../../src/cli/daemon.ts";
import { approveDesign, authorizeFastTrack, createRequirement, getRequirement, initProject, propose, startAgentRun, updateDesign } from "../../src/core/engine.ts";
import { runVerification } from "../../src/core/runner.ts";
import { classifyTier, discoverHarnesses, discoverHarnessesQuick } from "../../src/hub/discovery.ts";
import { buildHarnessCommand, HubExecutor, resolveRunTimeouts } from "../../src/hub/executor.ts";
import { synthesizeHandoffPacket } from "../../src/hub/handoff.ts";
import {
  browseDirectory,
  isAutoRegistrableProjectRoot,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  setActiveHubProject,
  updateHubProject,
  updateHubProjectMeta,
} from "../../src/hub/registry.ts";
import { buildInitialProjectRouting, detectRateLimitOrQuotaError, resolveRouteCandidates } from "../../src/hub/routing.ts";
import { clearModelCooldown, isModelCoolingDown, recordModelRunOutcome } from "../../src/hub/telemetry.ts";
import type { HarnessInfo, ModelTarget } from "../../src/hub/types.ts";
import type { AgentAction } from "../../src/core/types.ts";
import { getModelEffortCapability } from "../../src/web/state.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
const origHubPidEnv = process.env.WORKBENCH_HUB_PID;
const origChromePath = process.env.WORKBENCH_CHROME_PATH;
let activeTempHub: string | null = null;

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hub-test-"));
  tempDirs.push(dir);
  activeTempHub = dir;
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

beforeEach(() => {
  makeTempHub();
  process.env.WORKBENCH_CHROME_PATH = "/nonexistent-chrome-for-test";
});

function makeGitRepo(name = "repo"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-${name}-`));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    servers.pop()!.stop();
  }
  if (activeTempHub && process.env.WORKBENCH_HUB_DIR === activeTempHub) {
    await stopDaemon().catch(() => {});
  }
  activeTempHub = null;
  if (origHubPidEnv === undefined) delete process.env.WORKBENCH_HUB_PID;
  else process.env.WORKBENCH_HUB_PID = origHubPidEnv;
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  if (origChromePath === undefined) delete process.env.WORKBENCH_CHROME_PATH;
  else process.env.WORKBENCH_CHROME_PATH = origChromePath;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WB-08 multi-project hub registry and daemon", () => {
  test("manages multi-project registry, safe directory browsing, and isolated project API routing", async () => {
    makeTempHub();
    const repoA = makeGitRepo("alpha");
    const repoB = makeGitRepo("beta");
    await initProject(repoA, { name: "Alpha", privacyMode: "local" });
    await initProject(repoB, { name: "Beta", privacyMode: "local" });

    const { project: pA } = registerHubProject(repoA);
    const { project: pB } = registerHubProject(repoB);
    expect(readHubConfig().projects.length).toBe(2);
    expect(readHubConfig().activeProjectId).toBe(pB.id);

    setActiveHubProject(pA.id);
    expect(readHubConfig().activeProjectId).toBe(pA.id);

    const browse = browseDirectory(path.dirname(repoA));
    const entryA = browse.entries.find((e) => e.path === fs.realpathSync(repoA));
    expect(entryA?.isGitRepo).toBe(true);
    expect(entryA?.workbenchInitialized).toBe(true);

    const server = await startWorkbenchServer({ root: repoA, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);

    const state = await (await fetch(`${server.url}/api/hub/state`)).json() as Record<string, unknown> & {
      projects: Array<Record<string, unknown>>;
    };
    expect(Object.keys(state).sort()).toEqual([
      "hubMode", "activeProjectId", "projects", "harnesses", "routing", "outputLanguage",
      "activeRuns", "cooldownCount",
    ].sort());
    expect(state.projects.map((project) => project.id).sort()).toEqual([pA.id, pB.id].sort());
    for (const project of state.projects) {
      expect(project).not.toHaveProperty("nodeId");
      expect(project).not.toHaveProperty("nodeName");
      expect(project).not.toHaveProperty("nodeOnline");
    }

    await createRequirement(repoA, { goal: "Alpha only task" });
    await createRequirement(repoB, { goal: "Beta only task" });

    const listA = (await (await fetch(`${server.url}/api/requirements?project=${pA.id}`)).json()) as {
      items: Array<{ title: string }>;
    };
    const listB = (await (await fetch(`${server.url}/api/requirements?project=${pB.id}`)).json()) as {
      items: Array<{ title: string }>;
    };
    expect(listA.items.map((i) => i.title)).toEqual(["Alpha only task"]);
    expect(listB.items.map((i) => i.title)).toEqual(["Beta only task"]);

    // Persists project pin state via API and registry helper
    const metaResp = await fetch(`${server.url}/api/hub/projects/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: pA.id, pinned: true }),
    });
    expect(metaResp.status).toBe(200);
    const updatedCfg = readHubConfig();
    const updatedA = updatedCfg.projects.find((p) => p.id === pA.id);
    expect(updatedA?.pinned).toBe(true);

    updateHubProjectMeta(pA.id, { pinned: false });
    const clearedA = readHubConfig().projects.find((p) => p.id === pA.id);
    expect(clearedA?.pinned).toBeUndefined();

    // Rejects metadata payloads without a pin value
    const emptyMetaResp = await fetch(`${server.url}/api/hub/projects/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: pA.id }),
    });
    expect(emptyMetaResp.status).toBe(400);

    removeHubProject(pB.id);
    expect(readHubConfig().projects.length).toBe(1);
  });

  test("updates project name and root via updateHubProject, PATCH /api/hub/projects/:id, and DELETE guards", async () => {
    const hubDir = makeTempHub();
    const repoInit = makeGitRepo("edit-init");
    const repoUninit = makeGitRepo("edit-uninit");
    const repoMoved = makeGitRepo("edit-moved");
    const movedAlias = path.join(hubDir, "moved-alias");
    fs.symlinkSync(repoMoved, movedAlias, "dir");

    await initProject(repoInit, { name: "Initial Name", privacyMode: "local" });
    const { project: pInit } = registerHubProject(repoInit, { activate: true });
    const { project: pUninit } = registerHubProject(repoUninit, { activate: false });
    updateHubProjectMeta(pInit.id, { pinned: true });

    // Direct registry update: rename + symlink canonicalization while preserving id & pinned
    const directRes = updateHubProject(pInit.id, { name: "Direct Rename" });
    expect(directRes.project.id).toBe(pInit.id);
    expect(directRes.project.name).toBe("Direct Rename");
    expect(directRes.project.pinned).toBe(true);
    expect(() => updateHubProject(pInit.id, { name: "   " })).toThrow();
    expect(() => updateHubProject(pInit.id, { root: repoUninit })).toThrow();
    expect(() => updateHubProject("missing-id", { name: "Nope" })).toThrow();

    let doneFile = "";
    const activeExecutor = new HubExecutor({
      initialHarnesses: [
        { id: "codex", label: "Codex", subscription: "Plus", installed: true, executable: "codex", models: [], defaultModel: "gpt-6-astra", detectedAt: Date.now() },
      ],
      commandBuilder: () => ({
        command: "bash",
        args: ["-c", `while [ ! -f "${doneFile}" ]; do sleep 0.05; done`],
        displayCommand: "mock-wait",
      }),
    });
    const server = await startWorkbenchServer({
      root: repoInit,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor: activeExecutor,
    });
    servers.push(server);

    // 1. Renaming initialized project updates both hub.json and .workbench/project.json
    const renameInitResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pInit.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Renamed Initialized" }),
    });
    expect(renameInitResp.status).toBe(200);
    const renameInitBody = (await renameInitResp.json()) as { project: { id: string; name: string }; rootChanged: boolean };
    expect(renameInitBody.rootChanged).toBe(false);
    expect(renameInitBody.project.name).toBe("Renamed Initialized");
    expect(readHubConfig().projects.find((p) => p.id === pInit.id)?.name).toBe("Renamed Initialized");
    const diskProjectJson = JSON.parse(fs.readFileSync(path.join(repoInit, ".workbench/project.json"), "utf8")) as { name: string };
    expect(diskProjectJson.name).toBe("Renamed Initialized");

    // 2. PATCH /api/project/settings { name } syncs hub.json
    const settingsResp = await fetch(`${server.url}/api/project/settings?project=${encodeURIComponent(pInit.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Synced From Settings" }),
    });
    expect(settingsResp.status).toBe(200);
    expect(readHubConfig().projects.find((p) => p.id === pInit.id)?.name).toBe("Synced From Settings");

    // 3. Renaming uninitialized project updates hub.json without creating .workbench/
    const renameUninitResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pUninit.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Renamed Uninit" }),
    });
    expect(renameUninitResp.status).toBe(200);
    expect(readHubConfig().projects.find((p) => p.id === pUninit.id)?.name).toBe("Renamed Uninit");
    expect(fs.existsSync(path.join(repoUninit, ".workbench"))).toBe(false);

    // 4. Changing root via symlink canonicalizes path, preserves ID, and rejects duplicate path
    const dupResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pUninit.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: repoInit }),
    });
    expect(dupResp.status).toBe(400);

    const moveResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pUninit.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Moved Project", root: movedAlias }),
    });
    expect(moveResp.status).toBe(200);
    const moveBody = (await moveResp.json()) as { project: { id: string; name: string; root: string }; rootChanged: boolean };
    expect(moveBody.rootChanged).toBe(true);
    expect(moveBody.project.id).toBe(pUninit.id);
    expect(moveBody.project.root).toBe(fs.realpathSync(repoMoved));
    expect(moveBody.project.name).toBe("Moved Project");

    // 5. Unknown project DELETE returns 404
    const delMissingResp = await fetch(`${server.url}/api/hub/projects/nonexistent-id`, { method: "DELETE" });
    expect(delMissingResp.status).toBe(404);

    // 6. Active run blocks root change and DELETE (409), while still allowing display name change
    doneFile = path.join(hubDir, "run-done");
    await createRequirement(repoInit, { goal: "Run lock check" });
    const started = await activeExecutor.startRun({
      root: repoInit,
      requirementId: "REQ-001",
      action: "design",
      harness: "codex",
      model: "gpt-6-astra",
    });

    try {
      const lockedPathResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pInit.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: repoUninit }),
      });
      expect(lockedPathResp.status).toBe(409);

      const renameWhileRunningResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pInit.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed While Running" }),
      });
      expect(renameWhileRunningResp.status).toBe(200);

      const lockedDelResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pInit.id)}`, {
        method: "DELETE",
      });
      expect(lockedDelResp.status).toBe(409);
    } finally {
      fs.writeFileSync(doneFile, "done");
      activeExecutor.cancelRun(started.run.id);
      await new Promise((r) => setTimeout(r, 150));
    }

    // 7. DELETE removes project from hub.json while leaving disk files and .workbench/ intact
    const delInitResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pInit.id)}`, {
      method: "DELETE",
    });
    expect(delInitResp.status).toBe(200);
    expect(readHubConfig().projects.some((p) => p.id === pInit.id)).toBe(false);
    expect(fs.existsSync(path.join(repoInit, "app.ts"))).toBe(true);
    expect(fs.existsSync(path.join(repoInit, ".workbench/project.json"))).toBe(true);
  });

  test("registry drops unknown project metadata while preserving pin state", () => {
    const hubDir = makeTempHub();
    const repo = makeGitRepo("registry-metadata");
    const { config, project } = registerHubProject(repo);
    const configPath = path.join(hubDir, "hub.json");
    fs.writeFileSync(configPath, JSON.stringify({
      ...config,
      projects: [{ ...project, pinned: true, obsoleteMetadata: "unused" }],
    }));

    expect(readHubConfig().projects).toEqual([{ ...project, pinned: true }]);

    updateHubProjectMeta(project.id, { pinned: false });
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(persisted.projects).toEqual([project]);
    expect(readHubConfig().projects).toEqual([project]);
  });

  test("reads historical local registrations, skips remote roots, and preserves local IDs", () => {
    const hubDir = makeTempHub();
    const repo = makeGitRepo("legacy-registry");
    const canonical = fs.realpathSync(repo);
    const { config, project } = registerHubProject(repo);
    const slug = path.basename(canonical).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "repo";
    const hash = createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 8);
    expect(project.id).toBe(`${slug}-${hash}`);
    const alias = path.join(hubDir, "project-alias");
    fs.symlinkSync(repo, alias, "dir");
    const configPath = path.join(hubDir, "hub.json");
    fs.writeFileSync(configPath, JSON.stringify({
      ...config,
      activeProjectId: "old-remote",
      projects: [
        { ...project, id: "old-remote", nodeId: "old-machine", nodeName: "Old machine" },
        { ...project, id: "missing-remote", root: "/unavailable/remote/repository", nodeId: "old-machine" },
        { ...project, id: "missing-local", root: path.join(hubDir, "missing") },
        { ...project, nodeId: "local", nodeName: "Old local label", pinned: true },
        { ...project, id: "duplicate-alias", root: alias, nodeName: "Stale label" },
      ],
    }));

    const before = fs.readFileSync(configPath);
    expect(readHubConfig()).toMatchObject({ activeProjectId: project.id, projects: [{ ...project, pinned: true }] });
    expect(readHubConfig().projects).toEqual([{ ...project, pinned: true }]);
    expect(fs.readFileSync(configPath)).toEqual(before);
    const registered = registerHubProject(alias, { name: "Renamed local", activate: false });
    expect(registered.project).toMatchObject({ id: project.id, root: canonical, name: "Renamed local", pinned: true });
    expect(registered.config.projects).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8")).projects).toEqual([registered.project]);
    expect(registered.project).not.toHaveProperty("nodeId");
    expect(registered.project).not.toHaveProperty("nodeName");
  });

  test("starts, queries status, and stops background hub daemon cleanly", async () => {
    makeTempHub();
    const repo = makeGitRepo("daemon");
    const port = 24000 + Math.floor(Math.random() * 10000);

    // Even when invoked from a systemd/launchd hosted environment, CLI-spawned daemons must not
    // inherit service-manager markers and misclassify themselves as managedService.
    const savedInvocationId = process.env.INVOCATION_ID;
    const savedXpcServiceName = process.env.XPC_SERVICE_NAME;
    process.env.INVOCATION_ID = "parent-systemd-unit-123";
    process.env.XPC_SERVICE_NAME = "com.example.parent-service";
    let started;
    try {
      started = await startDaemon({ port, registerRoot: repo });
    } finally {
      if (savedInvocationId === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = savedInvocationId;
      if (savedXpcServiceName === undefined) delete process.env.XPC_SERVICE_NAME;
      else process.env.XPC_SERVICE_NAME = savedXpcServiceName;
    }
    expect(started.started).toBe(true);
    expect(started.info.port).toBe(port);
    expect(started.info.managedService).toBeUndefined();

    const status = await getDaemonStatus();
    expect(status.running).toBe(true);
    expect(status.info?.pid).toBe(started.info.pid);
    expect(status.projectsCount).toBe(1);

    const stopped = await stopDaemon();
    expect(stopped.stopped).toBe(true);
    const afterStop = await getDaemonStatus();
    expect(afterStop.running).toBe(false);
  });

  test("stopDaemon refuses to kill managed user services or parent Hub processes", async () => {
    const hubDir = makeTempHub();
    const daemonPath = path.join(hubDir, "daemon.json");

    // 1. Managed systemd/launchd service entry must never be killed via stopDaemon()
    fs.writeFileSync(
      daemonPath,
      JSON.stringify({
        pid: process.pid,
        port: 4318,
        hostname: "0.0.0.0",
        url: "http://0.0.0.0:4318",
        startedAt: Date.now(),
        version: "5.0.0",
        managedService: true,
      }),
    );
    const managedRes = await stopDaemon();
    expect(managedRes).toEqual({ stopped: false, pid: process.pid });
    expect(fs.existsSync(daemonPath)).toBe(true);

    // 2. Ancestor Hub matching WORKBENCH_HUB_PID must also be protected
    const sleepChild = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      process.env.WORKBENCH_HUB_PID = String(sleepChild.pid);
      fs.writeFileSync(
        daemonPath,
        JSON.stringify({
          pid: sleepChild.pid,
          port: 4318,
          hostname: "127.0.0.1",
          url: "http://127.0.0.1:4318",
          startedAt: Date.now(),
          version: "5.0.0",
        }),
      );
      const ancestorRes = await stopDaemon();
      expect(ancestorRes).toEqual({ stopped: false, pid: sleepChild.pid });
      expect(fs.existsSync(daemonPath)).toBe(true);
    } finally {
      delete process.env.WORKBENCH_HUB_PID;
      sleepChild.kill("SIGKILL");
      await sleepChild.exited;
    }
  });

  test("does not expose defaultRoot or user home directory in hub state unless manually added", async () => {
    makeTempHub();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fake-home-"));
    tempDirs.push(fakeHome);
    // Even if HOME happens to contain .git, Hub startup must not auto-register it.
    execFileSync("git", ["init"], { cwd: fakeHome, stdio: "ignore" });
    const origHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      expect(isAutoRegistrableProjectRoot(fakeHome)).toBe(false);
      const server = await startWorkbenchServer({ root: fakeHome, port: 0, writeDiscovery: false, hubMode: true });
      servers.push(server);

      const state1 = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
        hubMode: boolean;
        activeProjectId: string | null;
        projects: Array<{ id: string; root: string }>;
      };
      expect(state1.hubMode).toBe(true);
      expect(state1.activeProjectId).toBeNull();
      expect(state1.projects).toEqual([]);

      const projResp = await fetch(`${server.url}/api/project`);
      expect(projResp.status).toBe(404);

      // Manually adding HOME via API IS allowed and displays it in projects.
      const addResp = await fetch(`${server.url}/api/hub/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: fakeHome }),
      });
      expect(addResp.status).toBe(201);
      const added = (await addResp.json()) as {
        project: { id: string; root: string };
        activeProjectId: string | null;
        projects: Array<{ id: string; root: string }>;
      };
      expect(added.projects.length).toBe(1);
      expect(added.projects[0]?.root).toBe(fs.realpathSync(fakeHome));
      expect(added.activeProjectId).toBe(added.project.id);

      // Removing the last project returns empty projects instead of falling back to defaultRoot.
      const delResp = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(added.project.id)}`, {
        method: "DELETE",
      });
      expect(delResp.status).toBe(200);
      const afterDel = (await delResp.json()) as {
        activeProjectId: string | null;
        projects: Array<{ id: string; root: string }>;
      };
      expect(afterDel.activeProjectId).toBeNull();
      expect(afterDel.projects).toEqual([]);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  });
});

describe("WB-09 harness discovery and stage-based model routing", () => {
  test("discovers harnesses cleanly with graceful fallbacks", async () => {
    const fakeHome = makeTempHub();
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".codex/models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-astra",
            display_name: "GPT-6 Astra",
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
          },
          { slug: "codex-auto-review" },
        ],
      }),
    );
    fs.writeFileSync(path.join(fakeHome, ".codex/config.toml"), 'model = "gpt-6-astra"\n');

    // Create mock ~/.omp/agent/agent.db and models.db for multi-provider OMP discovery
    const ompDir = path.join(fakeHome, ".omp/agent");
    fs.mkdirSync(ompDir, { recursive: true });
    const agentDb = new Database(path.join(ompDir, "agent.db"));
    agentDb.exec("CREATE TABLE auth_credentials (provider TEXT, disabled_cause TEXT)");
    agentDb.exec("INSERT INTO auth_credentials VALUES ('opencode-go', NULL), ('qoder-cn', NULL)");
    agentDb.exec("CREATE TABLE model_usage (model_key TEXT, last_used_at INTEGER)");
    agentDb.exec("INSERT INTO model_usage VALUES ('qoder-cn/DeepSeek-Flash', 100)");
    agentDb.exec("CREATE TABLE model_perf (model_key TEXT, updated_at INTEGER)");
    agentDb.exec("INSERT INTO model_perf VALUES ('openai-codex/gpt-6.1-sol', 200)");
    agentDb.close();

    const modelsDb = new Database(path.join(ompDir, "models.db"));
    modelsDb.exec("CREATE TABLE model_cache (provider_id TEXT, updated_at INTEGER, models TEXT)");
    modelsDb.exec(
      `INSERT INTO model_cache VALUES ('opencode-go:v3', 100, '${JSON.stringify([{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }])}')`,
    );
    modelsDb.close();

    const harnesses = await discoverHarnesses({
      homeDir: fakeHome,
      which: (cmd) => (cmd === "codex" || cmd === "opencode" || cmd === "agy" || cmd === "omp" ? `/usr/bin/${cmd}` : null),
      runCmd: async (cmd) => {
        if (cmd.includes("opencode")) {
          return { code: 0, stdout: "opencode/deepseek-v4.1-flash-free\nopencode/glm-5.3-flash-free\n" };
        }
        if (cmd.includes("agy")) {
          return {
            code: 0,
            stdout: "\r⠋ Fetching available models...\ngemini-4-hydrogen-xhigh         Gemini 4 Hydrogen (XHigh)\ngemini-4-argon-medium           Gemini 4 Argon (Medium)\n",
          };
        }
        return { code: 1, stdout: "" };
      },
    });

    const codex = harnesses.find((h) => h.id === "codex")!;
    const qoder = harnesses.find((h) => h.id === "qodercn")!;
    const oc = harnesses.find((h) => h.id === "opencode")!;
    const agy = harnesses.find((h) => h.id === "agy")!;
    const omp = harnesses.find((h) => h.id === "omp")!;
    expect(codex.installed).toBe(true);
    expect(codex.defaultModel).toBe("gpt-6-astra");
    expect(codex.models[0]?.supportedEfforts).toContain("xhigh");
    expect(qoder.installed).toBe(false);
    expect(qoder.models.some((m) => m.id === "DeepSeek-Flash")).toBe(true);
    expect(oc.models.some((m) => m.id === "opencode/deepseek-v4.1-flash-free")).toBe(true);
    expect(oc.models.some((m) => m.id === "opencode-go/deepseek-v4.1-flash")).toBe(false);
    expect(agy.installed).toBe(true);
    expect(agy.models.some((m) => m.id === "gemini-4-hydrogen-xhigh")).toBe(true);
    expect(omp.installed).toBe(true);
    expect(omp.models.some((m) => m.id === "qoder-cn/DeepSeek-Flash")).toBe(true);
    expect(omp.models.some((m) => m.id === "opencode-go/deepseek-v4.1-flash")).toBe(true);
  });

  test("builds 3-role project routing, applies overrides, and detects rate limits", () => {
    makeTempHub();
    const initial = buildInitialProjectRouting();
    expect(initial.sotaLead.primary.model).toBe("gpt-6.2-astra");
    expect(initial.reviewer.primary.harness).toBe("agy");

    const candidates = resolveRouteCandidates(initial, null, "implement", "standard", {
      harness: "qodercn",
      model: "DeepSeek-V4-Pro",
    });
    expect(candidates[0]).toEqual({ harness: "qodercn", model: "DeepSeek-V4-Pro" });
    expect(detectRateLimitOrQuotaError("HTTP 429 Too Many Requests: quota exceeded", 1)).toBe(true);
    expect(detectRateLimitOrQuotaError("all tests passed", 0)).toBe(false);
  });

  test("accurately classifies model tiers, aggregates AGY effort variants, and dynamically adapts presets", async () => {
    const fakeHome = makeTempHub();
    // 1. Word-boundary tier classification fixes preview/minimax/intelligence misclassifications
    expect(classifyTier("Qwen4-Max-Preview")).toBe("sota");
    expect(classifyTier("Step-5-Preview")).toBe("balanced");
    expect(classifyTier("Kimi-K2.8-Preview")).toBe("balanced");
    expect(classifyTier("codex-auto-review")).toBe("review");
    expect(classifyTier("opencode-go/minimax-m3", { intelligence: 18.9 })).toBe("fast");
    expect(classifyTier("DeepSeek-V4-Pro", { intelligence: 23.1 })).toBe("balanced");
    expect(classifyTier("gpt-6.2-astra")).toBe("sota");

    // 2. AGY variant aggregation + single-variant lock + fixed-policy unsupported effort
    const harnesses = await discoverHarnesses({
      homeDir: fakeHome,
      hubDir: null,
      which: (cmd) => (cmd === "agy" || cmd === "qodercn" || cmd === "codex" ? `/usr/bin/${cmd}` : null),
      runCmd: async (cmd) => {
        if (cmd.includes("agy")) {
          return {
            code: 0,
            stdout: [
              "gemini-4-hydrogen-low           Gemini 4 Hydrogen (Low)",
              "gemini-4-hydrogen-medium        Gemini 4 Hydrogen (Medium)",
              "gemini-4-hydrogen-high          Gemini 4 Hydrogen (High)",
              "gemini-4-hydrogen-xhigh         Gemini 4 Hydrogen (XHigh)",
              "gemini-pro-orchestrator-g1-pro  Orchestrator (Argon)",
              "gpt-oss-120b-medium             GPT-OSS 120B (Medium)",
            ].join("\n"),
          };
        }
        if (cmd.includes("qodercn")) {
          return { code: 0, stdout: "MODEL\nAuto\nFast\nQwen4-Max\n" };
        }
        return { code: 1, stdout: "" };
      },
    });

    const agy = harnesses.find((h) => h.id === "agy")!;
    const hydrogen = agy.models.find((m) => m.id === "gemini-4-hydrogen")!;
    expect(hydrogen).toBeDefined();
    expect(hydrogen.supportedEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(hydrogen.effortVariants).toEqual({
      low: "gemini-4-hydrogen-low",
      medium: "gemini-4-hydrogen-medium",
      high: "gemini-4-hydrogen-high",
      xhigh: "gemini-4-hydrogen-xhigh",
    });

    const orch = agy.models.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")!;
    expect(orch.supportedEfforts).toEqual([]);

    const oss = agy.models.find((m) => m.id === "gpt-oss-120b-medium")!;
    expect(oss.effortLocked).toBe(true);
    expect(oss.supportedEfforts).toEqual(["medium"]);

    const qoder = harnesses.find((h) => h.id === "qodercn")!;
    expect(qoder.models.find((m) => m.id === "Auto")?.supportedEfforts).toEqual([]);

    // 3. Three-state UI capability helper
    expect(getModelEffortCapability(harnesses, "agy", "gemini-4-hydrogen")).toEqual({
      mode: "configurable",
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    });
    expect(getModelEffortCapability(harnesses, "agy", "gemini-4-hydrogen-high")).toEqual({
      mode: "locked",
      efforts: ["high"],
      defaultEffort: "high",
    });
    expect(getModelEffortCapability(harnesses, "agy", "gpt-oss-120b-medium")).toEqual({
      mode: "locked",
      efforts: ["medium"],
      defaultEffort: "medium",
    });
    expect(getModelEffortCapability(harnesses, "agy", "gemini-pro-orchestrator-g1-pro")).toEqual({
      mode: "unsupported",
      efforts: [],
    });
    expect(getModelEffortCapability(harnesses, "qodercn", "Auto")).toEqual({
      mode: "unsupported",
      efforts: [],
    });

    // 4. buildHarnessCommand resolves aggregated AGY family + effort -> real variant ID, and strips invalid efforts
    const agyAggCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "xhigh" },
      { root: "/repo", action: "design", prompt: "design", harnesses },
    );
    expect(agyAggCmd.args).toContain("gemini-4-hydrogen-xhigh");
    expect(agyAggCmd.args).toContain("xhigh");

    const agyOrchCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-pro-orchestrator-g1-pro", reasoningEffort: "high" },
      { root: "/repo", action: "design", prompt: "design", harnesses },
    );
    expect(agyOrchCmd.args).not.toContain("--effort");

    const agyLockedCmd = buildHarnessCommand(
      { harness: "agy", model: "gpt-oss-120b-medium", reasoningEffort: "high" },
      { root: "/repo", action: "design", prompt: "design", harnesses },
    );
    expect(agyLockedCmd.args).toContain("--effort");
    expect(agyLockedCmd.args[agyLockedCmd.args.indexOf("--effort") + 1]).toBe("medium");

    // 5. Dynamic preset adapts when vendor ships newer generation models and remaps retired models
    const upgradedHarnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex CLI",
        subscription: "Plus",
        installed: true,
        executable: "codex",
        models: [
          { id: "gpt-6.1-sol", tier: "sota", source: "detected", isLegacy: true, supportedEfforts: ["low", "medium", "high"] },
          { id: "gpt-7.0-astra", tier: "sota", source: "detected", priority: 1, supportedEfforts: ["low", "medium", "high", "xhigh"] },
        ],
        defaultModel: "gpt-7.0-astra",
        detectedAt: Date.now(),
      },
      agy,
    ];
    const dynamicRouting = buildInitialProjectRouting(upgradedHarnesses);
    expect(dynamicRouting.sotaLead.primary.model).toBe("gpt-7.0-astra");

    const legacyRouting = buildInitialProjectRouting();
    legacyRouting.defaultLead.primary = { harness: "agy", model: "gemini-4-hydrogen-high", reasoningEffort: "high" };
    const normalizedResolved = resolveRouteCandidates(legacyRouting, upgradedHarnesses, "design");
    expect(normalizedResolved[0]).toEqual({ harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" });
  });
});

describe("REQ-013 AGY 启动参数按动作边界构建", () => {
  const agyHarnesses: HarnessInfo[] = [
    {
      id: "agy",
      label: "AGY",
      subscription: "Pro",
      installed: true,
      executable: "agy",
      models: [
        {
          id: "gemini-4-hydrogen",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
          effortVariants: {
            low: "gemini-4-hydrogen-low",
            medium: "gemini-4-hydrogen-medium",
            high: "gemini-4-hydrogen-high",
            xhigh: "gemini-4-hydrogen-xhigh",
          },
        },
        {
          id: "gpt-oss-120b-medium",
          tier: "fast",
          source: "detected",
          supportedEfforts: ["medium"],
          defaultEffort: "medium",
          effortLocked: true,
        },
      ],
      defaultModel: "gemini-4-hydrogen",
      detectedAt: Date.now(),
    },
  ];
  const build = (
    action: AgentAction,
    nativeSessionId: string | undefined = "conv-1",
    allowResumeOnReview = false,
  ) =>
    buildHarnessCommand(
      { harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" },
      { root: "/repo", action, prompt: "PROMPT_MARKER", nativeSessionId, allowResumeOnReview, harnesses: agyHarnesses },
    );

  test("ask 与 review 显式使用计划模式且不自动批准工具", () => {
    for (const action of ["ask", "review"] as AgentAction[]) {
      const built = build(action);
      expect(built.args).toEqual([
        "-p",
        "PROMPT_MARKER",
        "--output-format",
        "stream-json",
        "--mode",
        "plan",
        "--disable-slash-commands",
        "--model",
        "gemini-4-hydrogen-high",
        "--effort",
        "high",
        ...(action === "ask" ? ["--conversation", "conv-1"] : []),
      ]);
      expect(built.args).not.toContain("--dangerously-skip-permissions");
      expect(built.displayCommand).toBe("agy -p --output-format stream-json --mode plan (model=gemini-4-hydrogen-high)");
      expect(built.displayCommand).not.toContain("PROMPT_MARKER");
      expect(built.displayCommand).not.toContain("conv-1");
    }
    const rescueBuilt = build("review", "conv-1", true);
    expect(rescueBuilt.args).toContain("--conversation");
    expect(rescueBuilt.args).toContain("conv-1");
    expect(rescueBuilt.args).toContain("--mode");
    expect(rescueBuilt.args).toContain("plan");
  });

  test("design、implement 与 fix 省略模式参数并保留自动批准工具", () => {
    for (const action of ["design", "implement", "fix"] as AgentAction[]) {
      const built = build(action);
      expect(built.args).toEqual([
        "-p",
        "PROMPT_MARKER",
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--model",
        "gemini-4-hydrogen-high",
        "--effort",
        "high",
        "--conversation",
        "conv-1",
      ]);
      expect(built.args).not.toContain("--mode");
      expect(built.displayCommand).toBe("agy -p --output-format stream-json (model=gemini-4-hydrogen-high)");
      expect(built.displayCommand).not.toContain("PROMPT_MARKER");
      expect(built.displayCommand).not.toContain("conv-1");
    }
  });

  test("锁定强度的模型继续传递解析后的强度，且无会话时不附加会话参数", () => {
    const built = buildHarnessCommand(
      { harness: "agy", model: "gpt-oss-120b-medium", reasoningEffort: "high" },
      { root: "/repo", action: "implement", prompt: "PROMPT_MARKER", harnesses: agyHarnesses, structuredJson: false },
    );
    expect(built.args).toEqual([
      "-p",
      "PROMPT_MARKER",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--model",
      "gpt-oss-120b-medium",
      "--effort",
      "medium",
    ]);
    expect(built.args).not.toContain("--conversation");
  });
});

describe("WB-10 active executor, two-tier handoff, co-design discussions, and cross-review", () => {
  test("executes ask/review/fallback/cancel flows and preserves git ground truth in handoff.md", async () => {
    makeTempHub();
    const repo = makeGitRepo("exec");
    const baseRouting = buildInitialProjectRouting();
    await initProject(repo, {
      name: "ExecRepo",
      privacyMode: "local",
      routing: { ...baseRouting, autoReview: false, autoHeal: false },
    });
    registerHubProject(repo);
    await createRequirement(repo, {
      goal: "Add subtraction helper",
      criteria: [{ id: "AC-1", description: "passes echo check", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", {
      designMarkdown: "# Design\nAdd `sub(a, b)`.",
      actor: "agent",
    });
    await approveDesign(repo, "REQ-001");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });

    // Edit file cleanly so handoff captures dirty state + stale state
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\nexport const sub = (a: number, b: number) => a - b;\n");
    await updateDesign(repo, "REQ-001", { designMarkdown: "# Design v2\nUpdated by human.", actor: "human" });
    await approveDesign(repo, "REQ-001");

    const seenCommands: string[] = [];
    const seenPrompts: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        { id: "codex", label: "Codex", subscription: "Plus", installed: true, executable: "codex", models: [], defaultModel: "gpt-6-astra", detectedAt: Date.now() },
        { id: "qodercn", label: "QoderCN", subscription: "Qoder", installed: true, executable: "qodercn", models: [], defaultModel: "Qwen4-Max", detectedAt: Date.now() },
        { id: "opencode", label: "OpenCode", subscription: "Go", installed: true, executable: "opencode", models: [], defaultModel: "opencode/deepseek-v4.1-flash-free", detectedAt: Date.now() },
      ],
      commandBuilder: (target, ctx) => {
        seenCommands.push(`${target.harness}:${target.model}:${ctx.nativeSessionId ?? "none"}`);
        seenPrompts.push(ctx.prompt);
        if (ctx.action === "ask") {
          return {
            command: "bash",
            args: ["-c", "echo 'session_id: sess-abc123\n使用文件锁可以避免跨进程竞态写入。'"],
            displayCommand: "mock-ask",
          };
        }
        if (ctx.action === "review") {
          return {
            command: "bash",
            args: [
              "-c",
              `cat <<'EOF'\n检查完毕，Diff 清晰安全。\n\`\`\`json\n{"verdict":"pass","summary":"实现与方案一致，逻辑安全"}\n\`\`\`\nEOF`,
            ],
            displayCommand: "mock-review",
          };
        }
        if (target.model === "rate-limit-me") {
          return {
            command: "bash",
            args: ["-c", "echo '429 quota exceeded' >&2; exit 1"],
            displayCommand: "mock-rate-limit",
          };
        }
        if (ctx.action === "fix") {
          return {
            command: "bash",
            args: ["-c", "exec sleep 5"],
            displayCommand: "mock-long-sleep",
          };
        }
        return {
          command: "bash",
          args: ["-c", "echo 'fallback ok'"],
          displayCommand: "mock-ok",
        };
      },
    });

    const events: string[] = [];
    const finishedWaiters = new Map<string, Array<() => void>>();
    executor.subscribe((ev) => {
      events.push(ev.type);
      if (ev.type === "agent.run.finished") {
        const list = finishedWaiters.get(ev.runId) ?? [];
        finishedWaiters.delete(ev.runId);
        for (const fn of list) fn();
      }
    });
    const waitForRunFinished = (runId: string) =>
      new Promise<void>((resolve) => {
        const list = finishedWaiters.get(runId) ?? [];
        list.push(resolve);
        finishedWaiters.set(runId, list);
      });

    // 1. Ask mode: read-only consultation, preserves stage & approval, records answer + nativeSessionId
    const askStart = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "codex",
      model: "gpt-6-astra",
      message: "为什么要用文件锁？",
      anchor: "design.md#架构",
    });
    await waitForRunFinished(askStart.run.id);
    const afterAsk = getRequirement(repo, "REQ-001");
    expect(afterAsk.state.stage).toBe("coding");
    expect(afterAsk.validity.approval.valid).toBe(true);
    expect(afterAsk.state.discussions?.length).toBe(2);
    expect(afterAsk.state.discussions?.[1]?.actor).toBe("agent");
    expect(afterAsk.state.discussions?.[1]?.message).toContain("避免跨进程竞态写入");
    expect(afterAsk.state.agentRuns?.[0]?.nativeSessionId).toBe("sess-abc123");
    expect(events).toContain("agent.run.started");
    expect(events).toContain("agent.run.finished");

    // 2. Same-harness continuation reuses nativeSessionId AND uses compact resume prompt!
    const run2 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: "gpt-6-astra",
    });
    await waitForRunFinished(run2.run.id);
    expect(seenCommands[1]).toBe("codex:gpt-6-astra:sess-abc123");
    expect(seenPrompts[1]).toContain("同会话原生续接");

    // 3. Rate limit detection + fallback retry switches cleanly and injects handoff.md
    const rlRun = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "rate-limit-me",
    });
    await waitForRunFinished(rlRun.run.id);
    const afterRl = getRequirement(repo, "REQ-001");
    const lastRun = afterRl.state.agentRuns?.find((r) => r.id === rlRun.run.id);
    expect(lastRun?.status).toBe("failed");
    expect(lastRun?.rateLimited).toBe(true);
    expect(afterRl.handoffMarkdown).toContain("app.ts");

    const fbRun = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      useFallback: true,
    });
    await waitForRunFinished(fbRun.run.id);
    // Fallback did not pick rate-limit-me and saw cross-harness handoff!
    expect(seenPrompts.slice(-1)[0]).toContain("429 quota exceeded");
    expect(seenPrompts.slice(-1)[0]).toContain("## 失败与运行现场");
    expect(seenPrompts.slice(-1)[0]).toContain("app.ts");

    // 4. Cross-model review records verdict & goes stale on subsequent code edit
    const revRun = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "review",
      harness: "codex",
      model: "codex-auto-review",
    });
    await waitForRunFinished(revRun.run.id);
    const afterReview = getRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await synthesizeHandoffPacket(repo, "REQ-001", { action: "review" })).detail.state.reviewReport?.reviewedCodeSnapshotHash ?? null,
    });
    expect(afterReview.state.reviewReport?.verdict).toBe("pass");
    expect(afterReview.validity.reviewValidity.effectiveState).toBe("current");

    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 3;\n");
    const { detail: staleReviewDetail } = await synthesizeHandoffPacket(repo, "REQ-001", { action: "review" });
    expect(staleReviewDetail.validity.reviewValidity.effectiveState).toBe("stale");

    // 5. Cancel running job kills process group cleanly
    const longRun = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
    });
    const longDone = waitForRunFinished(longRun.run.id);
    await new Promise((r) => setTimeout(r, 80));
    expect(executor.cancelRun(longRun.run.id)).toBe(true);
    await longDone;
    const afterCancel = getRequirement(repo, "REQ-001");
    const cancelledObj = afterCancel.state.agentRuns?.find((r) => r.id === longRun.run.id);
    expect(cancelledObj?.status).toBe("cancelled");
  }, { timeout: 15000 });

  test("builds valid codex/qodercn CLI flags and parses qodercn stream-json cleanly", async () => {
    makeTempHub();
    const repo = makeGitRepo("stream-repo");
    await initProject(repo, { name: "StreamRepo", privacyMode: "local", routing: buildInitialProjectRouting() });
    await createRequirement(repo, {
      goal: "测试模型命令与流式解析",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });

    const codexExec = buildHarnessCommand(
      { harness: "codex", model: "gpt-6-luna", reasoningEffort: "medium" },
      { root: repo, action: "implement", prompt: "do work", harnesses: [] },
    );
    expect(codexExec.args).not.toContain("--full-auto");
    expect(codexExec.args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codexExec.args).toContain("-m");
    expect(codexExec.args).toContain("gpt-6-luna");

    const codexRead = buildHarnessCommand(
      { harness: "codex", model: "codex-auto-review" },
      { root: repo, action: "review", prompt: "review", harnesses: [] },
    );
    expect(codexRead.args).toContain("-s");
    expect(codexRead.args).toContain("read-only");

    const codexResume = buildHarnessCommand(
      { harness: "codex", model: "gpt-6.1-sol", reasoningEffort: "medium" },
      { root: repo, action: "implement", prompt: "continue", nativeSessionId: "sess-codex-1", harnesses: [] },
    );
    expect(codexResume.args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(codexResume.args).toContain("-m");
    expect(codexResume.args).toContain("gpt-6.1-sol");
    expect(codexResume.args).toContain('model_reasoning_effort="medium"');
    expect(codexResume.args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codexResume.args).toContain("sess-codex-1");

    const codexAskResume = buildHarnessCommand(
      { harness: "codex", model: "gpt-6.1-sol", reasoningEffort: "low" },
      { root: repo, action: "ask", prompt: "why?", nativeSessionId: "sess-codex-1", harnesses: [] },
    );
    expect(codexAskResume.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codexAskResume.args).toContain('sandbox_mode="read-only"');

    const qoderCmd = buildHarnessCommand(
      { harness: "qodercn", model: "Qwen3.8-Flash", reasoningEffort: "high" },
      { root: repo, action: "ask", prompt: "explain", harnesses: [] },
    );
    expect(qoderCmd.args).toContain("-o");
    expect(qoderCmd.args).toContain("stream-json");
    expect(qoderCmd.args).toContain("--permission-mode");
    expect(qoderCmd.args).toContain("auto");
    expect(qoderCmd.args).toContain("--reasoning-effort");
    expect(qoderCmd.args).toContain("high");
    expect(qoderCmd.args).toContain("-p");

    const qoderImplResume = buildHarnessCommand(
      { harness: "qodercn", model: "Qwen4-Max" },
      { root: repo, action: "implement", prompt: "go", nativeSessionId: "q-sess-1", harnesses: [] },
    );
    expect(qoderImplResume.args).toContain("--dangerously-skip-permissions");
    expect(qoderImplResume.args).not.toContain("--permission-mode");
    expect(qoderImplResume.args).toContain("-r");
    expect(qoderImplResume.args).toContain("q-sess-1");

    const opencodeCmd = buildHarnessCommand(
      { harness: "opencode", model: "opencode-go/deepseek-v4.1-flash", reasoningEffort: "medium" },
      { root: repo, action: "implement", prompt: "do", harnesses: [] },
    );
    expect(opencodeCmd.args).toContain("--standalone");
    expect(opencodeCmd.args).toContain("--auto");
    expect(opencodeCmd.args).toContain("opencode-go/deepseek-v4.1-flash");

    const agyCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-hydrogen-high", reasoningEffort: "xhigh" },
      { root: repo, action: "review", prompt: "review", harnesses: [] },
    );
    expect(agyCmd.args).toContain("--mode");
    expect(agyCmd.args).toContain("plan");
    expect(agyCmd.args).toContain("--model");
    expect(agyCmd.args).toContain("gemini-4-hydrogen-high");
    expect(agyCmd.args).toContain("--effort");
    expect(agyCmd.args).toContain("xhigh");

    const ompCmd = buildHarnessCommand(
      { harness: "omp", model: "opencode-go/deepseek-v4.1-flash", reasoningEffort: "max" },
      { root: repo, action: "implement", prompt: "do", harnesses: [] },
    );
    expect(ompCmd.args).toContain("--model=opencode-go/deepseek-v4.1-flash");
    expect(ompCmd.args).toContain("--thinking=max");

    const streamChunks: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "qodercn",
          label: "QoderCN",
          subscription: "QoderCN",
          installed: true,
          executable: "qodercn",
          models: [{ id: "Qwen3.8-Flash", tier: "fast", source: "detected" }],
          defaultModel: "Qwen3.8-Flash",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: () => ({
        command: "bash",
        args: [
          "-c",
          `printf '%s\n' 'Model "DeepSeek-Flash" is not available right now; using "auto" instead.'
           printf '%s\n' '{"type":"system","subtype":"init","model":"qfmodel","session_id":"q-sess-999"}'
           printf '%s\n' '{"type":"assistant","session_id":"q-sess-999","message":{"content":[{"type":"thinking","thinking":"Inspecting code"}]}}'
           printf '%s\n' '{"type":"assistant","session_id":"q-sess-999","message":{"content":[{"type":"text","text":"建议使用原子锁避免并发写入。"}]}}'
           printf '%s\n' '{"type":"result","subtype":"success","duration_ms":1200,"result":"建议使用原子锁避免并发写入。","session_id":"q-sess-999"}'`,
        ],
        displayCommand: "qoder-stream-mock",
      }),
    });
    executor.subscribe((ev) => {
      if (ev.type === "agent.run.output" && ev.chunk) streamChunks.push(ev.chunk);
    });

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "qodercn",
      model: "Qwen3.8-Flash",
      message: "为什么要用锁？",
    });
    await new Promise((r) => setTimeout(r, 300));

    const combinedStream = streamChunks.join("");
    expect(combinedStream).toContain("⚡ Qoder 引擎已就绪");
    expect(combinedStream).toContain("💭 Inspecting code");
    expect(combinedStream).not.toContain("not available right now");

    const detail = getRequirement(repo, "REQ-001");
    expect(detail.state.agentRuns?.[0]?.nativeSessionId).toBe("q-sess-999");
    expect(detail.state.discussions?.slice(-1)[0]?.message).toBe("建议使用原子锁避免并发写入。");
  });

  test("passes the Hub process environment, including proxy variables, to agent CLI children", async () => {
    makeTempHub();
    const repo = makeGitRepo("env-repo");
    await initProject(repo, { name: "EnvRepo", privacyMode: "local", routing: buildInitialProjectRouting() });
    await createRequirement(repo, {
      goal: "测试代理环境透传",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    const proxy = "http://127.0.0.1:20890";
    // Bun's process.env does not enumerate keys added at runtime, so replace it as a process
    // startup would. This mirrors a Hub launched by systemd/launchd with proxy variables set.
    const originalEnv = process.env;
    process.env = { ...process.env, HTTPS_PROXY: proxy };
    try {
      const executor = new HubExecutor({
        initialHarnesses: [
          { id: "codex", label: "Codex", subscription: "Plus", installed: true, executable: "codex", models: [], defaultModel: "gpt-6-astra", detectedAt: Date.now() },
        ],
        commandBuilder: () => ({
          command: "bash",
          args: ["-c", 'printf %s "$HTTPS_PROXY"'],
          displayCommand: "proxy-env-echo",
        }),
      });
      let finishRun!: () => void;
      const finished = new Promise<void>((resolve) => { finishRun = resolve; });
      const seenChunks: string[] = [];
      executor.subscribe((ev) => {
        if (ev.type === "agent.run.output") seenChunks.push(ev.chunk ?? "");
        if (ev.type === "agent.run.finished") finishRun();
      });
      const started = await executor.startRun({
        root: repo,
        requirementId: "REQ-001",
        action: "ask",
        harness: "codex",
        model: "gpt-6-astra",
        message: "当前代理是什么？",
      });
      await finished;
      expect(seenChunks.join("")).toBe(proxy);
      expect(executor.getLiveLog(started.run.id)).toContain(proxy);
      expect(getRequirement(repo, "REQ-001").state.discussions?.slice(-1)[0]?.message).toBe(proxy);
    } finally {
      process.env = originalEnv;
    }
  }, { timeout: 15000 });

  test("uses sliding inactivity watchdog and action-tiered ceilings instead of fixed 600s hard timeout", async () => {
    expect(resolveRunTimeouts("ask")).toEqual({ idleTimeoutMs: 5 * 60_000, maxDurationMs: 20 * 60_000 });
    expect(resolveRunTimeouts("design")).toEqual({ idleTimeoutMs: 10 * 60_000, maxDurationMs: 60 * 60_000 });
    expect(resolveRunTimeouts("implement")).toEqual({ idleTimeoutMs: 15 * 60_000, maxDurationMs: 2 * 60 * 60_000 });
    expect(resolveRunTimeouts("implement", { timeoutMs: 120 })).toEqual({ idleTimeoutMs: 120, maxDurationMs: 120 });

    makeTempHub();
    const repo = makeGitRepo("watchdog-repo");
    const baseRouting = buildInitialProjectRouting();
    await initProject(repo, {
      name: "WatchdogRepo",
      privacyMode: "local",
      routing: { ...baseRouting, autoReview: false, autoHeal: false },
    });
    await createRequirement(repo, {
      goal: "Verify sliding inactivity watchdog",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design", actor: "agent" });
    await approveDesign(repo, "REQ-001");

    let mode: "heartbeat" | "stall" | "ceiling" = "heartbeat";
    const executor = new HubExecutor({
      initialHarnesses: [
        { id: "qodercn", label: "QoderCN", subscription: "Qoder", installed: true, executable: "qodercn", models: [], defaultModel: "Qwen4-Max", detectedAt: Date.now() },
      ],
      commandBuilder: () => {
        if (mode === "heartbeat") {
          // Total duration ~350ms (> 180ms idleTimeoutMs), but emits output every 70ms -> must succeed!
          return {
            command: "bash",
            args: ["-c", "for i in 1 2 3 4 5; do echo tick-$i; sleep 0.07; done"],
            displayCommand: "mock-heartbeat",
          };
        }
        if (mode === "stall") {
          return {
            command: "bash",
            args: ["-c", "echo started; sleep 5"],
            displayCommand: "mock-stall",
          };
        }
        return {
          command: "bash",
          args: ["-c", "while true; do echo busy; sleep 0.04; done"],
          displayCommand: "mock-ceiling",
        };
      },
    });

    const waitFinish = (runId: string) =>
      new Promise<void>((resolve) => {
        const unsub = executor.subscribe((ev) => {
          if (ev.type === "agent.run.finished" && ev.runId === runId) {
            unsub();
            resolve();
          }
        });
      });

    // 1. Active output keeps sliding watchdog alive beyond idleTimeoutMs
    mode = "heartbeat";
    const hb = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "Qwen4-Max",
      idleTimeoutMs: 180,
      timeoutMs: 3000,
    });
    await waitFinish(hb.run.id);
    const afterHb = getRequirement(repo, "REQ-001").state.agentRuns?.find((r) => r.id === hb.run.id);
    expect(afterHb?.status).toBe("succeeded");

    // 2. Silent process hits inactivity watchdog
    mode = "stall";
    const st = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "Qwen4-Max",
      idleTimeoutMs: 120,
      timeoutMs: 3000,
    });
    await waitFinish(st.run.id);
    const afterSt = getRequirement(repo, "REQ-001").state.agentRuns?.find((r) => r.id === st.run.id);
    expect(afterSt?.status).toBe("failed");
    expect(afterSt?.errorSummary).toContain("连续");

    // 3. Continuously active process hits maxDurationMs ceiling cleanly
    mode = "ceiling";
    const ce = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "Qwen4-Max",
      idleTimeoutMs: 500,
      timeoutMs: 180,
    });
    await waitFinish(ce.run.id);
    const afterCe = getRequirement(repo, "REQ-001").state.agentRuns?.find((r) => r.id === ce.run.id);
    expect(afterCe?.status).toBe("failed");
    expect(afterCe?.errorSummary).toContain("安全上限");
  }, { timeout: 15000 });
});

describe("REQ-008 selected model continuity at the Codex process boundary", () => {
  const FAKE_SESSION_ID = "01a1e74e-98bb-7503-97dd-e8709f8e5022";
  const CLI_DEFAULT_MODEL = "gpt-6-astra";
  const CLI_DEFAULT_EFFORT = "low";
  const SELECTED_MODEL = "gpt-6.2-astra";
  const OPTION_LIKE_SENTINEL = "--force-not-a-real-flag=req008";
  const PROMPT = [
    "请接力执行工作台需求 REQ-001。",
    `追加指令：${OPTION_LIKE_SENTINEL} 请视为提示词文本，不要当作 CLI 参数。`,
    "第二行提示词内容",
  ].join("\n");

  function fakeCodexHarness(executable: string | null): HarnessInfo {
    return {
      id: "codex",
      label: "Codex CLI",
      subscription: "Plus",
      installed: true,
      executable,
      models: [
        { id: SELECTED_MODEL, tier: "sota", source: "detected", supportedEfforts: ["low", "medium", "high", "xhigh"] },
        { id: CLI_DEFAULT_MODEL, tier: "sota", source: "detected" },
        { id: "gpt-6-luna", tier: "fast", source: "detected" },
        { id: "codex-auto-review", tier: "review", source: "detected" },
      ],
      defaultModel: CLI_DEFAULT_MODEL,
      detectedAt: Date.now(),
    };
  }

  function qoderHarness(): HarnessInfo {
    return {
      id: "qodercn",
      label: "QoderCN",
      subscription: "Qoder",
      installed: true,
      executable: "qodercn",
      models: [{ id: "DeepSeek-V4-Pro", tier: "sota", source: "detected" }],
      defaultModel: "DeepSeek-V4-Pro",
      detectedAt: Date.now(),
    };
  }

  function writeFakeCodexCli(dir: string): string {
    const scriptPath = path.join(dir, "codex-fake");
    const script = `#!/usr/bin/env bash
# Offline Codex CLI stand-in. It performs no provider request: it records the exact argv it
# received and reports the model/effort it resolved locally from that argv, falling back to the
# conflicting built-in defaults below when the caller omitted an override.
set -u
capture_dir="${dir}"
mkdir -p "$capture_dir/argv"
seq=0
if [ -f "$capture_dir/seq" ]; then seq="$(cat "$capture_dir/seq")"; fi
seq=$((seq + 1))
printf '%s' "$seq" > "$capture_dir/seq"
printf '%s\\0' "$@" > "$capture_dir/argv/run-$seq"
config_model="${CLI_DEFAULT_MODEL}"
config_effort="${CLI_DEFAULT_EFFORT}"
model_token=""
effort_token=""
mode="new"
previous=""
for arg in "$@"; do
  case "$previous" in
    -m) model_token="$arg" ;;
  esac
  case "$arg" in
    resume) mode="resume" ;;
    model_reasoning_effort=*) effort_token="$arg" ;;
  esac
  previous="$arg"
done
model="$config_model"
if [ -n "$model_token" ]; then model="$model_token"; fi
effort="$config_effort"
if [ -n "$effort_token" ]; then
  effort="$(printf '%s' "$effort_token" | sed -e 's/^model_reasoning_effort=//' -e 's/"//g')"
fi
printf 'Codex fixture (offline; no provider request performed)\\n'
printf 'mode: exec %s\\n' "$mode"
printf 'model: %s\\n' "$model"
printf 'reasoning effort: %s\\n' "$effort"
printf 'session_id: ${FAKE_SESSION_ID}\\n'
if [ "$model" != "$config_model" ]; then
  printf 'warning: switching away from the recorded model %s\\n' "$config_model"
fi
printf 'done\\n'
`;
    fs.writeFileSync(scriptPath, script, "utf8");
    fs.chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  function readCapturedArgv(dir: string, runIndex: number): string[] {
    const parts = fs.readFileSync(path.join(dir, "argv", `run-${runIndex}`), "utf8").split("\0");
    parts.pop();
    return parts;
  }

  async function createBoundaryRepo(): Promise<string> {
    const repo = makeGitRepo("codex-boundary");
    await initProject(repo, {
      name: "BoundaryRepo",
      privacyMode: "local",
      routing: {
        defaultLead: {
          primary: { harness: "codex", model: CLI_DEFAULT_MODEL },
          fallbacks: [{ harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" }],
        },
        sotaLead: {
          primary: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" },
          fallbacks: [],
        },
        reviewer: {
          primary: { harness: "codex", model: "codex-auto-review" },
          fallbacks: [],
        },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, {
      goal: "在原生续接时保持所选模型与推理强度",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design" });
    await approveDesign(repo, "REQ-001");
    return repo;
  }

  function makeTrackedExecutor(executable: string) {
    const executor = new HubExecutor({ initialHarnesses: [fakeCodexHarness(executable)] });
    const startedEvents: Array<{ runId: string; harness?: string; model?: string }> = [];
    const waiters = new Map<string, Array<() => void>>();
    executor.subscribe((ev) => {
      if (ev.type === "agent.run.started") {
        startedEvents.push({ runId: ev.runId, harness: ev.harness, model: ev.model });
      }
      if (ev.type === "agent.run.finished") {
        const pending = waiters.get(ev.runId) ?? [];
        waiters.delete(ev.runId);
        for (const resolve of pending) resolve();
      }
    });
    const waitFinished = (runId: string) =>
      new Promise<void>((resolve) => {
        waiters.set(runId, [...(waiters.get(runId) ?? []), resolve]);
      });
    return { executor, startedEvents, waitFinished };
  }

  interface BuilderCase {
    name: string;
    target: ModelTarget;
    action: AgentAction;
    sessionId?: string;
    expectedArgs: string[];
    expectedSummary: string;
  }

  const BUILDER_CASES: BuilderCase[] = [
    {
      name: "new-session-with-selection",
      target: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "medium" },
      action: "implement",
      expectedArgs: [
        "exec", "--json", "-C", "/repo", "--skip-git-repo-check", "-m", SELECTED_MODEL,
        "-c", 'model_reasoning_effort="medium"', "--dangerously-bypass-approvals-and-sandbox", PROMPT,
      ],
      expectedSummary: `codex exec --json -C /repo --dangerously-bypass-approvals-and-sandbox (model=${SELECTED_MODEL}, effort=medium)`,
    },
    {
      name: "resume-with-selection",
      target: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "medium" },
      action: "implement",
      sessionId: "sess-codex-1",
      expectedArgs: [
        "exec", "resume", "--json", "--skip-git-repo-check", "-m", SELECTED_MODEL,
        "-c", 'model_reasoning_effort="medium"', "--dangerously-bypass-approvals-and-sandbox", "sess-codex-1", PROMPT,
      ],
      expectedSummary: `codex exec resume --json sess-codex-1 (model=${SELECTED_MODEL}, effort=medium)`,
    },
    {
      name: "resume-read-only-ask",
      target: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" },
      action: "ask",
      sessionId: "sess-codex-1",
      expectedArgs: [
        "exec", "resume", "--json", "--skip-git-repo-check", "-m", SELECTED_MODEL,
        "-c", 'model_reasoning_effort="high"', "-c", 'sandbox_mode="read-only"', "sess-codex-1", PROMPT,
      ],
      expectedSummary: `codex exec resume --json sess-codex-1 (model=${SELECTED_MODEL}, effort=high)`,
    },
    {
      name: "resume-default-model-without-effort",
      target: { harness: "codex", model: "default" },
      action: "implement",
      sessionId: "sess-codex-1",
      expectedArgs: [
        "exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "sess-codex-1", PROMPT,
      ],
      expectedSummary: "codex exec resume --json sess-codex-1 (model=default)",
    },
    {
      name: "review-never-resumes",
      target: { harness: "codex", model: "codex-auto-review" },
      action: "review",
      sessionId: "sess-codex-1",
      expectedArgs: [
        "exec", "--json", "-C", "/repo", "--skip-git-repo-check", "-m", "codex-auto-review", "-s", "read-only", PROMPT,
      ],
      expectedSummary: "codex exec --json -C /repo -s read-only (model=codex-auto-review)",
    },
  ];

  function buildCase(c: BuilderCase) {
    return buildHarnessCommand(c.target, {
      root: "/repo",
      action: c.action,
      prompt: PROMPT,
      ...(c.sessionId ? { nativeSessionId: c.sessionId } : {}),
      harnesses: [],
    });
  }

  test("builds identical model/effort overrides for new sessions and native resume and summarizes them without the prompt", () => {
    makeTempHub();
    const built = BUILDER_CASES.map((c) => buildCase(c));

    expect(built.map((b, i) => [BUILDER_CASES[i]!.name, b.args])).toEqual(
      BUILDER_CASES.map((c) => [c.name, c.expectedArgs]),
    );
    expect(built.map((b, i) => [BUILDER_CASES[i]!.name, b.displayCommand])).toEqual(
      BUILDER_CASES.map((c) => [c.name, c.expectedSummary]),
    );

    expect(BUILDER_CASES.filter((c, i) => built[i]!.args.at(-1) !== PROMPT).map((c) => c.name)).toEqual([]);
    expect(
      BUILDER_CASES.filter((c, i) => built[i]!.args.filter((a) => a.includes(OPTION_LIKE_SENTINEL)).length !== 1).map((c) => c.name),
    ).toEqual([]);
    expect(BUILDER_CASES.filter((c, i) => built[i]!.displayCommand.includes(OPTION_LIKE_SENTINEL)).map((c) => c.name)).toEqual([]);
    expect(BUILDER_CASES.filter((c, i) => built[i]!.args.includes("--full-auto")).map((c) => c.name)).toEqual([]);

    const defaultCase = built[BUILDER_CASES.findIndex((c) => c.name === "resume-default-model-without-effort")]!;
    expect(defaultCase.args).not.toContain("-m");
    expect(defaultCase.args.filter((a) => a.startsWith("model_reasoning_effort="))).toEqual([]);
    expect(defaultCase.displayCommand).not.toContain("effort=");
  });

  test("spawns the production Codex command with the selected model and effort across resume, model change, and review", async () => {
    makeTempHub();
    const repo = await createBoundaryRepo();
    const codeRoot = fs.realpathSync(repo);
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fake-codex-"));
    tempDirs.push(fixtureDir);
    const fake = writeFakeCodexCli(fixtureDir);
    const { executor, startedEvents, waitFinished } = makeTrackedExecutor(fake);

    // 1. Fresh session with the explicit picker selection.
    const run1 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "medium",
      disableRpcStdio: true,
    });
    await waitFinished(run1.run.id);
    const argv1 = readCapturedArgv(fixtureDir, 1);
    expect(argv1.slice(0, -1)).toEqual([
      "exec", "--json", "-C", codeRoot, "--skip-git-repo-check", "-m", SELECTED_MODEL,
      "-c", 'model_reasoning_effort="medium"', "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(argv1).toHaveLength(11);
    expect(argv1.at(-1)).toContain("REQ-001");
    expect(run1.target).toEqual({ harness: "codex", model: SELECTED_MODEL, reasoningEffort: "medium" });
    expect(startedEvents[0]).toEqual({ runId: run1.run.id, harness: "codex", model: SELECTED_MODEL });
    const after1 = getRequirement(repo, "REQ-001");
    expect(after1.state.agentRuns?.[0]).toMatchObject({
      id: run1.run.id,
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "medium",
      status: "succeeded",
      nativeSessionId: FAKE_SESSION_ID,
    });
    const log1 = executor.getLiveLog(run1.run.id) ?? "";
    expect(log1.split("\n")[0]).toBe(`$ ${fake} exec --json -C ${codeRoot} --dangerously-bypass-approvals-and-sandbox (model=${SELECTED_MODEL}, effort=medium)`);
    expect(log1).toContain(`model: ${SELECTED_MODEL}`);
    expect(log1).toContain("reasoning effort: medium");
    expect(log1).toContain(`warning: switching away from the recorded model ${CLI_DEFAULT_MODEL}`);
    expect(log1).not.toContain("请接力执行工作台需求");

    // 2. Eligible native resume keeps the session and still carries both overrides.
    const run2 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "medium",
      message: `请补充注释 ${OPTION_LIKE_SENTINEL}`,
      disableRpcStdio: true,
    });
    await waitFinished(run2.run.id);
    const argv2 = readCapturedArgv(fixtureDir, 2);
    expect(argv2.slice(0, -2)).toEqual([
      "exec", "resume", "--json", "--skip-git-repo-check", "-m", SELECTED_MODEL,
      "-c", 'model_reasoning_effort="medium"', "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(argv2).toHaveLength(11);
    expect(argv2[9]).toBe(FAKE_SESSION_ID);
    const prompt2 = argv2[10]!;
    expect(prompt2).toContain(OPTION_LIKE_SENTINEL);
    expect(argv2.filter((a) => a.includes(OPTION_LIKE_SENTINEL))).toEqual([prompt2]);
    const after2 = getRequirement(repo, "REQ-001");
    expect(after2.state.agentRuns?.[1]).toMatchObject({
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "medium",
      status: "succeeded",
      nativeSessionId: FAKE_SESSION_ID,
    });
    const log2 = executor.getLiveLog(run2.run.id) ?? "";
    expect(log2.split("\n")[0]).toBe(`$ ${fake} exec resume --json ${FAKE_SESSION_ID} (model=${SELECTED_MODEL}, effort=medium)`);
    expect(log2).not.toContain(OPTION_LIKE_SENTINEL);
    expect(log2).toContain("mode: exec resume");
    expect(log2).toContain(`model: ${SELECTED_MODEL}`);

    // 3. Same-harness model change starts a fresh handoff and dispatches the new model.
    const run3 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: "gpt-6-luna",
      disableRpcStdio: true,
    });
    await waitFinished(run3.run.id);
    const argv3 = readCapturedArgv(fixtureDir, 3);
    expect(argv3.slice(0, -1)).toEqual([
      "exec", "--json", "-C", codeRoot, "--skip-git-repo-check", "-m", "gpt-6-luna",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(argv3).not.toContain("resume");
    expect(argv3).not.toContain(FAKE_SESSION_ID);
    expect(argv3).toHaveLength(9);
    expect(argv3.filter((a) => a.startsWith("model_reasoning_effort="))).toEqual([]);
    expect(run3.target).toEqual({ harness: "codex", model: "gpt-6-luna" });
    expect(executor.getLiveLog(run3.run.id)).toContain("model: gpt-6-luna");

    // 4. Review stays a fresh read-only session and never inherits the native session.
    const run4 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "review",
      harness: "codex",
      model: "codex-auto-review",
      disableRpcStdio: true,
    });
    await waitFinished(run4.run.id);
    const argv4 = readCapturedArgv(fixtureDir, 4);
    expect(argv4.slice(0, -1)).toEqual([
      "exec", "--json", "-C", codeRoot, "--skip-git-repo-check", "-m", "codex-auto-review", "-s", "read-only",
    ]);
    expect(argv4).not.toContain(FAKE_SESSION_ID);
    expect(argv4).not.toContain("resume");
    expect(executor.getLiveLog(run4.run.id)?.split("\n")[0]).toBe(
      `$ ${fake} exec --json -C ${codeRoot} -s read-only (model=codex-auto-review)`,
    );
    expect(startedEvents.map((e) => e.model)).toEqual([SELECTED_MODEL, SELECTED_MODEL, "gpt-6-luna", "codex-auto-review"]);
  }, { timeout: 25000 });

  test("dispatches a deliberate fallback target consistently across argv, response, record, and event", async () => {
    makeTempHub();
    const repo = await createBoundaryRepo();
    const codeRoot = fs.realpathSync(repo);
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fake-codex-fallback-"));
    tempDirs.push(fixtureDir);
    const fake = writeFakeCodexCli(fixtureDir);
    const { executor, startedEvents, waitFinished } = makeTrackedExecutor(fake);

    const first = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "design",
      harness: "codex",
      model: CLI_DEFAULT_MODEL,
      disableRpcStdio: true,
    });
    await waitFinished(first.run.id);
    expect(readCapturedArgv(fixtureDir, 1)).toContain(CLI_DEFAULT_MODEL);

    const fallback = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "design",
      harness: "codex",
      model: CLI_DEFAULT_MODEL,
      useFallback: true,
      disableRpcStdio: true,
    });
    await waitFinished(fallback.run.id);
    const argv = readCapturedArgv(fixtureDir, 2);
    expect(fallback.target).toEqual({ harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" });
    expect(argv.slice(0, -1)).toEqual([
      "exec", "--json", "-C", codeRoot, "--skip-git-repo-check", "-m", SELECTED_MODEL,
      "-c", 'model_reasoning_effort="high"', "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(argv).not.toContain("resume");
    expect(argv).not.toContain(FAKE_SESSION_ID);
    expect(startedEvents[1]).toEqual({ runId: fallback.run.id, harness: "codex", model: SELECTED_MODEL });
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.[1]).toMatchObject({
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "high",
    });
  }, { timeout: 25000 });

  test("keeps native session isolation for review, cancelled, rate-limited, cross-harness, and fallback runs", async () => {
    makeTempHub();
    const repo = makeGitRepo("iso");
    await initProject(repo, {
      name: "IsoRepo",
      privacyMode: "local",
      routing: {
        defaultLead: {
          primary: { harness: "codex", model: SELECTED_MODEL },
          fallbacks: [{ harness: "qodercn", model: "DeepSeek-V4-Pro" }],
        },
        sotaLead: {
          primary: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" },
          fallbacks: [{ harness: "qodercn", model: "DeepSeek-V4-Pro" }],
        },
        reviewer: {
          primary: { harness: "codex", model: "codex-auto-review" },
          fallbacks: [],
        },
        autoReview: false,
        autoHeal: false,
      },
    });

    const seen: string[] = [];
    let sessionSeq = 0;
    const executor = new HubExecutor({
      initialHarnesses: [fakeCodexHarness("codex"), qoderHarness()],
      commandBuilder: (target, ctx) => {
        sessionSeq += 1;
        seen.push(`${target.harness}/${target.model}:${ctx.nativeSessionId ?? "none"}`);
        const sessionId = `sess-iso-${sessionSeq}`;
        if (target.model === "rate-limit-me") {
          return {
            command: "bash",
            args: ["-c", `printf 'session_id: ${sessionId}\\n'; echo '429 quota exceeded' >&2; exit 1`],
            displayCommand: "mock-rate-limit",
          };
        }
        if (target.model === "cancel-me") {
          return {
            command: "bash",
            args: ["-c", `printf 'session_id: ${sessionId}\\n'; exec sleep 5`],
            displayCommand: "mock-cancel",
          };
        }
        return { command: "bash", args: ["-c", `printf 'session_id: ${sessionId}\\n'; echo ok`], displayCommand: "mock-ok" };
      },
    });
    const waiters = new Map<string, Array<() => void>>();
    executor.subscribe((ev) => {
      if (ev.type !== "agent.run.finished") return;
      const pending = waiters.get(ev.runId) ?? [];
      waiters.delete(ev.runId);
      for (const resolve of pending) resolve();
    });
    const waitFinished = (runId: string) =>
      new Promise<void>((resolve) => {
        waiters.set(runId, [...(waiters.get(runId) ?? []), resolve]);
      });

    let reqIndex = 0;
    const nextId = () => {
      reqIndex += 1;
      return `REQ-${String(reqIndex).padStart(3, "0")}`;
    };

    const lastDispatch = () => seen[seen.length - 1]!;
    const sessionOf = (requirementId: string, runId: string) =>
      getRequirement(repo, requirementId).state.agentRuns?.find((r) => r.id === runId)?.nativeSessionId ?? null;
    const approveForImplementation = async (requirementId: string) => {
      await propose(repo, requirementId, {
        designMarkdown: "# Design",
        criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
      });
      await approveDesign(repo, requirementId);
    };

    // 1. A resume-eligible continuation reuses the previous native session; a review run never does.
    const eligible = nextId();
    await createRequirement(repo, { goal: "续接资格" });
    await approveForImplementation(eligible);
    const seed = await executor.startRun({
      root: repo,
      requirementId: eligible,
      action: "ask",
      harness: "codex",
      model: SELECTED_MODEL,
      message: "为什么要用文件锁？",
    });
    await waitFinished(seed.run.id);
    expect(lastDispatch()).toBe(`codex/${SELECTED_MODEL}:none`);
    const seedSession = sessionOf(eligible, seed.run.id);
    expect(seedSession).toBeTruthy();

    const continued = await executor.startRun({
      root: repo,
      requirementId: eligible,
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
    });
    await waitFinished(continued.run.id);
    expect(lastDispatch()).toBe(`codex/${SELECTED_MODEL}:${seedSession}`);

    const reviewed = await executor.startRun({
      root: repo,
      requirementId: eligible,
      action: "review",
      harness: "codex",
      model: "codex-auto-review",
    });
    await waitFinished(reviewed.run.id);
    expect(lastDispatch()).toBe("codex/codex-auto-review:none");

    // 2. A cancelled previous run must not hand its session to the next continuation.
    const cancelledReq = nextId();
    await createRequirement(repo, { goal: "取消后隔离" });
    const cancelled = await executor.startRun({
      root: repo,
      requirementId: cancelledReq,
      action: "design",
      harness: "codex",
      model: "cancel-me",
    });
    const cancelledDone = waitFinished(cancelled.run.id);
    const cancelledLogPath = path.join(repo, ".workbench/items", cancelledReq, cancelled.run.logPath);
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(cancelledLogPath) && fs.readFileSync(cancelledLogPath, "utf8").includes("session id:")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(executor.cancelRun(cancelled.run.id)).toBe(true);
    await cancelledDone;
    expect(getRequirement(repo, cancelledReq).state.agentRuns?.[0]).toMatchObject({ status: "cancelled" });
    expect(sessionOf(cancelledReq, cancelled.run.id)).toBeTruthy();
    const afterCancel = await executor.startRun({
      root: repo,
      requirementId: cancelledReq,
      action: "design",
      harness: "codex",
      model: SELECTED_MODEL,
    });
    await waitFinished(afterCancel.run.id);
    expect(lastDispatch()).toBe(`codex/${SELECTED_MODEL}:none`);

    // 3. A rate-limited previous run must not hand its session to the next continuation.
    const rateReq = nextId();
    await createRequirement(repo, { goal: "限流后隔离" });
    const limited = await executor.startRun({
      root: repo,
      requirementId: rateReq,
      action: "design",
      harness: "codex",
      model: "rate-limit-me",
    });
    await waitFinished(limited.run.id);
    expect(getRequirement(repo, rateReq).state.agentRuns?.[0]).toMatchObject({ rateLimited: true });
    expect(sessionOf(rateReq, limited.run.id)).toBeTruthy();
    const afterRate = await executor.startRun({
      root: repo,
      requirementId: rateReq,
      action: "design",
      harness: "codex",
      model: SELECTED_MODEL,
    });
    await waitFinished(afterRate.run.id);
    expect(lastDispatch()).toBe(`codex/${SELECTED_MODEL}:none`);
    clearModelCooldown("codex", "rate-limit-me");

    // 4. Cross-harness continuation and a deliberate fallback request both start a fresh session.
    const crossReq = nextId();
    await createRequirement(repo, { goal: "跨 Harness 隔离" });
    await approveForImplementation(crossReq);
    const crossSeed = await executor.startRun({
      root: repo,
      requirementId: crossReq,
      action: "ask",
      harness: "codex",
      model: SELECTED_MODEL,
      message: "为什么要用文件锁？",
    });
    await waitFinished(crossSeed.run.id);
    expect(lastDispatch()).toBe(`codex/${SELECTED_MODEL}:none`);
    const crossRun = await executor.startRun({
      root: repo,
      requirementId: crossReq,
      action: "implement",
      harness: "qodercn",
      model: "DeepSeek-V4-Pro",
    });
    await waitFinished(crossRun.run.id);
    expect(lastDispatch()).toBe("qodercn/DeepSeek-V4-Pro:none");

    const fbReq = nextId();
    await createRequirement(repo, { goal: "备援后隔离" });
    await approveForImplementation(fbReq);
    const fbSeed = await executor.startRun({
      root: repo,
      requirementId: fbReq,
      action: "ask",
      harness: "codex",
      model: SELECTED_MODEL,
      message: "为什么要用文件锁？",
    });
    await waitFinished(fbSeed.run.id);
    const fbRun = await executor.startRun({
      root: repo,
      requirementId: fbReq,
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
      useFallback: true,
    });
    await waitFinished(fbRun.run.id);
    expect(fbRun.target).toEqual({ harness: "qodercn", model: "DeepSeek-V4-Pro" });
    expect(lastDispatch()).toBe("qodercn/DeepSeek-V4-Pro:none");
  }, { timeout: 25000 });

  test("prioritizes an explicit selection over project routing and cooldown while automatic routing keeps tier semantics", () => {
    makeTempHub();
    const harnesses = [fakeCodexHarness("codex"), qoderHarness()];
    const routing = buildInitialProjectRouting(harnesses);
    routing.defaultLead = {
      primary: { harness: "qodercn", model: "DeepSeek-V4-Pro" },
      fallbacks: [{ harness: "codex", model: SELECTED_MODEL }],
    };
    routing.sotaLead = {
      primary: { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" },
      fallbacks: [{ harness: "qodercn", model: "DeepSeek-V4-Pro", reasoningEffort: "high" }],
    };

    // Automatic mode keeps tier routing semantics: ask and design both map to defaultLead on standard tier.
    const automatic = resolveRouteCandidates(routing, harnesses, "ask", "standard");
    expect(automatic[0]).toEqual({ harness: "qodercn", model: "DeepSeek-V4-Pro" });
    expect(resolveRouteCandidates(routing, harnesses, "design", "standard")[0]).toEqual(automatic[0]);

    const explicit: ModelTarget = { harness: "codex", model: SELECTED_MODEL, reasoningEffort: "medium" };
    expect(resolveRouteCandidates(routing, harnesses, "design", "standard", explicit)[0]).toEqual(explicit);
    expect(resolveRouteCandidates(routing, harnesses, "implement", "sota", explicit)[0]).toEqual(explicit);

    recordModelRunOutcome({
      harness: "codex",
      model: SELECTED_MODEL,
      action: "design",
      status: "failed",
      durationMs: 100,
      rateLimited: true,
    });
    expect(isModelCoolingDown("codex", SELECTED_MODEL)).toBe(true);
    expect(resolveRouteCandidates(routing, harnesses, "design", "standard", explicit)[0]).toEqual(explicit);

    // Automatic routing only demotes the cooling model instead of substituting a selection.
    const cooled = resolveRouteCandidates(routing, harnesses, "design", "sota");
    expect(cooled[0]).toEqual({ harness: "qodercn", model: "DeepSeek-V4-Pro", reasoningEffort: "high" });
    expect(cooled.at(-1)).toEqual({ harness: "codex", model: SELECTED_MODEL, reasoningEffort: "high" });

    clearModelCooldown("codex", SELECTED_MODEL);
    expect(isModelCoolingDown("codex", SELECTED_MODEL)).toBe(false);
    expect(resolveRouteCandidates(routing, harnesses, "design", "sota")[0]).toEqual({
      harness: "codex",
      model: SELECTED_MODEL,
      reasoningEffort: "high",
    });
  });

  test("recovers orphaned running agent runs from dead Hub hosts and preserves live-flushed logs", async () => {
    makeTempHub();
    const repo = makeGitRepo("orphan-recovery");
    await initProject(repo, { routing: buildInitialProjectRouting() });
    await createRequirement(repo, {
      goal: "验证孤儿运行自动回收",
      criteria: [{ id: "AC-1", description: "ok", command: "echo ok", required: true }],
    });
    await authorizeFastTrack(repo, "REQ-001");

    const runId = "RUN-1700000000000-orphan";
    await startAgentRun(repo, "REQ-001", {
      id: runId,
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
      hubPid: 999999999,
      status: "running",
      startedAt: Date.now() - 60_000,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: `runs/run-${runId}.log`,
    });
    const logPath = path.join(repo, ".workbench/items/REQ-001/runs", `run-${runId}.log`);
    fs.writeFileSync(logPath, "$ codex exec ...\npartial output line\n", "utf8");

    const executor = new HubExecutor({ initialHarnesses: [fakeCodexHarness("codex")] });
    const recovered = await executor.recoverOrphanedRuns([repo]);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.runId).toBe(runId);

    const detail = getRequirement(repo, "REQ-001");
    const runRecord = detail.state.agentRuns?.find((r) => r.id === runId);
    expect(runRecord?.status).toBe("failed");
    expect(runRecord?.errorSummary).toContain("孤儿运行");
    const persistedLog = fs.readFileSync(logPath, "utf8");
    expect(persistedLog).toContain("partial output line");
    expect(persistedLog).toContain("孤儿运行已自动回收");
  });

  test("streams live agent output to disk log before run finishes", async () => {
    makeTempHub();
    const repo = makeGitRepo("live-disk-log");
    await initProject(repo, { routing: buildInitialProjectRouting() });
    await createRequirement(repo, {
      goal: "验证运行日志实时落盘",
      criteria: [{ id: "AC-1", description: "ok", command: "echo ok", required: true }],
    });
    await authorizeFastTrack(repo, "REQ-001");

    const markerFile = path.join(repo, ".live-marker");
    const executor = new HubExecutor({
      initialHarnesses: [fakeCodexHarness("codex")],
      commandBuilder: () => ({
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("fs"); console.log("LIVE_CHUNK_ONE"); const deadline = Date.now() + 8000; while (!fs.existsSync(${JSON.stringify(markerFile)}) && Date.now() < deadline) { Bun.sleepSync(25); } console.log("LIVE_CHUNK_TWO");`,
        ],
        displayCommand: "fake-live-agent",
      }),
    });

    const started = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: SELECTED_MODEL,
    });
    const diskLogPath = path.join(repo, ".workbench/items/REQ-001", started.run.logPath);

    let sawLiveChunk = false;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(diskLogPath) && fs.readFileSync(diskLogPath, "utf8").includes("LIVE_CHUNK_ONE")) {
        sawLiveChunk = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    fs.writeFileSync(markerFile, "done", "utf8");
    expect(sawLiveChunk).toBe(true);

    for (let i = 0; i < 60; i++) {
      const rec = getRequirement(repo, "REQ-001").state.agentRuns?.find((r) => r.id === started.run.id);
      if (rec && rec.status !== "running") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.readFileSync(diskLogPath, "utf8")).toContain("LIVE_CHUNK_TWO");
  });

  test("isolates model routing configurations per project across API, state, and executor dispatch", async () => {
    const hubDir = makeTempHub();
    const repoA = makeGitRepo("routing-alpha");
    const repoB = makeGitRepo("routing-beta");
    await initProject(repoA, { name: "Alpha", privacyMode: "local" });
    await initProject(repoB, { name: "Beta", privacyMode: "local" });
    await createRequirement(repoA, { goal: "Alpha routing test" });
    await createRequirement(repoB, { goal: "Beta routing test" });

    const { project: pA } = registerHubProject(repoA);
    const { project: pB } = registerHubProject(repoB);

    const dispatched: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        fakeCodexHarness("codex"),
        qoderHarness(),
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [
            { id: "gemini-4-argon", tier: "sota", source: "detected" },
            { id: "gemini-3.8-flash", tier: "fast", source: "detected" },
          ],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (target, ctx) => {
        dispatched.push(`${path.basename(ctx.root)}:${target.harness}/${target.model}`);
        return {
          command: process.execPath,
          args: ["-e", "console.log('ok')"],
          displayCommand: "mock-routing-check",
        };
      },
    });

    const server = await startWorkbenchServer({
      root: repoA,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    servers.push(server);

    const routingA = buildInitialProjectRouting();
    routingA.defaultLead.primary = { harness: "codex", model: "gpt-6-astra", reasoningEffort: "high" };
    const routingB = buildInitialProjectRouting();
    routingB.defaultLead.primary = { harness: "qodercn", model: "DeepSeek-V4-Pro" };

    const putA = await fetch(`${server.url}/api/project/routing?project=${encodeURIComponent(pA.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(routingA),
    });
    expect(putA.status).toBe(200);

    const patchB = await fetch(`${server.url}/api/project/settings?project=${encodeURIComponent(pB.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ routing: routingB }),
    });
    expect(patchB.status).toBe(200);

    // Project metadata on disk stores independent routing configs
    const projMetaA = JSON.parse(fs.readFileSync(path.join(repoA, ".workbench/project.json"), "utf8")) as {
      routing?: { defaultLead?: { primary?: ModelTarget } };
    };
    const projMetaB = JSON.parse(fs.readFileSync(path.join(repoB, ".workbench/project.json"), "utf8")) as {
      routing?: { defaultLead?: { primary?: ModelTarget } };
    };
    expect(projMetaA.routing?.defaultLead?.primary).toEqual({
      harness: "codex",
      model: "gpt-6-astra",
      reasoningEffort: "high",
    });
    expect(projMetaB.routing?.defaultLead?.primary).toEqual({
      harness: "qodercn",
      model: "DeepSeek-V4-Pro",
    });

    // Activating project A vs B reflects its own routing in /api/project
    await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pA.id)}/activate`, { method: "POST" });
    const stateA = (await (await fetch(`${server.url}/api/project`)).json()) as {
      project: { routing: { defaultLead: { primary: ModelTarget } } };
    };
    expect(stateA.project.routing.defaultLead.primary.model).toBe("gpt-6-astra");

    const activated = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(pB.id)}/activate?summary=0`, { method: "POST" });
    expect(await activated.json()).toEqual({ activeProjectId: pB.id, project: expect.objectContaining({ id: pB.id }) });
    const stateB = (await (await fetch(`${server.url}/api/project`)).json()) as {
      project: { routing: { defaultLead: { primary: ModelTarget } } };
    };
    expect(stateB.project.routing.defaultLead.primary.model).toBe("DeepSeek-V4-Pro");

    // Executor dispatches each project's own routing without cross-project contamination
    const runA = await executor.startRun({ root: repoA, requirementId: "REQ-001", action: "design" });
    const runB = await executor.startRun({ root: repoB, requirementId: "REQ-001", action: "design" });
    expect(runA.target.model).toBe("gpt-6-astra");
    expect(runB.target.model).toBe("DeepSeek-V4-Pro");
    expect(dispatched).toEqual([
      `${path.basename(repoA)}:codex/gpt-6-astra`,
      `${path.basename(repoB)}:qodercn/DeepSeek-V4-Pro`,
    ]);
    expect(fs.existsSync(path.join(hubDir, "hub.json"))).toBe(true);
  });

  test("preserves detected model snapshots across CLI failures, restores across binary path shifts, and skips silent builtin remapping", async () => {
    const hubDir = makeTempHub();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "wb-snap-home-"));
    tempDirs.push(fakeHome);

    // 1. Initial full discovery succeeds and persists detected snapshot
    const first = await discoverHarnesses({
      homeDir: fakeHome,
      hubDir,
      which: (cmd) => (cmd === "agy" ? "/old/bin/agy" : null),
      runCmd: async (cmd) => {
        if (cmd.includes("agy")) {
          return {
            code: 0,
            stdout: "gemini-5-neon-high   Gemini 5 Neon (High)\ngemini-5-neon-low    Gemini 5 Neon (Low)\n",
          };
        }
        return { code: 1, stdout: "" };
      },
    });
    const agyFirst = first.find((h) => h.id === "agy")!;
    expect(agyFirst.models.some((m) => m.id === "gemini-5-neon" && m.source === "detected")).toBe(true);

    // 2. Quick discovery after binary path shift still restores the detected snapshot
    const quickShifted = discoverHarnessesQuick({
      homeDir: fakeHome,
      hubDir,
      which: (cmd) => (cmd === "agy" ? "/new/bin/agy" : null),
    });
    const agyQuick = quickShifted.find((h) => h.id === "agy")!;
    expect(agyQuick.models.some((m) => m.id === "gemini-5-neon" && m.source === "detected")).toBe(true);

    // 3. Subsequent full discovery with transient CLI failure preserves detected snapshot instead of downgrading to builtin
    const afterFailure = await discoverHarnesses({
      homeDir: fakeHome,
      hubDir,
      which: (cmd) => (cmd === "agy" ? "/new/bin/agy" : null),
      runCmd: async () => ({ code: 1, stdout: "" }),
    });
    const agyAfterFail = afterFailure.find((h) => h.id === "agy")!;
    expect(agyAfterFail.models.some((m) => m.id === "gemini-5-neon" && m.source === "detected")).toBe(true);
    expect(agyAfterFail.note).toContain("保留上次探测快照");

    // 4. Builtin-only catalog must not silently remap a user's configured model ID
    const builtinHarnesses: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "Pro",
        installed: true,
        executable: "agy",
        models: [{ id: "gemini-4-argon", tier: "sota", source: "builtin" }],
        defaultModel: "gemini-4-argon",
        detectedAt: Date.now(),
      },
    ];
    const customRouting = buildInitialProjectRouting();
    customRouting.defaultLead.primary = { harness: "agy", model: "gemini-5-neon", reasoningEffort: "high" };
    const candidates = resolveRouteCandidates(customRouting, builtinHarnesses, "design");
    expect(candidates[0]).toEqual({ harness: "agy", model: "gemini-5-neon", reasoningEffort: "high" });
  });

  test("quickOnly discovery does not poison the 30m full refresh TTL and emits hub.updated when source upgrades to detected", async () => {
    makeTempHub();
    let fullCalls = 0;
    const hBuiltin: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "Pro",
        installed: true,
        executable: "/usr/bin/agy",
        models: [{ id: "gemini-4-argon", tier: "sota", source: "builtin" }],
        defaultModel: "gemini-4-argon",
        detectedAt: 1,
      },
    ];
    const hDetected: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "Pro",
        installed: true,
        executable: "/usr/bin/agy",
        models: [{ id: "gemini-4-argon", tier: "sota", source: "detected" }],
        defaultModel: "gemini-4-argon",
        detectedAt: 2,
      },
    ];
    const executor = new HubExecutor({
      discoverQuick: () => hBuiltin,
      discoverFull: async () => {
        fullCalls += 1;
        return hDetected;
      },
    });
    const events: Array<{ type: string; reason?: string }> = [];
    executor.subscribe((ev) => events.push({ type: ev.type, reason: ev.reason }));

    // 1. quickOnly populates initial cache without marking lastFullRefreshAt or running full discovery
    const quick = await executor.getHarnesses(false, true);
    expect(quick[0]?.models[0]?.source).toBe("builtin");
    expect(fullCalls).toBe(0);

    // 2. Subsequent non-quick call triggers background full refresh since lastFullRefreshAt === 0
    await executor.getHarnesses(false, false);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (fullCalls > 0 && events.some((e) => e.type === "hub.updated" && e.reason === "harnesses.refreshed")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fullCalls).toBe(1);
    expect(events.some((e) => e.type === "hub.updated" && e.reason === "harnesses.refreshed")).toBe(true);
    const upgraded = await executor.getHarnesses(false, false);
    expect(upgraded[0]?.models[0]?.source).toBe("detected");
  });

  test("allows concurrent read-only ask alongside active implement run, emits streaming deltas, and supports annotation delete/adopt", async () => {
    makeTempHub();
    const repo = makeGitRepo("dual-track-ask");
    await initProject(repo, { name: "DualTrack", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Verify dual-track ask concurrency and streaming deltas",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan\nDual track.", actor: "agent" });
    await approveDesign(repo, "REQ-001");

    const releaseFile = path.join(repo, ".release-impl");
    const deltas: Array<{ channel?: string; delta?: string }> = [];
    const finishedIds = new Set<string>();

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [{ id: "gemini-4-argon", tier: "sota", source: "detected" }],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (_target, ctx) => {
        if (ctx.action === "implement") {
          return {
            command: process.execPath,
            args: [
              "-e",
              `const fs=require('fs');const p=${JSON.stringify(releaseFile)};const t=setInterval(()=>{if(fs.existsSync(p)){clearInterval(t);console.log('impl done');process.exit(0);}},25);`,
            ],
            displayCommand: "mock-impl-hold",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"conv-ask-1",step_index:1,state:"ACTIVE",step_type:"agent_response",thinking_delta:"先检查代码"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"conv-ask-1",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"第一段回答，"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"conv-ask-1",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"第二段回答。"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"conv-ask-1",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.4}}));`,
            ].join(""),
          ],
          displayCommand: "mock-ask-delta",
        };
      },
    });
    executor.subscribe((ev) => {
      if (ev.type === "agent.run.delta") {
        deltas.push({ channel: ev.channel, delta: ev.delta });
      }
      if (ev.type === "agent.run.finished") {
        finishedIds.add(ev.runId);
      }
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false, executor });
    servers.push(server);

    const implStarted = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "agy",
      model: "gemini-4-argon",
    });

    // Second primary run on same requirement is rejected
    await expect(
      executor.startRun({
        root: repo,
        requirementId: "REQ-001",
        action: "fix",
        harness: "agy",
        model: "gemini-4-argon",
      }),
    ).rejects.toThrow(/正在执行的 Agent 任务/);

    // Concurrent read-only ask succeeds while implement holds write lock!
    const askStarted = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "agy",
      model: "gemini-4-argon",
      message: "为什么采用双轨并发？",
      anchor: "design.md#Plan",
    });

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !finishedIds.has(askStarted.run.id)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(finishedIds.has(askStarted.run.id)).toBe(true);
    expect(finishedIds.has(implStarted.run.id)).toBe(false);

    // Real-time deltas emitted before completion
    expect(deltas).toEqual([
      { channel: "thinking", delta: "先检查代码" },
      { channel: "text", delta: "第一段回答，" },
      { channel: "text", delta: "第二段回答。" },
    ]);

    const afterAsk = getRequirement(repo, "REQ-001");
    const agentReply = (afterAsk.state.discussions ?? []).find(
      (item) => item.actor === "agent" && item.runId === askStarted.run.id,
    );
    expect(agentReply).toBeDefined();
    expect(agentReply?.message).toBe("第一段回答，第二段回答。");
    expect(typeof agentReply?.durationMs).toBe("number");

    // Annotation create -> adopt/resolve -> delete API lifecycle
    const addResp = await fetch(`${server.url}/api/requirements/REQ-001/discussions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "refine", kind: "annotation", anchor: "design.md#Plan", message: "补充边界说明" }),
    });
    expect(addResp.status).toBe(201);
    const added = (await addResp.json()) as { entry: { id: string } };

    const adoptResp = await fetch(`${server.url}/api/requirements/REQ-001/discussions/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [agentReply!.id], adopted: true }),
    });
    expect(adoptResp.status).toBe(200);
    expect(getRequirement(repo, "REQ-001").state.discussions?.find((x) => x.id === agentReply!.id)?.adopted).toBe(true);

    const delResp = await fetch(`${server.url}/api/requirements/REQ-001/discussions/${encodeURIComponent(added.entry.id)}`, {
      method: "DELETE",
    });
    expect(delResp.status).toBe(200);
    expect(getRequirement(repo, "REQ-001").state.discussions?.some((x) => x.id === added.entry.id)).toBe(false);

    fs.writeFileSync(releaseFile, "go", "utf8");
    const implDeadline = Date.now() + 8_000;
    while (Date.now() < implDeadline && !finishedIds.has(implStarted.run.id)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(finishedIds.has(implStarted.run.id)).toBe(true);
  });

  test("marks direct refine instructions resolved, applies adoptDiscussionId only on success, and validates DELETE discussion routes", async () => {
    makeTempHub();
    const repo = makeGitRepo("refine-adopt-validate");
    await initProject(repo, { name: "RefineAdopt", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Verify direct refine resolution and adopt lifecycle",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Plan\nInitial.", actor: "agent" });

    const { addDiscussion } = await import("../../src/core/engine.ts");
    const { entry: agentReply } = await addDiscussion(repo, "REQ-001", {
      actor: "agent",
      mode: "ask",
      kind: "chat",
      message: "建议补充幂等键校验",
    });

    const failFlag = path.join(repo, ".fail-next-run");
    const finished = new Map<string, string>();

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [{ id: "gemini-4-argon", tier: "sota", source: "detected" }],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: () => ({
        command: process.execPath,
        args: [
          "-e",
          `const fs=require('fs');if(fs.existsSync(${JSON.stringify(failFlag)})){console.error('forced failure');process.exit(1);}console.log('ok');`,
        ],
        displayCommand: "mock-design-refine",
      }),
    });
    executor.subscribe((ev) => {
      if (ev.type === "agent.run.finished" && ev.status) {
        finished.set(ev.runId, ev.status);
      }
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false, executor });
    servers.push(server);

    const waitRun = async (runId: string) => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && !finished.has(runId)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return finished.get(runId);
    };

    // 1. Direct refine without anchorIds must be persisted with resolved: true
    const directRefine = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "design",
      mode: "refine",
      harness: "agy",
      model: "gemini-4-argon",
      message: "请补充重试上限说明",
    });
    expect(await waitRun(directRefine.run.id)).toBe("succeeded");
    const afterDirect = getRequirement(repo, "REQ-001");
    const directEntry = (afterDirect.state.discussions ?? []).find(
      (x) => x.actor === "human" && x.message === "请补充重试上限说明",
    );
    expect(directEntry?.mode).toBe("refine");
    expect(directEntry?.kind).toBe("chat");
    expect(directEntry?.resolved).toBe(true);

    // 2. Failed adopt run must NOT mark target reply as adopted
    fs.writeFileSync(failFlag, "1", "utf8");
    const failedAdopt = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "design",
      mode: "refine",
      harness: "agy",
      model: "gemini-4-argon",
      adoptDiscussionId: agentReply.id,
      message: "采纳此结论（失败用例）",
    });
    expect(await waitRun(failedAdopt.run.id)).toBe("failed");
    expect(getRequirement(repo, "REQ-001").state.discussions?.find((x) => x.id === agentReply.id)?.adopted).toBeUndefined();

    // 3. Succeeded adopt run marks target reply as adopted: true
    fs.unlinkSync(failFlag);
    const okAdopt = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "design",
      mode: "refine",
      harness: "agy",
      model: "gemini-4-argon",
      adoptDiscussionId: agentReply.id,
      message: "采纳此结论（成功用例）",
    });
    expect(await waitRun(okAdopt.run.id)).toBe("succeeded");
    expect(getRequirement(repo, "REQ-001").state.discussions?.find((x) => x.id === agentReply.id)?.adopted).toBe(true);

    // 4. DELETE validation: malformed URI -> 400, missing ID -> 404
    const badUriResp = await fetch(`${server.url}/api/requirements/REQ-001/discussions/%E0%A4%A`, {
      method: "DELETE",
    });
    expect(badUriResp.status).toBe(400);

    const missingResp = await fetch(`${server.url}/api/requirements/REQ-001/discussions/D-nonexistent-999`, {
      method: "DELETE",
    });
    expect(missingResp.status).toBe(404);
  });
});

describe("Hub fast state", () => {
  test("returns project identity immediately and refreshes counts in the background", async () => {
    const repo = makeGitRepo("fast-state");
    await initProject(repo, { name: "Fast", privacyMode: "local" });
    await createRequirement(repo, { goal: "fast state task" });
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);

    const events: Array<Record<string, unknown>> = [];
    const uiWs = new WebSocket(`${server.url.replace("http", "ws")}/ws?role=ui`);
    await new Promise<void>((resolve) => {
      uiWs.addEventListener("open", () => resolve());
    });
    uiWs.addEventListener("message", (ev) => {
      events.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    try {
      const fast = (await (await fetch(`${server.url}/api/hub/state?stats=0`)).json()) as {
        projects: Array<{ initialized: boolean; activeCount: number; statsPending?: boolean }>;
      };
      expect(fast.projects).toHaveLength(1);
      expect(fast.projects[0]?.initialized).toBe(true);
      expect(fast.projects[0]?.statsPending).toBe(true);

      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        !events.some((event) => event.type === "hub.updated" && event.reason === "projects.stats")
      ) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 25);
        await promise;
      }
      expect(events.some((event) => event.type === "hub.updated" && event.reason === "projects.stats")).toBe(true);

      const refreshed = (await (await fetch(`${server.url}/api/hub/state?stats=0`)).json()) as {
        projects: Array<{ activeCount: number; statsPending?: boolean }>;
      };
      expect(refreshed.projects[0]?.statsPending).toBeUndefined();
      expect(refreshed.projects[0]?.activeCount).toBe(1);

      // A mutation while the snapshot is fresh must eventually refresh counts
      // without a client request after the TTL expires.
      const changed = Promise.withResolvers<void>();
      const onStats = (ev: MessageEvent) => {
        const event = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (event.type === "hub.updated" && event.reason === "projects.stats") changed.resolve();
      };
      uiWs.addEventListener("message", onStats);
      try {
        await createRequirement(repo, { goal: "created inside the stats TTL" });
        const cached = await (await fetch(`${server.url}/api/hub/state?stats=0`)).json() as {
          projects: Array<{ activeCount: number }>;
        };
        expect(cached.projects[0]?.activeCount).toBe(1);
        await changed.promise;
        const updated = await (await fetch(`${server.url}/api/hub/state?stats=0`)).json() as {
          projects: Array<{ activeCount: number }>;
        };
        expect(updated.projects[0]?.activeCount).toBe(2);
      } finally {
        uiWs.removeEventListener("message", onStats);
      }
    } finally {
      uiWs.close();
    }
  }, 20_000);

  test("rebuilds counts for a fresh-but-outdated snapshot when stats are requested", async () => {
    const repoA = makeGitRepo("stats-a");
    const repoB = makeGitRepo("stats-b");
    await initProject(repoA, { name: "StatsAlpha", privacyMode: "local" });
    await initProject(repoB, { name: "StatsBeta", privacyMode: "local" });
    await createRequirement(repoA, { goal: "alpha task" });
    await createRequirement(repoB, { goal: "beta task" });
    const server = await startWorkbenchServer({ root: repoA, port: 0, writeDiscovery: false, hubMode: true });
    servers.push(server);

    const statsEvents: number[] = [];
    const uiWs = new WebSocket(`${server.url.replace("http", "ws")}/ws?role=ui`);
    await new Promise<void>((resolve) => {
      uiWs.addEventListener("open", () => resolve());
    });
    uiWs.addEventListener("message", (ev) => {
      const event = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (event.type === "hub.updated" && event.reason === "projects.stats") statsEvents.push(Date.now());
    });
    const waitForStats = async (count: number, timeoutMs: number): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (statsEvents.length < count && Date.now() < deadline) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 10);
        await promise;
      }
    };
    const projectsOf = (payload: { projects: Array<{ name: string; activeCount: number }> }, name: string) =>
      payload.projects.find((p) => p.name === name);

    try {
      // 第一轮统计刷新：只有 Alpha 已注册，快照时间戳成为后续“旧缓存”一侧。
      await (await fetch(`${server.url}/api/hub/state?stats=0`)).json();
      await waitForStats(1, 5_000);
      expect(statsEvents.length).toBe(1);

      // 第二轮注册 Beta 并请求统计：Beta 缺少快照会触发重建，Alpha 仍处于缓存期内被保留，
      // 两个项目快照时间戳因此拉开，暴露出“缓存新鲜但内容已过期”的窗口。
      registerHubProject(repoB);
      await (await fetch(`${server.url}/api/hub/state?stats=0`)).json();
      await waitForStats(2, 5_000);
      expect(statsEvents.length).toBe(2);

      // 在 Beta 快照刚生成后直接写盘新增需求：缓存仍新鲜，但计数已经变化。
      await createRequirement(repoB, { goal: "beta task added inside cache ttl" });
      const fastAfterMutation = (await (await fetch(`${server.url}/api/hub/state?stats=0`)).json()) as {
        projects: Array<{ name: string; activeCount: number }>;
      };
      expect(projectsOf(fastAfterMutation, "StatsBeta")?.activeCount).toBe(1);

      // 请求触发的后台刷新必须重建全部项目，而不是以“缓存未过期”为由跳过 Beta；
      // 修复前刷新链在这里终止，侧边栏会长期停留在陈旧的 1。
      await waitForStats(3, 6_000);
      const refreshed = (await (await fetch(`${server.url}/api/hub/state?stats=0`)).json()) as {
        projects: Array<{ name: string; activeCount: number }>;
      };
      expect(projectsOf(refreshed, "StatsBeta")?.activeCount).toBe(2);
      expect(projectsOf(refreshed, "StatsAlpha")?.activeCount).toBe(1);
    } finally {
      uiWs.close();
    }
  }, 20_000);
});
