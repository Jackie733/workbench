import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { approveDesign, createRequirement, getRequirement, initProject, propose, setRequirementArchived } from "../../src/core/engine.ts";
import { pendingDeliverySettlement } from "../../src/core/completion.ts";
import { mutateRequirement } from "../../src/core/store.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { resetAuthPassword } from "../../src/server/auth.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { selectUiOption } from "./coss_select_helper.ts";
import {
  browserEnv, cleanupE2eResources, clickReady, closeE2eBrowser, initGitRepoIn, launchE2eBrowser,
  type BrowserInstance, type BrowserPage,
} from "./e2e_helpers.ts";

const NODE_ID = "browser-management-node";
const NODE_DIALOG = '[data-testid="node-management-dialog"]';
const ADMISSION_DIALOG = '[data-testid="node-admission-confirm-dialog"]';
const RESTORE_DIALOG = '[data-testid="requirement-restore-dialog"]';
const RETIRE_DIALOG = '[data-testid="management-retire-dialog"]';
const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const pages: BrowserPage[] = [];
const children: Array<{ stop(): Promise<void> }> = [];
const originalHubDir = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function temporary(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Fixed IPC controls only; the child owns a distinct Hub directory and real outbound socket. */
async function startNode(url: string, password: string, nodeDir: string, legacy = false, oldListScopes = false) {
  const messages: Array<{ type: string }> = [];
  const waiters = new Set<() => void>();
  const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../hub/fixtures/management_node.ts"), url, NODE_ID], {
    env: { ...process.env, WORKBENCH_HUB_DIR: nodeDir, WORKBENCH_TEST_NODE_TOKEN: password,
      WORKBENCH_TEST_LEGACY_NODE: legacy ? "1" : "0", WORKBENCH_TEST_OLD_LIST_SCOPES: oldListScopes ? "1" : "0" },
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
    ipc(message: unknown) {
      if (message && typeof message === "object" && "type" in message && typeof message.type === "string") {
        messages.push({ type: message.type });
        for (const notify of waiters) notify();
      }
    },
  });
  const next = (type: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const check = () => {
      const index = messages.findIndex((message) => message.type === type);
      if (index < 0) return;
      messages.splice(index, 1);
      clearTimeout(timer);
      waiters.delete(check);
      resolve();
    };
    // These bound real child IPC/termination failures, not guessed synchronization delays.
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`Node fixture did not send ${type}`)); }, 8_000);
    waiters.add(check);
    check();
    return promise;
  };
  let stopped = false;
  const handle = {
    async command(type: "drop_next_management_response" | "disconnect", acknowledgement?: string) {
      child.send({ type });
      if (acknowledgement) await next(acknowledgement);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode !== null) return;
      child.send({ type: "stop" });
      // A separate OS process cannot be driven by fake browser/test clocks.
      const timeout = setTimeout(() => child.kill(), 2_000);
      try { await child.exited; } finally { clearTimeout(timeout); }
    },
  };
  children.push(handle);
  await next("connected");
  return handle;
}

async function readApi<T>(page: BrowserPage, endpoint: string): Promise<T> {
  const result = await page.evaluate(async (url: string) => {
    const response = await fetch(url);
    return { status: response.status, body: await response.json() };
  }, endpoint);
  expect(result.status).toBe(200);
  return result.body as T;
}

async function disabled(page: BrowserPage, selector: string): Promise<boolean> {
  await page.waitForSelector(selector, { timeout: 8_000 });
  return page.evaluate((sel: string) => {
    const element = document.querySelector<HTMLButtonElement>(sel);
    return Boolean(element?.disabled || element?.getAttribute("aria-disabled") === "true" || element?.hasAttribute("data-disabled"));
  }, selector);
}

async function gone(page: BrowserPage, selector: string): Promise<void> {
  await page.waitForFunction((sel: unknown) => !document.querySelector(String(sel)), { timeout: 8_000 }, selector);
}

async function focused(page: BrowserPage, selector: string): Promise<void> {
  await page.waitForFunction((sel: unknown) => document.activeElement?.matches(String(sel)) === true, { timeout: 5_000 }, selector);
}

interface ControlledRead {
  mode: "fail" | "hold" | "pass";
  requests: number;
  delivered: number;
  writes: number;
  releases: Array<() => void>;
}
type ControlledReadWindow = Window & { __managementRead: ControlledRead };

/** Fail or delay real HTTP reads, without modifying application state or query caches. */
async function controlReads(page: BrowserPage, pathname: string, mode: ControlledRead["mode"]) {
  await page.evaluate((target: string, initialMode: ControlledRead["mode"]) => {
    const nativeFetch = window.fetch.bind(window);
    const control: ControlledRead = { mode: initialMode, requests: 0, delivered: 0, writes: 0, releases: [] };
    (window as unknown as ControlledReadWindow).__managementRead = control;
    window.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "POST" && /\/(admission|archive)$/.test(url.pathname)) control.writes++;
      if (method !== "GET" || url.pathname !== target) return nativeFetch(input, init);
      control.requests++;
      if (control.mode === "fail") return new Response(JSON.stringify({ error: { code: "request_failed", message: "Controlled initial read failure" } }), { status: 503 });
      if (control.mode === "pass") return nativeFetch(input, init);
      // Deliberately ignore abort so the regression exercises an old response that really arrives late.
      const response = await nativeFetch(input, { ...init, signal: undefined });
      const { promise, resolve } = Promise.withResolvers<Response>();
      control.releases.push(() => { control.delivered++; resolve(response); });
      return promise;
    }, window.fetch);
  }, pathname, mode);
}

async function setup(legacy = false, oldListScopes = false) {
  const hubDir = temporary("wb-management-browser-hub-");
  const nodeDir = temporary("wb-management-browser-node-");
  process.env.WORKBENCH_HUB_DIR = hubDir;
  const { password } = resetAuthPassword(hubDir);
  const rootA = initGitRepoIn(tempDirs);
  const rootB = initGitRepoIn(tempDirs);
  await initProject(rootA, { name: "Management Alpha", privacyMode: "local" });
  await initProject(rootB, { name: "Management Beta", privacyMode: "local" });
  const projectA = registerHubProject(rootA, { name: "Management Alpha", nodeId: NODE_ID, nodeName: "Management fixture", activate: true }).project;
  const projectB = registerHubProject(rootB, { name: "Management Beta", nodeId: NODE_ID, nodeName: "Management fixture", activate: false }).project;
  const server = await startWorkbenchServer({ root: temporary("wb-management-browser-empty-"), port: 0,
    hostname: "0.0.0.0", writeDiscovery: false, hubMode: true });
  servers.push(server);
  // Non-loopback hostname deliberately requires the real browser login/session cookie.
  const url = `http://${os.hostname()}:${server.port}`;
  const node = await startNode(url, password, nodeDir, legacy, oldListScopes);
  return { hubDir, nodeDir, rootA, rootB, projectA, projectB, server, url, password, node };
}

async function login(url: string, password: string): Promise<BrowserPage> {
  const page = await browser!.newPage();
  pages.push(page);
  await page.setViewport({ width: 1360, height: 900 });
  await page.goto(url, { waitUntil: "networkidle0" });
  await page.waitForSelector('[data-testid="login-password-input"]', { timeout: 8_000 });
  await page.type('[data-testid="login-password-input"]', password);
  await clickReady(page, '[data-testid="login-submit-btn"]');
  await page.waitForSelector('[data-testid="hub-sidebar"]', { timeout: 8_000 });
  expect(await page.evaluate(() => navigator.userAgent)).toMatch(/Chrom(e|ium)/);
  return page;
}

async function openManagement(page: BrowserPage) {
  await clickReady(page, `[data-testid="node-manage-${NODE_ID}"]`);
  await page.waitForSelector(NODE_DIALOG, { timeout: 8_000 });
}

interface Diagnostics { admission: { paused: boolean; revision: number } | null; activeRunCount: number }
interface Operation { operationId: string; action: string; status: string; expectedRevision: number; receipt?: { appliedRevision: number } }
const diagnostics = (page: BrowserPage) => readApi<Diagnostics>(page, `/api/hub/nodes/${NODE_ID}/diagnostics`);
const operations = (page: BrowserPage) => readApi<{ operations: Operation[] }>(page, `/api/hub/management-operations?node=${NODE_ID}`);

async function admission(page: BrowserPage, paused: boolean) {
  await clickReady(page, `[data-testid="node-management-${paused ? "pause" : "resume"}"]`);
  await page.waitForSelector(ADMISSION_DIALOG, { timeout: 8_000 });
  await clickReady(page, '[data-testid="node-admission-confirm"]');
  await gone(page, ADMISSION_DIALOG);
  await page.waitForFunction(
    `fetch("/api/hub/nodes/${NODE_ID}/diagnostics").then(r => r.json()).then(d => d.admission?.paused === ${paused})`,
    { timeout: 8_000 },
  );
}

async function seedAccepted(root: string, pendingDelivery: boolean, complete = false) {
  const created = await createRequirement(root, { goal: pendingDelivery ? "Alpha accepted but pending delivery" : "Beta merged but pending wrapup" });
  const now = Date.now();
  const accepted = await mutateRequirement(root, created.state.id, created.state.revision, ({ state }) => ({ state: {
    ...state, stage: "done", acceptance: { acceptedAt: now, specHash: state.specHash,
      codeSnapshotHash: "a".repeat(64), verificationIds: [], note: "Retain acceptance" },
    deliverySettlement: complete
      ? { ...pendingDeliverySettlement(now), mode: "local", targetBranch: "main", landedCommit: "b".repeat(40), landedAt: now }
      : pendingDelivery ? pendingDeliverySettlement(now) : null,
    github: { repo: "example/management-browser", issue: { number: 1, url: "https://github.com/example/management-browser/issues/1",
      title: "Historical issue", state: "closed", lastSyncedAt: now },
      pr: { number: 2, url: "https://github.com/example/management-browser/pull/2", title: "Historical merged PR",
        headBranch: "feature/archive", baseBranch: "main", state: "merged", mergedAt: now, lastSyncedAt: now } },
  } }));
  return setRequirementArchived(root, accepted.state.id, {
    archived: true, expectedRevision: accepted.state.revision, operationId: crypto.randomUUID(),
  });
}

beforeAll(async () => {
  // This suite is a required real-browser acceptance check, never a green skipped substitute.
  if (!browserEnv) throw new Error("node_management_browser requires Chromium and Puppeteer; browser verification is missing");
  browser = await launchE2eBrowser();
  expect(browser).not.toBeNull();
}, 15_000);

afterEach(async () => {
  try {
    while (pages.length) await pages.pop()!.close();
  } finally {
    try { while (children.length) await children.pop()!.stop(); }
    finally { cleanupE2eResources(servers, tempDirs, originalHubDir); }
  }
});

afterAll(async () => { await closeE2eBrowser(browser); }, 15_000);

describe("real outbound bridge management browser acceptance", () => {
  for (const recovery of ["manual refresh", "poll"] as const) {
    test(`node diagnostics recovers after initial read failure via ${recovery}`, async () => {
      const fixture = await setup();
      const page = await login(fixture.url, fixture.password);
      await controlReads(page, `/api/hub/nodes/${NODE_ID}/diagnostics`, "fail");
      await openManagement(page);
      await page.waitForFunction(() => document.querySelector('[data-testid="node-management-diagnostics"]')?.textContent?.includes("Controlled initial read failure") === true, { timeout: 8_000 });
      expect(await disabled(page, '[data-testid="node-management-pause"]')).toBe(true);
      await page.evaluate(() => { (window as unknown as ControlledReadWindow).__managementRead.mode = "pass"; });
      if (recovery === "manual refresh") await clickReady(page, '[data-testid="node-management-refresh"]');
      await clickReady(page, '[data-testid="node-management-pause"]', 8_000);
      await page.waitForSelector(ADMISSION_DIALOG, { timeout: 8_000 });
      await clickReady(page, '[data-testid="node-admission-cancel"]');
      expect((await operations(page)).operations).toHaveLength(0);
      expect((await diagnostics(page)).admission).toMatchObject({ paused: false, revision: 0 });
    }, 25_000);
  }

  test("older remote list scopes retain archived discovery and restoration in done and all", async () => {
    const fixture = await setup(false, true);
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    const endpoint = `/api/requirements?project=${encodeURIComponent(fixture.projectA.id)}`;
    expect((await readApi<{ items: unknown[] }>(page, `${endpoint}&scope=all`)).items).toEqual([]);
    expect((await readApi<{ items: unknown[] }>(page, `${endpoint}&scope=archived`)).items).toHaveLength(1);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await page.waitForSelector('[data-testid="archived-requirement-banner"]', { timeout: 8_000 });
    await clickReady(page, '[data-action="set-scope"][data-value="all"]');
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    expect(await page.evaluate(() => document.querySelectorAll('[data-testid="req-row-REQ-001"]').length)).toBe(1);
    await clickReady(page, '[data-testid="restore-requirement-btn"]');
    await page.waitForSelector('[data-testid="archive-confirm-btn"]:not([disabled])', { timeout: 8_000 });
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await gone(page, RESTORE_DIALOG);
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeUndefined();
    expect(getRequirement(fixture.rootA, "REQ-001").completion?.status).toBe("pending_delivery");
    await clickReady(page, '[data-action="set-scope"][data-value="active"]');
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
  }, 25_000);

  test("restore preview recovers after initial read failure via manual refresh", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await controlReads(page, "/api/requirements/REQ-001/archive-preview", "fail");
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-restore-btn"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="requirement-restore-dialog"]')?.textContent?.includes("Controlled initial read failure") === true, { timeout: 8_000 });
    expect(await disabled(page, '[data-testid="archive-confirm-btn"]')).toBe(true);
    await page.evaluate(() => { (window as unknown as ControlledReadWindow).__managementRead.mode = "pass"; });
    await clickReady(page, '[data-testid="archive-refresh-btn"]');
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await gone(page, RESTORE_DIALOG);
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeUndefined();
    expect((await operations(page)).operations).toEqual([expect.objectContaining({ action: "restore", status: "succeeded" })]);
  }, 25_000);

  for (const read of ["diagnostics", "archive preview"] as const) {
    test(`${read} ignores an old-connection response until the current connection read succeeds`, async () => {
      const fixture = await setup();
      await seedAccepted(fixture.rootA, true);
      const page = await login(fixture.url, fixture.password);
      await clickReady(page, '[data-action="set-scope"][data-value="done"]');
      await controlReads(page, read === "diagnostics" ? `/api/hub/nodes/${NODE_ID}/diagnostics` : "/api/requirements/REQ-001/archive-preview", "hold");
      if (read === "diagnostics") await openManagement(page);
      else {
        await clickReady(page, '[data-testid="req-row-REQ-001"]');
        await clickReady(page, '[data-testid="more-menu-btn"]');
        await clickReady(page, '[data-testid="menu-restore-btn"]');
      }
      await page.waitForFunction(() => (window as unknown as ControlledReadWindow).__managementRead.releases.length >= 1, { timeout: 8_000 });
      await fixture.node.command("disconnect", "connected");
      await page.waitForFunction(() => (window as unknown as ControlledReadWindow).__managementRead.releases.length >= 2, { timeout: 8_000 });
      await page.evaluate(async () => {
        (window as unknown as ControlledReadWindow).__managementRead.releases.shift()!();
        const { promise, resolve } = Promise.withResolvers<void>();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        await promise;
      });
      const action = read === "diagnostics" ? '[data-testid="node-management-pause"]' : '[data-testid="archive-confirm-btn"]';
      expect(await disabled(page, action)).toBe(true);
      await page.evaluate(() => {
        const control = (window as unknown as ControlledReadWindow).__managementRead;
        control.mode = "pass";
        for (const release of control.releases.splice(0)) release();
      });
      if (read === "diagnostics") {
        await clickReady(page, action);
        await clickReady(page, '[data-testid="node-admission-cancel"]');
      } else {
        await page.waitForSelector(`${action}:not([disabled])`, { timeout: 8_000 });
        await clickReady(page, '[data-testid="archive-cancel-btn"]');
      }
      expect((await operations(page)).operations).toHaveLength(0);
      expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
    }, 25_000);
  }

  test("retiring an unknown operation requires confirmation and changes neither admission nor dispatch count", async () => {
    const fixture = await setup();
    const page = await login(fixture.url, fixture.password);
    await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
    await controlReads(page, `/api/hub/nodes/${NODE_ID}/diagnostics`, "pass");
    await openManagement(page);
    await fixture.node.command("drop_next_management_response", "drop_armed");
    await clickReady(page, '[data-testid="node-management-pause"]');
    await clickReady(page, '[data-testid="node-admission-confirm"]');
    await page.waitForSelector('[data-testid="node-management-unknown"]', { timeout: 8_000 });
    const [unknown] = (await operations(page)).operations;
    expect(unknown).toMatchObject({ action: "pause", status: "unknown" });
    await clickReady(page, '[data-testid="node-admission-cancel"]');
    await gone(page, ADMISSION_DIALOG);
    await page.waitForFunction(`fetch("/api/hub/state").then(r => r.json()).then(s => s.nodes.some(n => n.nodeId === "${NODE_ID}" && n.connected && n.managementReady))`, { timeout: 8_000 });
    const before = (await diagnostics(page)).admission;
    expect(before).toMatchObject({ paused: true, revision: 1 });
    const retireAction = `[data-testid="management-retire-${unknown!.operationId}"]`;
    await clickReady(page, retireAction);
    await page.waitForSelector(RETIRE_DIALOG, { timeout: 8_000 });
    const confirmation = await page.evaluate((sel: string) => document.querySelector(sel)?.textContent ?? "", RETIRE_DIALOG);
    expect(confirmation).toContain("result remains unknown");
    expect(confirmation).toContain("resend");
    expect(confirmation).toContain("release pending capacity");
    await focused(page, '[data-testid="management-retire-cancel"]');
    await page.keyboard.press("Escape");
    await gone(page, RETIRE_DIALOG);
    await focused(page, retireAction);
    expect((await operations(page)).operations[0]?.status).toBe("unknown");
    await clickReady(page, retireAction);
    await clickReady(page, '[data-testid="management-retire-confirm"]');
    await gone(page, RETIRE_DIALOG);
    await page.waitForFunction((id: unknown) => document.querySelector(`[data-testid="management-operation-${id}"]`)?.textContent?.includes("Retired · outcome still unknown") === true, { timeout: 8_000 }, unknown!.operationId);
    expect((await operations(page)).operations).toEqual([expect.objectContaining({ operationId: unknown!.operationId, status: "retired" })]);
    expect((await diagnostics(page)).admission).toEqual(before);
    expect(await page.evaluate(() => (window as unknown as ControlledReadWindow).__managementRead.writes)).toBe(1);
    expect(await page.evaluate((id: string) => document.querySelector(`[data-testid="management-retire-${id}"]`) === null, unknown!.operationId)).toBe(true);
  }, 30_000);

  test("pause drains an existing run, diagnostics prove persistence, cancellation still works, resume admits future work", async () => {
    const fixture = await setup();
    await createRequirement(fixture.rootA, { goal: "Run before pause", criteria: [{ id: "AC-1", description: "Controlled run", command: "true", required: true }] });
    await propose(fixture.rootA, "REQ-001", { designMarkdown: "# Design\nUse the controlled test process.", actor: "agent" });
    await approveDesign(fixture.rootA, "REQ-001", {});
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="action-dispatch_implement"]');
    await page.waitForSelector('[data-testid="live-agent-banner"]', { timeout: 8_000 });
    await openManagement(page);
    await admission(page, true);
    const paused = await diagnostics(page);
    expect(paused.admission).toMatchObject({ paused: true, revision: 1 });
    expect(paused.activeRunCount).toBe(1);
    expect(await page.evaluate(() => document.querySelector('[data-testid="node-management-diagnostics"]')?.textContent)).toContain("1");
    expect((await operations(page)).operations).toEqual(expect.arrayContaining([expect.objectContaining({ action: "pause", status: "succeeded" })]));
    await clickReady(page, '[data-testid="node-management-close"]');
    // The running child is not killed by pause; its normal UI cancellation remains available.
    expect(await disabled(page, '[data-testid="workspace-stop-run-btn"]')).toBe(false);
    await clickReady(page, '[data-testid="workspace-stop-run-btn"]');
    await gone(page, '[data-testid="live-agent-banner"]');
    await openManagement(page);
    await admission(page, false);
    expect((await diagnostics(page)).admission).toMatchObject({ paused: false, revision: 2 });
    expect((await operations(page)).operations.map((operation) => operation.action)).toEqual(["resume", "pause"]);
    await clickReady(page, '[data-testid="node-management-close"]');
    await clickReady(page, '[data-testid="action-dispatch_implement"]');
    await page.waitForSelector('[data-testid="live-agent-banner"]', { timeout: 8_000 });
    await clickReady(page, '[data-testid="workspace-stop-run-btn"]');
    await gone(page, '[data-testid="live-agent-banner"]');
    expect(getRequirement(fixture.rootA, "REQ-001").state.agentRuns?.filter((run) => run.status === "running")).toHaveLength(0);
  }, 45_000);

  test("legacy archive is visible in done and all, preserves evidence, and restores only its original stage and project", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    await seedAccepted(fixture.rootB, false);
    const beforeA = getRequirement(fixture.rootA, "REQ-001");
    const beforeB = fs.readFileSync(path.join(fixture.rootB, ".workbench/items/REQ-001/state.json"));
    const sandbox = path.join(temporary("wb-management-sandbox-parent-"), "worktree");
    execFileSync("git", ["worktree", "add", "-b", "feature/keep-archive", sandbox], { cwd: fixture.rootA, stdio: "ignore" });
    fs.writeFileSync(path.join(sandbox, "dirty.txt"), "keep uncommitted sandbox work\n");
    const evidence = path.join(fixture.rootA, ".workbench/items/REQ-001/evidence/retained.bin");
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.writeFileSync(evidence, Buffer.from([0, 255, 10, 42]));
    const sandboxRegistry = path.join(fixture.nodeDir, "evolution/sandboxes.json");
    fs.mkdirSync(path.dirname(sandboxRegistry), { recursive: true });
    fs.writeFileSync(sandboxRegistry, JSON.stringify({ [`${fixture.rootA}::REQ-001`]: {
      projectRoot: fixture.rootA, requirementId: "REQ-001", worktreePath: sandbox, branch: "feature/keep-archive", createdAt: Date.now(),
    } }));
    const registryBefore = fs.readFileSync(sandboxRegistry);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-restore-btn"]');
    await page.waitForSelector('[data-testid="archive-preview"]', { timeout: 8_000 });
    const previewText = await page.evaluate(() => document.querySelector('[data-testid="archive-preview"]')?.textContent ?? "");
    expect(previewText).toContain("Alpha accepted but pending delivery");
    expect(await page.evaluate(() => document.querySelector('[data-testid="archive-retained-warning"]')?.textContent ?? "")).toMatch(/沙箱|sandbox/i);
    await clickReady(page, '[data-testid="archive-cancel-btn"]');
    await gone(page, RESTORE_DIALOG);
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
    expect(getRequirement(fixture.rootA, "REQ-001").state.acceptance).toEqual(beforeA.state.acceptance);
    expect(getRequirement(fixture.rootA, "REQ-001").completion).toEqual(beforeA.completion);
    expect(fs.readFileSync(sandboxRegistry)).toEqual(registryBefore);
    expect(fs.readFileSync(evidence)).toEqual(Buffer.from([0, 255, 10, 42]));
    expect(fs.readFileSync(path.join(sandbox, "dirty.txt"), "utf8")).toBe("keep uncommitted sandbox work\n");
    const sandboxes = await readApi<{ sandboxes: Array<{ requirementId: string }> }>(page, `/api/project/sandboxes?project=${fixture.projectA.id}`);
    expect(sandboxes.sandboxes.some((entry) => entry.requirementId === "REQ-001")).toBe(true);
    await clickReady(page, `[data-testid="hub-project-${fixture.projectB.id}"]`);
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    expect(fs.readFileSync(path.join(fixture.rootB, ".workbench/items/REQ-001/state.json"))).toEqual(beforeB);
    await clickReady(page, `[data-testid="hub-project-${fixture.projectA.id}"]`);
    await clickReady(page, '[data-action="set-scope"][data-value="all"]');
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    await page.goto(fixture.url, { waitUntil: "networkidle0" });
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="restore-requirement-btn"]');
    await page.waitForSelector('[data-testid="archive-preview"]', { timeout: 8_000 });
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await gone(page, RESTORE_DIALOG);
    await gone(page, '[data-testid="req-row-REQ-001"]');
    await gone(page, '[data-testid="workspace-detail"]');
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeUndefined();
    expect(getRequirement(fixture.rootA, "REQ-001").state.stage).toBe("done");
    expect(getRequirement(fixture.rootA, "REQ-001").completion?.status).toBe("pending_delivery");
    await clickReady(page, '[data-action="set-scope"][data-value="active"]');
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    await clickReady(page, '[data-action="set-scope"][data-value="all"]');
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    expect(fs.readFileSync(sandboxRegistry)).toEqual(registryBefore);
    expect(fs.readFileSync(path.join(fixture.rootB, ".workbench/items/REQ-001/state.json"))).toEqual(beforeB);
  }, 45_000);

  test("lost persisted receipt stays unknown until explicit verification; offline history is read-only", async () => {
    const fixture = await setup();
    await createRequirement(fixture.rootA, { goal: "Inspect unknown admission" });
    const page = await login(fixture.url, fixture.password);
    await openManagement(page);
    await fixture.node.command("drop_next_management_response", "drop_armed");
    await clickReady(page, '[data-testid="node-management-pause"]');
    await clickReady(page, '[data-testid="node-admission-confirm"]');
    await page.waitForSelector('[data-testid="node-management-unknown"]', { timeout: 8_000 });
    const unknown = (await operations(page)).operations;
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ action: "pause", status: "unknown" });
    expect(await page.evaluate(() => document.querySelector('[data-testid="node-management-unknown"]')?.textContent)).toContain(unknown[0]!.operationId);
    await clickReady(page, '[data-testid="node-admission-cancel"]');
    await gone(page, ADMISSION_DIALOG);
    await page.waitForFunction(
      `fetch("/api/hub/state").then(r => r.json()).then(s => s.nodes.some(n => n.nodeId === "${NODE_ID}" && n.connected))`,
      { timeout: 8_000 },
    );
    // A new hello/diagnostic can show paused, but is not evidence of this operation succeeding.
    await clickReady(page, '[data-testid="node-management-refresh"]');
    expect((await operations(page)).operations[0]?.status).toBe("unknown");
    await clickReady(page, `[data-testid="management-reconcile-${unknown[0]!.operationId}"]`);
    await page.waitForFunction(
      `fetch("/api/hub/management-operations?node=${NODE_ID}").then(r => r.json()).then(d => d.operations[0]?.status === "succeeded")`,
      { timeout: 8_000 },
    );
    const verified = (await operations(page)).operations;
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({ operationId: unknown[0]!.operationId, status: "succeeded", receipt: { appliedRevision: 1 } });
    await fixture.node.stop();
    await page.waitForFunction((selector: unknown) => /离线|offline/i.test(document.querySelector(String(selector))?.textContent ?? ""), { timeout: 8_000 }, NODE_DIALOG);
    expect(await disabled(page, '[data-testid="node-management-resume"]')).toBe(true);
    expect(await page.evaluate(() => document.querySelector('[data-testid="node-management-history"]')?.textContent)).toContain(unknown[0]!.operationId);
    expect((await operations(page)).operations).toHaveLength(1);
  }, 35_000);

  test("restore with a lost response stays open and verifies its original receipt without reposting", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-restore-btn"]');
    await page.waitForSelector('[data-testid="archive-preview"]', { timeout: 8_000 });
    await fixture.node.command("drop_next_management_response", "drop_armed");
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await page.waitForSelector('[data-testid="archive-unknown"]', { timeout: 8_000 });
    const unknown = (await operations(page)).operations;
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ action: "restore", status: "unknown" });
    expect(await disabled(page, '[data-testid="archive-confirm-btn"]')).toBe(true);
    expect(await page.evaluate((selector: string) => document.querySelector(selector)?.textContent ?? "", RESTORE_DIALOG))
      .toContain(unknown[0]!.operationId);
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeUndefined();
    await page.waitForFunction(
      `fetch("/api/hub/state").then(r => r.json()).then(s => s.nodes.some(n => n.nodeId === "${NODE_ID}" && n.connected))`,
      { timeout: 8_000 },
    );
    await clickReady(page, '[data-testid="archive-reconcile-btn"]');
    await gone(page, RESTORE_DIALOG);
    const verified = (await operations(page)).operations;
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({ operationId: unknown[0]!.operationId, action: "restore", status: "succeeded" });
    await gone(page, '[data-testid="req-row-REQ-001"]');
  }, 30_000);

  test("legacy hello cannot authorize management or restore, while archived project reading remains available", async () => {
    const fixture = await setup(true);
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await openManagement(page);
    expect(await disabled(page, '[data-testid="node-management-pause"]')).toBe(true);
    expect(await page.evaluate((selector: string) => document.querySelector(selector)?.textContent ?? "", NODE_DIALOG)).toMatch(/不支持|unsupported|does not support/i);
    expect((await operations(page)).operations).toHaveLength(0);
    await clickReady(page, '[data-testid="node-management-close"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    expect(await disabled(page, '[data-testid="menu-restore-btn"]')).toBe(true);
    await page.keyboard.press("Escape");
    expect(await disabled(page, '[data-testid="restore-requirement-btn"]')).toBe(true);
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
  }, 30_000);

  test("English and Chinese long confirmations fit, keyboard cancellation restores focus and never submits", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    for (const language of ["en", "zh-CN"] as const) {
      await selectUiOption(page, '[data-testid="ui-language-select"]', language);
      await page.setViewport({ width: 1120, height: 800 });
      await openManagement(page);
      const pause = '[data-testid="node-management-pause"]';
      await clickReady(page, pause);
      await page.waitForSelector(ADMISSION_DIALOG, { timeout: 8_000 });
      const admissionText = await page.evaluate((sel: string) => document.querySelector(sel)?.textContent ?? "", ADMISSION_DIALOG);
      expect(admissionText).toMatch(language === "en" ? /existing|running/i : /现有|已有/);
      expect(admissionText).toMatch(language === "en" ? /replay|resume|future/i : /重放|续跑|未来/);
      await focused(page, '[data-testid="node-admission-cancel"]');
      await page.keyboard.press("Escape");
      await gone(page, ADMISSION_DIALOG);
      await focused(page, pause);
      await page.keyboard.press("Escape");
      await gone(page, NODE_DIALOG);
      await focused(page, `[data-testid="node-manage-${NODE_ID}"]`);
      await clickReady(page, '[data-testid="req-row-REQ-001"]');
      await clickReady(page, '[data-testid="more-menu-btn"]');
      await clickReady(page, '[data-testid="menu-restore-btn"]');
      await page.waitForSelector('[data-testid="archive-preview"]', { timeout: 8_000 });
      await focused(page, '[data-testid="archive-cancel-btn"]');
      const warning = await page.evaluate(() => document.querySelector('[data-testid="archive-retained-warning"]')?.textContent ?? "");
      expect(warning).toMatch(language === "en" ? /sandbox.*branch|branch.*sandbox/i : /沙箱.*分支|分支.*沙箱/);
      expect(warning).toMatch(language === "en" ? /deliver|delivery/i : /交付/);
      const geometry = await page.evaluate((sel: string) => {
        const dialog = document.querySelector<HTMLElement>(sel)!;
        const bounds = dialog.getBoundingClientRect();
        const controls = [...dialog.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.offsetWidth > 0);
        return { fits: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight,
          labelsFit: controls.every((button) => button.scrollWidth <= button.clientWidth + 1) };
      }, RESTORE_DIALOG);
      expect(geometry).toEqual({ fits: true, labelsFit: true });
      await page.keyboard.press("Escape");
      await gone(page, RESTORE_DIALOG);
      // The menu item is unmounted; focus must return to its persistent more-menu trigger.
      await focused(page, '[data-testid="more-menu-btn"]');
      expect((await operations(page)).operations).toHaveLength(0);
      expect((await diagnostics(page)).admission).toMatchObject({ paused: false, revision: 0 });
      expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
    }
  }, 40_000);

  test("single-project restore uses explicit default and keeps completed records in done and local history reachable", async () => {
    process.env.WORKBENCH_HUB_DIR = temporary("wb-local-management-browser-");
    const root = initGitRepoIn(tempDirs);
    await initProject(root, { name: "Local archive fixture", privacyMode: "local" });
    await seedAccepted(root, false, true);
    const server = await startWorkbenchServer({ root, port: 0, writeDiscovery: false });
    servers.push(server);
    const page = await browser!.newPage();
    pages.push(page);
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(server.url, { waitUntil: "networkidle0" });
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-restore-btn"]');
    await page.waitForSelector('[data-testid="archive-preview"]', { timeout: 8_000 });
    expect(await page.evaluate(() => document.querySelector('[data-testid="archive-preview"]')?.textContent)).toContain("default");
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await gone(page, RESTORE_DIALOG);
    expect(getRequirement(root, "REQ-001").state.archivedAt).toBeUndefined();
    expect(getRequirement(root, "REQ-001").completion?.status).toBe("complete");
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    await page.waitForSelector('[data-testid="workspace-detail"]', { timeout: 8_000 });
    await clickReady(page, '[data-testid="more-menu-btn"]');
    expect(await page.evaluate(() => document.querySelector('[data-testid="menu-archive-btn"]'))).toBeNull();
    expect(await page.evaluate(() => document.querySelector('[data-testid="menu-restore-btn"]'))).toBeNull();
    await page.keyboard.press("Escape");
    await clickReady(page, '[data-testid="node-manage-local"]');
    await page.waitForSelector('[data-testid="node-management-history"]', { timeout: 8_000 });
    const history = await readApi<{ operations: Operation[] }>(page, "/api/hub/management-operations?node=local");
    expect(history.operations).toEqual([expect.objectContaining({ action: "restore", status: "succeeded" })]);
    await page.waitForFunction((id: unknown) => document.querySelector('[data-testid="node-management-history"]')?.textContent?.includes(String(id)) === true, { timeout: 8_000 }, history.operations[0]!.operationId);
    expect(await page.evaluate(() => document.querySelector('[data-testid="node-management-pause"]'))).toBeNull();
  }, 25_000);

  test("restore rejects a stale preview without changing the legacy archive", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await clickReady(page, '[data-testid="more-menu-btn"]');
    await clickReady(page, '[data-testid="menu-restore-btn"]');
    await page.waitForSelector('[data-testid="archive-confirm-btn"]:not([disabled])', { timeout: 8_000 });
    const before = getRequirement(fixture.rootA, "REQ-001");
    await mutateRequirement(fixture.rootA, "REQ-001", before.state.revision, ({ state }) => ({ state: { ...state, title: "Changed after preview" } }));
    await clickReady(page, '[data-testid="archive-confirm-btn"]');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="requirement-restore-dialog"] [role="alert"]')].some((alert) => /修订|revision|rejected|拒绝/i.test(alert.textContent ?? "")), { timeout: 8_000 });
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBe(before.state.archivedAt);
    expect((await operations(page)).operations).toEqual([expect.objectContaining({ action: "restore", status: "rejected" })]);
    expect(await disabled(page, '[data-testid="archive-confirm-btn"]')).toBe(true);
  }, 25_000);

  test("offline blocks legacy restore and reconnect makes the same history reachable again", async () => {
    const fixture = await setup();
    await seedAccepted(fixture.rootA, true);
    const page = await login(fixture.url, fixture.password);
    await clickReady(page, '[data-action="set-scope"][data-value="done"]');
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await page.waitForSelector('[data-testid="restore-requirement-btn"]:not([disabled])', { timeout: 8_000 });
    await fixture.node.stop();
    await page.waitForSelector('[data-testid="remote-node-offline-card"]', { timeout: 8_000 });
    expect(await page.evaluate(() => document.querySelector('[data-testid="restore-requirement-btn"]'))).toBeNull();
    expect(await page.evaluate(() => document.querySelector('[data-testid="menu-restore-btn"]'))).toBeNull();
    expect((await operations(page)).operations).toHaveLength(0);
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
    await startNode(fixture.url, fixture.password, fixture.nodeDir);
    await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 8_000 });
    await clickReady(page, '[data-testid="req-row-REQ-001"]');
    await page.waitForSelector('[data-testid="restore-requirement-btn"]:not([disabled])', { timeout: 8_000 });
    expect(getRequirement(fixture.rootA, "REQ-001").state.archivedAt).toBeGreaterThan(0);
  }, 25_000);
});
