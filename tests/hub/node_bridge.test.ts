import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ServerWebSocket, Subprocess } from "bun";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cancelRequirement, createRequirement, finishAgentRun, initProject, startAgentRun } from "../../src/core/engine.ts";
import { atomicWriteJson } from "../../src/core/fs.ts";
import { isRecord } from "../../src/core/validate.ts";
import { createNodeServiceManager, defaultNodeIdentity, nodeRuntimePath, readNodeConfig, writeNodeConfig } from "../../src/cli/node_service.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { appendRunLedger, readRunLedger, runLedgerFilePath } from "../../src/hub/ledger.ts";
import { RemoteNodeRegistry, startWorkbenchNodeClient, type NodeClientHandle, type RemoteNodeCallbacks } from "../../src/hub/node_bridge.ts";
import { readHubConfig, registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo, RemoteNodeInfo } from "../../src/hub/types.ts";
import { resetAuthPassword } from "../../src/server/auth.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { createHash, randomUUID } from "node:crypto";
import type { NodeDiagnostics } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const nodeClients: NodeClientHandle[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
const origRsiDepth = process.env.WORKBENCH_RSI_DEPTH;

beforeEach(() => {
  delete process.env.WORKBENCH_RSI_DEPTH;
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeGitRepo(name = "repo"): string {
  const dir = makeTempDir(`wb-${name}-`);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const hello = 'world';\n");
  execFileSync("git", ["add", "index.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function mockHarnesses(): HarnessInfo[] {
  return [
    {
      id: "codex",
      label: "Codex (WSL2)",
      subscription: "Plus",
      installed: true,
      executable: "codex",
      defaultModel: "gpt-6-astra",
      detectedAt: Date.now(),
      models: [{ id: "gpt-6-astra", label: "GPT-6 Astra", tier: "sota", source: "detected" }],
    },
  ];
}

afterEach(() => {
  while (nodeClients.length > 0) nodeClients.pop()!.stop();
  while (servers.length > 0) servers.pop()!.stop();
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  if (origRsiDepth === undefined) delete process.env.WORKBENCH_RSI_DEPTH;
  else process.env.WORKBENCH_RSI_DEPTH = origRsiDepth;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function waitForBridgeState(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for remote ledger state");
}

describe("cross-machine Hub + outbound remote node bridge (wb node)", () => {
  test("acknowledges only persisted ledger receipts on the current socket", async () => {
    const registry = new RemoteNodeRegistry();
    const sent: Array<{ type: string }> = [];
    const socket = {
      send: (text: string) => { sent.push(JSON.parse(text)); },
      close: () => {},
    } as unknown as ServerWebSocket<unknown>;
    const meta = { nodeId: "receipt-node", name: "Receipt", hostname: "test", platform: "linux", outputLanguage: "en" as const };
    const persisted = Promise.withResolvers<void>();
    const logError = spyOn(console, "error").mockImplementation(() => {});
    const callbacks: RemoteNodeCallbacks = {
      onLedgerEntry: () => persisted.promise,
      onTelemetry: () => {}, onEvent: () => {}, onStatusChanged: () => {},
    };
    try {
      registry.registerSocket(socket, meta);
      sent.length = 0;
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.run_ledger", entry: { runId: "run-1" } }), callbacks);
      expect(sent).toEqual([]);
      persisted.resolve();
      await Promise.resolve();
      expect(sent).toEqual([expect.objectContaining({
        type: "node.run_ledger.ack", runId: "run-1", payloadDigest: expect.any(String),
      })]);

      const delayed = Promise.withResolvers<void>();
      sent.length = 0;
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.run_ledger", entry: { runId: "run-2" } }),
        { ...callbacks, onLedgerEntry: () => delayed.promise });
      const replacement = { send: () => {}, close: () => {} } as unknown as ServerWebSocket<unknown>;
      registry.registerSocket(replacement, meta);
      delayed.resolve();
      await Promise.resolve();
      expect(sent).toEqual([]);

      registry.registerSocket(socket, meta);
      sent.length = 0;
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.run_ledger", entry: { runId: "run-3" } }),
        { ...callbacks, onLedgerEntry: () => { throw new Error("disk unavailable"); } });
      await Promise.resolve();
      expect(sent).toEqual([]);
      expect(logError).toHaveBeenCalledTimes(1);
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.run_ledger", entry: { runId: "run-3" } }),
        { ...callbacks, onLedgerEntry: () => {} });
      await Promise.resolve();
      expect(sent).toEqual([expect.objectContaining({
        type: "node.run_ledger.ack", runId: "run-3", payloadDigest: expect.any(String),
      })]);
    } finally {
      registry.stopAll();
      logError.mockRestore();
    }
  });

  for (const restartProcess of [false, true]) {
    test(`replays offline completion and lost receipts without duplicates after ${restartProcess ? "node process restart" : "reconnect"}`, async () => {
      const hubDir = makeTempDir("wb-node-ledger-replay-");
      process.env.WORKBENCH_HUB_DIR = hubDir;
      const repo = makeGitRepo("node-ledger-replay");
      await initProject(repo, { name: "Replay", privacyMode: "local" });
      await createRequirement(repo, { goal: "Persist remote completion while disconnected" });
      const releasePath = path.join(hubDir, "release-agent");
      const startedPath = path.join(hubDir, "agent-started");
      const registry = new RemoteNodeRegistry();
      let accepting = true;
      let dropReceipt = false;
      let connections = 0;
      let legacyRoot: string | undefined;
      let revisionPendingPath = "";
      let reviseDuringAck = false;
      let activeSocket: ServerWebSocket<{ nodeId: string }> | undefined;
      const delivered: string[] = [];
      const callbacks: RemoteNodeCallbacks = {
        onTelemetry: () => {}, onEvent: () => {}, onStatusChanged: () => {},
        onLedgerEntry: (nodeId, _name, entry) => {
          appendRunLedger({ ...entry, nodeId });
          delivered.push(entry.runId);
          if (reviseDuringAck) {
            reviseDuringAck = false;
            // Model a newer completion revision durably replacing the currently in-flight payload.
            atomicWriteJson(revisionPendingPath, { ...entry, toolCallsCount: 9 }, 0o600);
          }
          if (dropReceipt) {
            dropReceipt = false;
            accepting = false;
            registry.handleClose(activeSocket!, nodeId, callbacks);
            activeSocket!.close(1000, "receipt_lost");
          }
        },
      };
      const hub = Bun.serve<{ nodeId: string }>({
        hostname: "127.0.0.1", port: 0,
        fetch(req, server) {
          if (!accepting) return new Response(null, { status: 503 });
          const nodeId = new URL(req.url).searchParams.get("nodeId")!;
          return server.upgrade(req, { data: { nodeId } }) ? undefined : new Response(null, { status: 400 });
        },
        websocket: {
          open(socket) {
            activeSocket = socket;
            connections++;
            registry.registerSocket(socket, { nodeId: socket.data.nodeId, name: "Replay", hostname: "test", platform: "linux", outputLanguage: "en",
              projectRoots: legacyRoot ? [repo, legacyRoot] : [repo] });
          },
          message(socket, message) { registry.handleMessage(socket, socket.data.nodeId, message, callbacks); },
          close(socket) { registry.handleClose(socket, socket.data.nodeId, callbacks); },
        },
      });
      const hubUrl = `http://127.0.0.1:${hub.port}`;
      const options = { hubUrl, nodeId: "replay-node", nodeName: "Replay", initialHarnesses: mockHarnesses(), reconnectBaseMs: 10 };
      const bridgeUrl = new URL("../../src/hub/node_bridge.ts", import.meta.url).href;
      const replayScript = `import { startWorkbenchNodeClient } from ${JSON.stringify(bridgeUrl)}; startWorkbenchNodeClient(${JSON.stringify(options)});`;
      const client = startWorkbenchNodeClient({
        ...options,
        commandBuilder: () => ({
          command: "bash",
          args: ["-c", 'touch "$1"; while [ ! -f "$2" ]; do sleep 0.01; done; echo OFFLINE_COMPLETE', "agent", startedPath, releasePath],
          displayCommand: "offline-completion-gate",
        }),
      });
      nodeClients.push(client);
      let child: Subprocess | undefined;
      const pendingFiles = () => {
        const base = path.join(hubDir, "telemetry", "node-pending");
        return fs.readdirSync(base).flatMap((scope) => fs.readdirSync(path.join(base, scope))
          .filter((file) => file.endsWith(".json")).map((file) => path.join(base, scope, file)));
      };
      try {
        await client.waitUntilConnected(5_000);
        const response = await registry.rpc(options.nodeId, {
          kind: "project_http", projectRoot: repo, method: "POST",
          pathname: "/api/requirements/REQ-001/run",
          bodyText: JSON.stringify({ action: "design", harness: "codex", model: "gpt-6-astra" }),
        });
        expect(response.status).toBe(202);
        const body = response.bodyJson;
        if (!isRecord(body) || !isRecord(body.run) || typeof body.run.id !== "string") {
          throw new Error("Run RPC did not return a run ID");
        }
        const runId = body.run.id;
        await waitForBridgeState(() => fs.existsSync(startedPath));
        accepting = false;
        activeSocket!.close(1000, "network_down");
        await waitForBridgeState(() => !client.isConnected());
        fs.writeFileSync(releasePath, "finish");
        await waitForBridgeState(() => pendingFiles().length === 1);
        expect(readRunLedger()).toEqual([]);
        expect(JSON.parse(fs.readFileSync(pendingFiles()[0]!, "utf8")).runId).toBe(runId);
        revisionPendingPath = pendingFiles()[0]!;

        // Persist at the Hub but lose the ack: the pending entry must survive.
        dropReceipt = true;
        accepting = true;
        await waitForBridgeState(() => delivered.length === 1 && !client.isConnected());
        expect(pendingFiles()).toHaveLength(1);
        expect(readRunLedger().map((entry) => entry.runId)).toEqual([runId]);
        accepting = true;
        if (restartProcess) {
          client.stop();
          // This old authoritative completion has never had a pending file or local ledger entry.
          legacyRoot = makeGitRepo("legacy-remote-state");
          await initProject(legacyRoot, { name: "Legacy remote", privacyMode: "local" });
          await createRequirement(legacyRoot, { goal: "Recover a pre-migration remote run without telemetry" });
          const now = Date.now();
          await startAgentRun(legacyRoot, "REQ-001", {
            id: "legacy-remote-run", action: "design", harness: "codex", model: "gpt-6-astra",
            status: "running", startedAt: now - 100, endedAt: null, exitCode: null, durationMs: 0,
            logPath: "runs/run-legacy-remote-run.log",
          });
          await finishAgentRun(legacyRoot, "REQ-001", "legacy-remote-run",
            { status: "succeeded", endedAt: now, exitCode: 0, durationMs: 100 }, "");
          expect(pendingFiles()).toHaveLength(1);
          child = Bun.spawn([process.execPath, "--eval", replayScript],
            { env: { ...process.env }, stdout: "ignore", stderr: "inherit" });
        }
        const expectedRuns = restartProcess ? [runId, "legacy-remote-run"] : [runId];
        const expectedDeliveries = restartProcess ? [runId, runId, "legacy-remote-run"] : [runId, runId];
        await waitForBridgeState(() => pendingFiles().length === 0 && delivered.length === expectedDeliveries.length);
        expect([...delivered].sort()).toEqual([...expectedDeliveries].sort());
        const persistedLines = fs.readFileSync(runLedgerFilePath(), "utf8").trim().split("\n");
        expect(persistedLines).toHaveLength(expectedRuns.length);
        expect(readRunLedger().map((entry) => entry.runId).sort()).toEqual([...expectedRuns].sort());
        if (restartProcess) {
          const recovered = readRunLedger().find((entry) => entry.runId === "legacy-remote-run");
          expect(recovered?.nodeId).toBe(options.nodeId);
          expect(recovered?.projectRoot).toBe(legacyRoot);
          expect(recovered?.usage).toBeUndefined();
          expect(recovered?.toolCallsCount).toBeUndefined();
        }

        // An acknowledged history is not resent on each subsequent connection.
        const previousConnections = connections;
        if (child) {
          child.kill();
          await child.exited;
          child = Bun.spawn([process.execPath, "--eval", replayScript],
            { env: { ...process.env }, stdout: "ignore", stderr: "inherit" });
        } else {
          activeSocket!.close(1000, "reconnect_after_ack");
        }
        await waitForBridgeState(() => connections > previousConnections);
        await registry.rpc(options.nodeId, { kind: "projects_snapshot", roots: [] });
        expect([...delivered].sort()).toEqual([...expectedDeliveries].sort());

        if (!restartProcess) {
          // A different payload for an acknowledged run is a legitimate correction, not a duplicate.
          const previous = readRunLedger().find((entry) => entry.runId === runId);
          if (!previous) throw new Error("Missing original remote ledger record");
          atomicWriteJson(revisionPendingPath, { ...previous, toolCallsCount: 7 }, 0o600);
          reviseDuringAck = true;
          activeSocket!.close(1000, "deliver_corrected_payload");
          await waitForBridgeState(() => delivered.length === 4 && pendingFiles().length === 0);
          expect(readRunLedger().find((entry) => entry.runId === runId)?.toolCallsCount).toBe(9);
          expect(fs.readFileSync(runLedgerFilePath(), "utf8").trim().split("\n")).toHaveLength(3);
        }
      } finally {
        client.stop();
        if (child) {
          child.kill();
          await child.exited;
        }
        registry.stopAll();
        await hub.stop(true);
      }
    }, { timeout: 20_000 });
  }

  test("reports startup revisions and rejects unsafe browser update requests", async () => {
    const hubDir = makeTempDir("wb-revisions-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    const server = await startWorkbenchServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      isRevisionPublished: () => true,
    });
    servers.push(server);
    const client = startWorkbenchNodeClient({
      hubUrl: server.url, token: resetAuthPassword(hubDir).password,
      nodeId: "current", nodeName: "Current", initialHarnesses: mockHarnesses(),
    });
    nodeClients.push(client);
    await client.waitUntilConnected(5_000);
    const readNodes = async () => (await (await fetch(`${server.url}/api/hub/state`)).json() as { nodes: RemoteNodeInfo[] }).nodes;
    const expected = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: path.resolve(import.meta.dir, "../.."), encoding: "utf8" }).trim();
    const local = (await readNodes()).find((node) => node.isLocal)!;
    expect(local.revision).toBe(expected);
    let current: RemoteNodeInfo | undefined;
    for (let i = 0; i < 100; i++) {
      current = (await readNodes()).find((node) => node.nodeId === "current");
      if (current?.revision !== undefined) break;
      await delay(10);
    }
    expect(current?.revision).toBe(expected);

    const password = resetAuthPassword(hubDir).password;
    const url = new URL("/ws?role=node&nodeId=other", server.url.replace("http", "ws"));
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${password}` } } as unknown as string[]);
    try {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("node WebSocket rejected")), { once: true });
      await promise;
      const different = (expected === "a".repeat(40) ? "b" : "a").repeat(40);
      for (const [name, revision, reported] of [
        ["different", different, different], ["invalid", "1234", undefined], ["legacy", undefined, undefined],
      ]) {
        socket.send(JSON.stringify({ type: "node.hello", name, workbenchVersion: local.workbenchVersion, revision,
          updateEnabled: name === "different", activeRuns: name === "different" ? [{ id: "active-run" }] : [] }));
        let node: RemoteNodeInfo | undefined;
        for (let i = 0; i < 100; i++) {
          node = (await readNodes()).find((entry) => entry.nodeId === "other" && entry.name === name);
          if (node) break;
          await delay(10);
        }
        expect(node?.connected).toBe(true);
        expect(node?.workbenchVersion).toBe(local.workbenchVersion);
        expect(node?.revision).toBe(reported);
        if (name === "different") {
          const start = (origin: string, target: string) => fetch(`${server.url}/api/hub/nodes/other/update`, {
            method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ revision: target }),
          });
          expect((await start("http://foreign.invalid", expected)).status).toBe(403);
          const stale = await start(server.url, different);
          expect(stale.status).toBe(409);
          expect(await stale.text()).toContain("Hub revision changed");
          const busy = await start(server.url, expected);
          expect(busy.status).toBe(409);
          expect(await busy.text()).toContain("active task");
        }
      }
    } finally {
      socket.close();
    }

    const unpublishedServer = await startWorkbenchServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      isRevisionPublished: () => false,
    });
    servers.push(unpublishedServer);
    const unpubRes = await fetch(`${unpublishedServer.url}/api/hub/nodes/other/update`, {
      method: "POST",
      headers: { Origin: unpublishedServer.url, "Content-Type": "application/json" },
      body: JSON.stringify({ revision: expected }),
    });
    expect(unpubRes.status).toBe(409);
    expect(await unpubRes.text()).toContain("has not been pushed to origin yet");
  });

  test("manages remote project lifecycle, fs browse, attachments, streaming execution, and offline degradation", async () => {
    const hubDir = makeTempDir("wb-hub-node-");
    process.env.WORKBENCH_HUB_DIR = hubDir;

    const localWbRepo = makeGitRepo("wb-main");
    fs.writeFileSync(
      path.join(localWbRepo, "package.json"),
      JSON.stringify({ name: "workbench", version: "5.0.0" }),
    );
    execFileSync("git", ["add", "package.json"], { cwd: localWbRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add pkg"], { cwd: localWbRepo, stdio: "ignore" });

    const remoteRootParent = makeTempDir("wb-wsl-home-");
    const remoteRepo = path.join(remoteRootParent, "work-service");
    fs.mkdirSync(remoteRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: remoteRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: remoteRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: remoteRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(remoteRepo, "app.ts"), "export const ok = true;\n");
    execFileSync("git", ["add", "app.ts"], { cwd: remoteRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: remoteRepo, stdio: "ignore" });

    const server = await startWorkbenchServer({
      root: localWbRepo,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
    });
    servers.push(server);

    // Connect UI WebSocket to observe streamed events from the remote node.
    const uiEvents: Array<Record<string, unknown>> = [];
    const uiWs = new WebSocket(`${server.url.replace("http", "ws")}/ws?role=ui`);
    await new Promise<void>((resolve) => uiWs.addEventListener("open", () => resolve()));
    uiWs.addEventListener("message", (ev) => {
      uiEvents.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    try {
      const { password } = resetAuthPassword(hubDir);

      let syncedLang = "zh-CN";
      const remoteExecutor = new HubExecutor({
        nodeId: "wsl-work",
        initialHarnesses: mockHarnesses(),
        getHubPreferences: () => ({ outputLanguage: syncedLang as "zh-CN" | "en" | "auto" }),
        commandBuilder: (_target, ctx) => {
          const isCrashCase = ctx.prompt.includes("TRIGGER_CRASH");
          const script = isCrashCase
            ? "echo 'fatal error'; exit 139"
            : "echo 'REMOTE_NODE_EXEC_OK'; echo \"LANG=$WORKBENCH_OUTPUT_LANGUAGE\"";
          return {
            command: "bash",
            args: ["-c", script],
            displayCommand: "bash -c mock-remote-agent",
          };
        },
        onTelemetryOutcome: () => {
          // Forwarded by node_bridge test harness below? No — when executor is injected, test explicit client or hook:
        },
      });

      const nodeClient = startWorkbenchNodeClient({
        hubUrl: server.url,
        token: password,
        nodeId: "wsl-work",
        nodeName: "Windows WSL2",
        executor: remoteExecutor,
      });
      nodeClients.push(nodeClient);
      await nodeClient.waitUntilConnected(5_000);

      // 1. Hub state immediately exposes both local and wsl-work nodes + metadata from WS upgrade
      const state1 = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
        nodes: Array<{ nodeId: string; name: string; connected: boolean; isLocal: boolean; harnesses: HarnessInfo[] }>;
      };
      expect(state1.nodes.some((n) => n.nodeId === "local" && n.isLocal && n.connected)).toBe(true);
      let wslNode = state1.nodes.find((n) => n.nodeId === "wsl-work");
      expect(wslNode?.connected).toBe(true);
      expect(wslNode?.name).toBe("WSL");
      const helloDeadline = Date.now() + 2_000;
      while ((wslNode?.harnesses.length ?? 0) === 0 && Date.now() < helloDeadline) {
        await delay(20);
        const s = (await (await fetch(`${server.url}/api/hub/state`)).json()) as typeof state1;
        wslNode = s.nodes.find((n) => n.nodeId === "wsl-work");
      }
      expect(wslNode?.harnesses.length).toBeGreaterThan(0);

      // 2. Remote directory browse returns entries from WSL2 directory
      const browseRes = (await (
        await fetch(`${server.url}/api/fs/browse?node=wsl-work&path=${encodeURIComponent(remoteRootParent)}`)
      ).json()) as { currentPath: string; entries: Array<{ name: string; isGitRepo: boolean }> };
      expect(browseRes.currentPath).toBe(remoteRootParent);
      expect(browseRes.entries.some((e) => e.name === "work-service" && e.isGitRepo)).toBe(true);

      // 3. Add remote project with automatic local initialization
      const addRes = await fetch(`${server.url}/api/hub/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          root: remoteRepo,
          name: "work-service",
          nodeId: "wsl-work",
          initPrivacy: "local",
        }),
      });
      expect(addRes.status).toBe(201);
      const added = (await addRes.json()) as {
        project: { id: string; nodeId?: string; nodeName?: string; root: string };
      };
      expect(added.project.nodeId).toBe("wsl-work");
      expect(added.project.nodeName).toBe("WSL");
      expect(fs.existsSync(path.join(remoteRepo, ".workbench", "project.json"))).toBe(true);

      // Verify remote entry persists in hub.json even across readHubConfig() (never pruned by local fs.existsSync)
      const persistedCfg = readHubConfig();
      const persistedRemote = persistedCfg.projects.find((p) => p.id === added.project.id);
      expect(persistedRemote?.nodeId).toBe("wsl-work");

      // Verify same-path basename on local vs remote does not collide in ID
      const localSameDir = makeTempDir("wb-local-dup-");
      const localDup = path.join(localSameDir, "work-service");
      fs.mkdirSync(localDup);
      const { project: localDupProj } = registerHubProject(localDup, { activate: false });
      expect(localDupProj.id).not.toBe(added.project.id);

      // 4. Upload attachment scoped to remote project, create requirement, and download attachment bytes via proxy
      const form = new FormData();
      form.append("files", new Blob(["remote-attachment-bytes"], { type: "text/plain" }), "notes.txt");
      const upResp = await fetch(`${server.url}/api/uploads?project=${encodeURIComponent(added.project.id)}`, {
        method: "POST",
        body: form,
      });
      expect(upResp.status).toBe(201);
      const upBody = (await upResp.json()) as { attachments: Array<{ id: string }> };
      expect(upBody.attachments).toHaveLength(1);

      const reqCreateResp = await fetch(
        `${server.url}/api/requirements?project=${encodeURIComponent(added.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            goal: "在 WSL2 远程项目中完成验证",
            attachmentIds: [upBody.attachments[0]!.id],
          }),
        },
      );
      expect(reqCreateResp.status).toBe(201);
      const reqCreated = (await reqCreateResp.json()) as { detail: { state: { id: string } } };
      expect(reqCreated.detail.state.id).toBe("REQ-001");

      // Binary download of attachment over WS RPC proxy
      const attDownload = await fetch(
        `${server.url}/api/requirements/REQ-001/attachments/${encodeURIComponent(upBody.attachments[0]!.id)}?project=${encodeURIComponent(added.project.id)}`,
      );
      expect(attDownload.status).toBe(200);
      expect(await attDownload.text()).toBe("remote-attachment-bytes");

      // 5. Run agent on remote project and verify real-time WS streamed output reaches UI
      const runResp = await fetch(
        `${server.url}/api/requirements/REQ-001/run?project=${encodeURIComponent(added.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "design", harness: "codex", model: "gpt-6-astra" }),
        },
      );
      expect(runResp.status).toBe(202);
      const runStarted = (await runResp.json()) as { run: { id: string } };

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (uiEvents.some((e) => e.type === "agent.run.finished" && e.runId === runStarted.run.id)) break;
        await delay(40);
      }
      const chunks = uiEvents
        .filter((e) => e.type === "agent.run.output" && e.runId === runStarted.run.id)
        .map((e) => String(e.chunk ?? ""))
        .join("");
      expect(chunks).toContain("REMOTE_NODE_EXEC_OK");
      expect(chunks).toContain("LANG=zh-CN");

      // 6. Fast-track REQ-001 past design gate, then run verification on remote project
      const fastTrackResp = await fetch(
        `${server.url}/api/requirements/REQ-001/fast-track?project=${encodeURIComponent(added.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      expect(fastTrackResp.status).toBe(200);

      const verifyResp = await fetch(
        `${server.url}/api/requirements/REQ-001/verify?project=${encodeURIComponent(added.project.id)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ command: "echo verify-wsl2-ok", criterionIds: [] }),
        },
      );
      expect(verifyResp.status).toBe(200);
      const verified = (await verifyResp.json()) as { runs: Array<{ passed: boolean; outputPreview: string }> };
      expect(verified.runs[0]?.passed).toBe(true);
      expect(verified.runs[0]?.outputPreview).toContain("verify-wsl2-ok");

      // 7. Disconnecting node surfaces clean offline status without dropping hub.json project
      nodeClient.stop();
      await delay(60);

      const offlineState = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
        projects: Array<{ id: string; nodeOnline?: boolean }>;
      };
      const projAfter = offlineState.projects.find((p) => p.id === added.project.id);
      expect(projAfter?.nodeOnline).toBe(false);

      const offlineProjResp = await fetch(
        `${server.url}/api/project?project=${encodeURIComponent(added.project.id)}`,
      );
      expect(offlineProjResp.status).toBe(500);
      const offlineErr = (await offlineProjResp.json()) as { error: { message: string } };
      expect(offlineErr.error.message).toContain("不在线");
    } finally {
      uiWs.close();
    }
  });

  test("LAN authentication protects non-loopback hosts while keeping Bearer token access for wb node", async () => {
    const hubDir = makeTempDir("wb-hub-auth-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo("auth-repo");

    const server = await startWorkbenchServer({
      root: repo,
      port: 0,
      hostname: "0.0.0.0",
      writeDiscovery: false,
      hubMode: true,
    });
    servers.push(server);

    const { password } = resetAuthPassword(hubDir);
    const localBase = `http://127.0.0.1:${server.port}`;

    // Local Host header passes automatically
    const localAuth = (await (await fetch(`${localBase}/api/auth/status`)).json()) as {
      required: boolean;
      authenticated: boolean;
    };
    expect(localAuth.required).toBe(false);
    expect(localAuth.authenticated).toBe(true);

    // Non-loopback Host header (e.g. LAN / DNS rebinding) requires authentication
    const lanUnauthed = await fetch(`${localBase}/api/hub/state`, {
      headers: { Host: "192.168.1.10:4318" },
    });
    expect(lanUnauthed.status).toBe(401);

    // Bearer password grants access (as used by wb node)
    const bearerAuthed = await fetch(`${localBase}/api/hub/state`, {
      headers: { Host: "192.168.1.10:4318", Authorization: `Bearer ${password}` },
    });
    expect(bearerAuthed.status).toBe(200);

    // Cookie login succeeds with right password and fails with wrong password
    const badLogin = await fetch(`${localBase}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "192.168.1.10:4318" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await fetch(`${localBase}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "192.168.1.10:4318" },
      body: JSON.stringify({ password }),
    });
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("wb_session=");
    const cookiePair = setCookie.split(";")[0]!;

    const cookieAuthed = await fetch(`${localBase}/api/hub/state`, {
      headers: { Host: "192.168.1.10:4318", Cookie: cookiePair },
    });
    expect(cookieAuthed.status).toBe(200);
  });

  test("wb node service stores secret token privately in node.json and never leaks it to systemd unit", async () => {
    const root = makeTempDir("wb-node-svc-");
    const home = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });

    const calls: Array<{ command: string; args: string[] }> = [];
    let active = false;
    const mgr = createNodeServiceManager({
      platform: "linux",
      home,
      hubDir,
      connectTimeoutMs: 50,
      env: { HOME: home, PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu-Work" },
      runCommand: async (command, args) => {
        calls.push({ command, args: [...args] });
        if (args[1] === "show-environment") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[1] === "show") {
          return {
            exitCode: 0,
            stdout: `LoadState=loaded\nActiveState=${active ? "active" : "inactive"}\nMainPID=${active ? process.pid : 0}\n`,
            stderr: "",
          };
        }
        if (args[1] === "enable") active = true;
        if (args[1] === "stop" || args[1] === "disable") active = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const defaults = defaultNodeIdentity({ WSL_DISTRO_NAME: "Ubuntu-Work" });
    expect(defaults.nodeId).toBe("wsl-ubuntu-work");
    expect(defaults.nodeName).toBe("WSL (Ubuntu-Work)");

    const secretToken = "super-secret-hub-password";
    const status = await mgr.installService({
      schemaVersion: 1,
      hubUrl: "http://192.168.1.50:4318",
      token: secretToken,
      nodeId: "wsl-work",
      nodeName: "Windows WSL2",
    });

    expect(status.installed).toBe(true);
    expect(status.active).toBe(true);
    expect(status.nodeId).toBe("wsl-work");
    expect(readNodeConfig(hubDir)?.token).toBe(secretToken);

    const installation = mgr.readInstallation()!;
    const unitText = fs.readFileSync(installation.definitionPath, "utf8");
    expect(unitText).toContain('"node" "connect"');
    expect(unitText).not.toContain(secretToken);
    expect(fs.statSync(path.join(hubDir, "node.json")).mode & 0o777).toBe(0o600);

    const newToken = "rotated-password";
    const mockHub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname !== "/api/health") return new Response(null, { status: 404 });
        if (req.headers.get("authorization") !== `Bearer ${newToken}`) return new Response(null, { status: 401 });
        return Response.json({ ok: true, hubMode: true });
      },
    });
    try {
      const saved = writeNodeConfig({ ...readNodeConfig(hubDir)!, hubUrl: `ws://127.0.0.1:${mockHub.port}` }, hubDir);
      const callsBeforeReconnect = calls.length;
      await expect(mgr.reconnect(async () => "wrong-password")).rejects.toThrow("Hub 拒绝了访问密码");
      expect(readNodeConfig(hubDir)).toEqual(saved);
      expect(calls).toHaveLength(callsBeforeReconnect);

      await mgr.reconnect(async () => newToken);
      expect(readNodeConfig(hubDir)).toEqual({ ...saved, token: newToken });
      expect(fs.readFileSync(installation.definitionPath, "utf8")).toBe(unitText);
      expect(calls.slice(callsBeforeReconnect).map(({ args }) => args[1]).filter((arg) => arg !== "show"))
        .toEqual(["show-environment", "restart"]);

      fs.writeFileSync(nodeRuntimePath(hubDir), JSON.stringify({ nodeId: saved.nodeId, pid: process.pid, connected: true }));
      const callsBeforeOnline = calls.length;
      const online = await mgr.reconnect(async () => { throw new Error("already connected"); });
      expect(online.connected).toBe(true);
      expect(calls.slice(callsBeforeOnline).map(({ args }) => args[1])).toEqual(["show"]);
    } finally {
      fs.rmSync(nodeRuntimePath(hubDir), { force: true });
      await mockHub.stop(true);
    }

    // Uninstall removes unit and node-service.json cleanly
    const uninstalled = await mgr.controlService("uninstall");
    expect(uninstalled.installed).toBe(false);
    expect(fs.existsSync(installation.definitionPath)).toBe(false);
    // node.json can also be rewritten cleanly
    writeNodeConfig({ schemaVersion: 1, hubUrl: "http://192.168.1.50:4318", nodeId: "wsl-work", nodeName: "WSL" }, hubDir);
    expect(readNodeConfig(hubDir)?.nodeName).toBe("WSL");

    // Refuses to overwrite unknown or symlinked service definitions and rejects relative XDG_CONFIG_HOME
    fs.mkdirSync(path.dirname(installation.definitionPath), { recursive: true });
    fs.writeFileSync(installation.definitionPath, "[Unit]\nDescription=Foreign\n");
    await expect(
      mgr.installService({
        schemaVersion: 1,
        hubUrl: "http://192.168.1.50:4318",
        token: secretToken,
        nodeId: "wsl-work",
        nodeName: "Windows WSL2",
      }),
    ).rejects.toThrow("拒绝覆盖未知节点服务定义");
    fs.rmSync(installation.definitionPath, { force: true });

    const relXdgMgr = createNodeServiceManager({
      platform: "linux",
      home,
      hubDir,
      connectTimeoutMs: 50,
      env: { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: "relative/config" },
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    await expect(
      relXdgMgr.installService({
        schemaVersion: 1,
        hubUrl: "http://192.168.1.50:4318",
        nodeId: "wsl-work",
        nodeName: "Windows WSL2",
      }),
    ).rejects.toThrow("XDG_CONFIG_HOME 必须是绝对路径");
  });
});

describe("node management socket authority and isolated admission", () => {
  test("requires the current socket hello, checks archive reads, and observes only same-socket late receipts", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-capability-hub-");
    const registry = new RemoteNodeRegistry();
    const sent: Array<Record<string, unknown>> = [];
    const socket = { send: (text: string) => sent.push(JSON.parse(text)), close: () => {} } as unknown as ServerWebSocket<unknown>;
    const replacement = { send: (text: string) => sent.push(JSON.parse(text)), close: () => {} } as unknown as ServerWebSocket<unknown>;
    const meta = { nodeId: "capability-node", name: "Capabilities", hostname: "fixture", platform: "linux", outputLanguage: "en" as const };
    const callbacks: RemoteNodeCallbacks = { onEvent: () => {}, onStatusChanged: () => {}, onTelemetry: () => {} };
    const observed: unknown[] = [];
    const unsubscribe = registry.addRpcResponseObserver((_id, payload, response) => observed.push({ payload, response }));
    try {
      registry.registerSocket(socket, meta);
      await expect(registry.rpc(meta.nodeId, { kind: "management_diagnostics" })).rejects.toMatchObject({ code: "capability_unsupported" });
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.hello", name: "Old node" }), callbacks);
      await expect(registry.rpc(meta.nodeId, { kind: "project_http", method: "GET", pathname: "/api/requirements", search: "?scope=archived" })).rejects.toMatchObject({ code: "capability_unsupported" });
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.hello", capabilities: ["node.admission.v1", "node.admission.v1", "arbitrary.command"] }), callbacks);
      expect(registry.getNode(meta.nodeId)?.capabilities).toEqual(["node.admission.v1"]);
      const payload = { kind: "management_admission" as const, paused: true, expectedRevision: 0, operationId: randomUUID() };
      await expect(registry.rpc(meta.nodeId, payload, 1)).rejects.toThrow();
      const request = sent.find((item) => item.type === "node.rpc.request")!;
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.rpc.response", reqId: request.reqId, status: 200, bodyJson: { receipt: {} } }), callbacks);
      expect(observed).toHaveLength(1);
      registry.registerSocket(replacement, meta);
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.hello", capabilities: ["node.admission.v1"] }), callbacks);
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.rpc.response", reqId: request.reqId, status: 200 }), callbacks);
      expect(observed).toHaveLength(1);
      await expect(registry.rpc(meta.nodeId, payload)).rejects.toMatchObject({ code: "capability_unsupported" });
      registry.handleClose(replacement, meta.nodeId, callbacks);
      await expect(registry.rpc(meta.nodeId, payload)).rejects.toMatchObject({ code: "node_offline" });
      expect(registry.listKnownNodes()[0]).toMatchObject({ connected: false, managementReady: false, capabilities: ["node.admission.v1"] });
    } finally { unsubscribe(); registry.stopAll(); }
  });

  test("socket replacement while reading a project body cannot inherit archive authority", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-capability-body-");
    const registry = new RemoteNodeRegistry();
    const sent: string[] = [];
    const socket = { send: (text: string) => sent.push(text), close: () => {} } as unknown as ServerWebSocket<unknown>;
    const replacement = { send: (text: string) => sent.push(text), close: () => {} } as unknown as ServerWebSocket<unknown>;
    const meta = { nodeId: "body-node", name: "Body", hostname: "fixture", platform: "linux", outputLanguage: "en" as const };
    const callbacks: RemoteNodeCallbacks = { onEvent: () => {}, onStatusChanged: () => {}, onTelemetry: () => {} };
    const body = Promise.withResolvers<string>();
    try {
      registry.registerSocket(socket, meta);
      registry.handleMessage(socket, meta.nodeId, JSON.stringify({ type: "node.hello", capabilities: ["requirement.archive.v1"] }), callbacks);
      const req = { method: "POST", text: () => body.promise } as unknown as Request;
      const pending = registry.forwardProjectHttp(meta.nodeId, "/fixture", req, new URL("http://hub/api/requirements/REQ-001/archive"), "en");
      registry.registerSocket(replacement, meta); sent.length = 0; body.resolve("{}");
      await expect(pending).rejects.toMatchObject({ code: "capability_unsupported" });
      expect(sent).toEqual([]);
    } finally { registry.stopAll(); }
  });

  test("outbound child persists pause, drains cancellation, rejects writes, guards accepted runs and survives restart", async () => {
    const hubDir = makeTempDir("wb-management-hub-");
    const nodeDir = makeTempDir("wb-management-node-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo("management-project");
    await initProject(repo, { name: "Management", privacyMode: "local" });
    await createRequirement(repo, { goal: "Keep accepted work, reject newly paused work" });
    await createRequirement(repo, { goal: "Archive maintenance remains available during pause" });
    const cancelled = await cancelRequirement(repo, "REQ-002", { reason: "Fixture terminal requirement" });
    const registry = new RemoteNodeRegistry();
    const callbacks: RemoteNodeCallbacks = { onEvent: () => {}, onStatusChanged: () => {}, onTelemetry: () => {} };
    const hub = Bun.serve<{ nodeId: string }>({
      hostname: "127.0.0.1", port: 0,
      fetch(req, server) {
        const nodeId = new URL(req.url).searchParams.get("nodeId")!;
        return server.upgrade(req, { data: { nodeId } }) ? undefined : new Response(null, { status: 400 });
      },
      websocket: {
        open(socket) { registry.registerSocket(socket, { nodeId: socket.data.nodeId, name: "Management", hostname: "fixture", platform: "linux", outputLanguage: "en" }); },
        message(socket, message) { registry.handleMessage(socket, socket.data.nodeId, message, callbacks); },
        close(socket) { registry.handleClose(socket, socket.data.nodeId, callbacks); },
      },
    });
    const nodeId = "isolated-management";
    const hubUrl = `http://127.0.0.1:${hub.port}`;
    const messages: Array<Record<string, unknown>> = [];
    let child: Subprocess | undefined;
    const spawnNode = () => {
      child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/management_node.ts"), hubUrl, nodeId], {
        env: { ...process.env, WORKBENCH_HUB_DIR: nodeDir }, stdout: "ignore", stderr: "pipe",
        ipc(message) { if (isRecord(message)) messages.push(message); },
      });
    };
    const command = async (type: string, reply: string, extra: Record<string, unknown> = {}) => {
      messages.length = 0; child!.send({ type, ...extra });
      await waitForBridgeState(() => messages.some((message) => message.type === reply));
    };
    const rpc = (payload: Parameters<RemoteNodeRegistry["rpc"]>[1]) => registry.rpc(nodeId, payload);
    const diagnostics = async () => (await rpc({ kind: "management_diagnostics" })).bodyJson as NodeDiagnostics;
    const admission = (paused: boolean, expectedRevision: number, operationId = randomUUID()) =>
      rpc({ kind: "management_admission", paused, expectedRevision, operationId });
    const project = (method: string, pathname: string, body?: unknown) => rpc({ kind: "project_http", projectRoot: repo,
      method, pathname, ...(body === undefined ? {} : { bodyText: JSON.stringify(body) }) });
    try {
      spawnNode();
      await waitForBridgeState(() => registry.getNode(nodeId)?.managementReady === true);
      expect((await diagnostics()).admission?.paused).toBe(false);
      const threadResult = await project("POST", "/api/project/threads", { title: "Existing thread" });
      const threadBody = threadResult.bodyJson;
      if (!isRecord(threadBody) || !isRecord(threadBody.thread) || typeof threadBody.thread.id !== "string") throw new Error("Thread fixture missing ID");
      const threadId = threadBody.thread.id;
      await command("arm_run_barrier", "barrier_armed");
      const accepted = project("POST", "/api/requirements/REQ-001/run", { action: "ask", harness: "codex", model: "fixture-model", message: "Already accepted" });
      await waitForBridgeState(() => messages.some((message) => message.type === "run_waiting"));
      expect((await admission(true, 0)).status).toBe(200);
      await command("continue", "continued");
      expect(await accepted).toMatchObject({ status: 409, bodyJson: { error: { code: "node_paused" } } });
      expect((await diagnostics()).activeRunCount).toBe(0);
      expect((await diagnostics()).admission?.paused).toBe(true);
      expect((await project("GET", "/api/requirements")).status).toBe(200);
      expect((await project("POST", "/api/requirements", { goal: "must not be created" }))).toMatchObject({ status: 409, bodyJson: { error: { code: "node_paused" } } });
      expect((await project("POST", "/api/project/threads", { title: "must not be created" }))).toMatchObject({ status: 409, bodyJson: { error: { code: "node_paused" } } });
      expect((await project("POST", "/api/requirements/REQ-001/runs/missing/cancel")).status).toBe(200);
      expect((await project("POST", `/api/project/threads/${threadId}/runs/missing/cancel`)).status).toBe(200);
      expect((await project("POST", `/api/project/threads/${threadId}/messages`, { message: "must not be sent" }))).toMatchObject({ status: 409, bodyJson: { error: { code: "node_paused" } } });
      const archiveId = randomUUID();
      const archived = await project("POST", "/api/requirements/REQ-002/archive", { archived: true, expectedRevision: cancelled.state.revision, operationId: archiveId });
      expect(archived).toMatchObject({ status: 200, bodyJson: { receipt: { operationId: archiveId, action: "archive" }, detail: { state: { stage: "cancelled", archivedAt: expect.any(Number) } } } });
      expect((await project("GET", "/api/requirements/REQ-002")).status).toBe(200);
      const inputId = randomUUID();
      expect((await admission(false, 1, inputId)).status).toBe(200);
      expect((await admission(false, 1, inputId)).bodyJson).toEqual((await admission(false, 1, inputId)).bodyJson);
      expect((await admission(true, 1, inputId)).status).toBe(409);
      const running = await project("POST", "/api/requirements/REQ-001/run", { action: "ask", harness: "codex", model: "fixture-model", message: "Cancellable fixture" });
      expect(running.status).toBe(202);
      await waitForBridgeState(async () => (await diagnostics()).activeRunCount === 1);
      const runId = registry.getNode(nodeId)!.activeRuns[0]!.id;
      expect((await admission(true, 2)).status).toBe(200);
      expect((await project("POST", `/api/requirements/REQ-001/runs/${runId}/cancel`)).bodyJson).toMatchObject({ cancelled: true });
      await waitForBridgeState(async () => (await diagnostics()).activeRunCount === 0);
      await command("update_blocked", "update_changed", { blocked: true });
      expect((await diagnostics())).toMatchObject({ admission: { paused: true }, updateBlocksWork: true, updatePhase: "preparing" });
      expect((await admission(false, 3))).toMatchObject({ status: 409, bodyJson: { error: { code: "node_paused", details: { messageKey: "error.nodeUpdating" } } } });
      expect((await project("POST", "/api/requirements/REQ-001/archive", {})).status).toBe(409);
      await command("update_blocked", "update_changed", { blocked: false });
      await command("drop_next_management_response", "drop_armed");
      const lostId = randomUUID();
      await expect(registry.rpc(nodeId, { kind: "management_admission", paused: true, expectedRevision: 3, operationId: lostId }, 200)).rejects.toThrow();
      await waitForBridgeState(() => registry.getNode(nodeId)?.managementReady === true);
      expect((await diagnostics()).admission).toMatchObject({ paused: true, revision: 4, lastReceipt: { operationId: lostId } });
      expect((await admission(true, 3, lostId)).status).toBe(200);
      child!.send({ type: "stop" }); await child!.exited;
      await waitForBridgeState(() => !registry.isConnected(nodeId));
      spawnNode(); await waitForBridgeState(() => registry.getNode(nodeId)?.managementReady === true);
      expect((await diagnostics()).admission).toMatchObject({ paused: true, revision: 4 });
      const scope = createHash("sha256").update(`${new URL(hubUrl.replace("http:", "ws:")).origin}\n${nodeId}`).digest("hex");
      const admissionFile = path.join(nodeDir, "node-management", scope, "admission.json");
      fs.writeFileSync(admissionFile, "{");
      expect(await diagnostics()).toMatchObject({ admission: null, admissionError: "corrupt_record" });
      expect((await project("POST", "/api/requirements", { goal: "corruption must fail closed" }))).toMatchObject({ status: 500, bodyJson: { error: { code: "corrupt_record" } } });
      expect((await project("GET", "/api/requirements")).status).toBe(200);
      expect((await admission(false, 4)).status).toBe(500);
      expect(fs.readFileSync(admissionFile, "utf8")).toBe("{");
    } finally {
      if (child && child.exitCode === null) { child.send({ type: "stop" }); await child.exited; }
      registry.stopAll(); await hub.stop(true);
    }
  }, { timeout: 15_000 });
});
