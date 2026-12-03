import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  initProject,
  propose,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import type { GiteeApiDeps } from "../../src/core/gitee.ts";
import { runVerification } from "../../src/core/runner.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser } from "./browser_env.ts";
import { selectUiOption } from "./coss_select_helper.ts";
import { type BrowserInstance, type BrowserPage, clickReady } from "./e2e_helpers.ts";

const browserEnv = resolveTestBrowser();
const HAS_BROWSER = browserEnv !== null;

const EXPECTED_TOKEN = "web-enterprise-token";
const PROJECT_ID = 501;
const ENTERPRISE_ID = 88;
const ENTERPRISE_SLUG = "openstring";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
let browser: BrowserInstance | null = null;

function makeGiteeGitRepo(): { repo: string; bareRemote: string } {
  const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "wb-gitee-web-bare-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-gitee-web-repo-"));
  tempDirs.push(bareRemote, repo);

  execFileSync("git", ["init", "--bare", "--initial-branch=master"], { cwd: bareRemote, stdio: "ignore" });
  execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["push", "-u", "origin", "master"], { cwd: repo, stdio: "ignore" });
  return { repo, bareRemote };
}

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-gitee-web-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

interface MockRequestRecord {
  url: string;
  method: string;
  auth: string;
  userAgent: string;
  body?: Record<string, unknown>;
}

function createMockGiteeDeps(options: {
  token?: string | null;
  failMetadata?: boolean;
  metadataGate?: Promise<void>;
  onMetadataRequest?: () => void;
} = {}) {
  const token = options.token === undefined ? EXPECTED_TOKEN : options.token;
  const issueCalls: string[] = [];
  const detailCalls: string[] = [];
  const requests: MockRequestRecord[] = [];
  const states = [
    { id: 101, title: "开发中", color: "#2563eb", serial: 1 },
    { id: 102, title: "已验收", color: "#10b981", serial: 2 },
    { id: 103, title: "零工作项状态", color: "#f59e0b", serial: 3 },
  ];
  const programs = [{ id: 201, name: "DeepMDT 3.0" }, { id: 202, name: "零工作项项目" }];
  const enterpriseIssues = Array.from({ length: 51 }, (_, i) => ({
    ident: `I8ENT${i + 1}`,
    title: `企业工作项 ${i + 1}`,
    state: i === 1 ? "closed" : "open",
    issue_state_id: i === 1 ? 102 : 101,
    issue_state: states[i === 1 ? 1 : 0],
    issue_type: { title: "需求" },
    program_id: i === 1 ? 0 : 201,
    labels: [],
    assignee: { id: 777, login: "enterprise-owner" },
    author: { id: 778, login: "author" },
    collaborators: i < 2 ? [{ id: 777, login: "enterprise-owner" }] : [],
    updated_at: "2026-11-18T15:00:00+08:00",
    created_at: "2026-11-17T15:00:00+08:00",
  }));
  const fullDescription = "完整的企业工作项描述，必须保留到需求正文。";
  const pullRequests = new Map<number, Record<string, unknown>>();
  let nextPr = 31;
  let createdPrBody: string | null = null;

  const giteeDeps: GiteeApiDeps = {
    enterpriseToken: token,
    getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
    resolveDefaultBaseBranch: async () => "master",
    fetch: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === "string" && init.body.trim()
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      requests.push({
        url,
        method,
        auth: headers.get("Authorization") ?? "",
        userAgent: headers.get("User-Agent") ?? "",
        ...(body ? { body } : {}),
      });
      const u = new URL(url);
      const p = u.pathname;
      const paged = (data: unknown[]) => {
        const page = Number(u.searchParams.get("page") ?? 1);
        const perPage = Number(u.searchParams.get("per_page") ?? 100);
        return Response.json({ total_count: data.length, data: data.slice((page - 1) * perPage, page * perPage) });
      };
      if (u.hostname !== "api.gitee.com" || !p.startsWith("/enterprises/")) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (headers.get("Authorization") !== `Bearer ${EXPECTED_TOKEN}`) {
        return Response.json({ message: "Unauthorized" }, { status: 401 });
      }
      if (p === "/enterprises/list") {
        return paged([{ id: ENTERPRISE_ID, name: "Openstring", path: ENTERPRISE_SLUG }]);
      }
      if (p === "/enterprises/users") {
        return Response.json({ id: 777, login: "enterprise-owner", name: "MCP owner" });
      }
      if (p === `/enterprises/${ENTERPRISE_ID}/issue_states` || p === `/enterprises/${ENTERPRISE_ID}/programs`) {
        options.onMetadataRequest?.();
        await options.metadataGate;
        if (options.failMetadata) return Response.json({ message: "Metadata denied" }, { status: 403 });
        return paged(p.endsWith("/issue_states") ? states : programs);
      }
      if (method === "GET" && p === `/enterprises/${ENTERPRISE_ID}/issues`) {
        issueCalls.push(url);
        const selectedStates = u.searchParams.get("issue_state_ids")?.split(",").map(Number);
        const selectedPrograms = u.searchParams.get("program_id")?.split(",").map(Number);
        const search = u.searchParams.get("search")?.toLowerCase();
        const items = enterpriseIssues.filter((item) =>
          (!selectedStates || selectedStates.includes(item.issue_state_id)) &&
          (!selectedPrograms || selectedPrograms.includes(item.program_id)) &&
          (!search || `${item.ident} ${item.title}`.toLowerCase().includes(search)) &&
          (!u.searchParams.has("assignee_id") ||
            String(item.assignee.id) === u.searchParams.get("assignee_id")) &&
          (!u.searchParams.has("author_id") || String(item.author.id) === u.searchParams.get("author_id")) &&
          (!u.searchParams.has("collaborator_ids") ||
            item.collaborators.some((user) => String(user.id) === u.searchParams.get("collaborator_ids"))),
        );
        return paged(items);
      }
      if (method === "GET" && p.startsWith(`/enterprises/${ENTERPRISE_ID}/issues/`)) {
        detailCalls.push(url);
        const ident = decodeURIComponent(p.split("/").at(-1) ?? "").toUpperCase();
        const item = enterpriseIssues.find((issue) => issue.ident === ident);
        if (!item) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({
          ident: item.ident,
          title: item.title,
          issue_url: `https://e.gitee.com/${ENTERPRISE_SLUG}/issues/list?issue=${item.ident}`,
          description: fullDescription,
          state: item.state,
          issue_state_id: item.issue_state_id,
          issue_state: item.issue_state,
          issue_type: item.issue_type,
          program_id: item.program_id,
          labels: item.labels,
          assignee: item.assignee,
          author: item.author,
          updated_at: item.updated_at,
          created_at: item.created_at,
        });
      }
      if (method === "GET" && p === `/enterprises/${ENTERPRISE_ID}/projects`) {
        return paged([{
          id: PROJECT_ID,
          name: "deepmdt-frontend-pc",
          path_with_namespace: "openstring/deepmdt-frontend-pc",
        }]);
      }
      if (p === `/enterprises/${ENTERPRISE_ID}/projects/${PROJECT_ID}/pull_requests`) {
        if (method === "GET") {
          const state = u.searchParams.get("state");
          const items = [...pullRequests.values()].filter(
            (pr) => !state || String(pr.state ?? "") === state || (state === "opened" && pr.state === "open"),
          );
          return paged(items);
        }
        if (method === "POST") {
          const iid = nextPr++;
          const raw = {
            id: 3000 + iid,
            iid,
            title: String(body?.title ?? ""),
            body: String(body?.body ?? ""),
            state: "opened",
            source_branch: { branch: String(body?.source_branch ?? "") },
            target_branch: { branch: String(body?.target_branch ?? "master") },
            merged_at: null,
          };
          createdPrBody = raw.body;
          pullRequests.set(raw.id, raw);
          return Response.json(raw, { status: 201 });
        }
      }
      if (method === "GET" && p.startsWith(`/enterprises/${ENTERPRISE_ID}/projects/${PROJECT_ID}/pull_requests/`)) {
        const id = Number(p.split("/").at(-1));
        const pr = pullRequests.get(id);
        return pr ? Response.json(pr) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  };

  return {
    giteeDeps,
    issueCalls,
    detailCalls,
    requests,
    getCreatedPrBody: () => createdPrBody,
  };
}

function expectEnterpriseTransport(
  requests: MockRequestRecord[],
  options: { bearer?: string; forbiddenUrlToken?: string | null } = {},
) {
  const bearer = options.bearer ?? EXPECTED_TOKEN;
  const forbiddenUrlToken = options.forbiddenUrlToken === undefined
    ? (options.bearer ? null : EXPECTED_TOKEN)
    : options.forbiddenUrlToken;
  for (const request of requests) {
    expect(new URL(request.url).hostname).toBe("api.gitee.com");
    expect(new URL(request.url).pathname.startsWith("/enterprises/")).toBe(true);
    expect(request.url).not.toContain("/api/v5");
    if (forbiddenUrlToken) expect(request.url).not.toContain(forbiddenUrlToken);
    expect(request.auth).toBe(`Bearer ${bearer}`);
    expect(request.userAgent).toBe("mcp-gitee-ent workbench");
  }
}

beforeAll(async () => {
  if (!browserEnv) return;
  const mod = (await import(browserEnv.puppeteerPath)) as {
    default: { launch(opts: Record<string, unknown>): Promise<BrowserInstance> };
  };
  browser = await mod.default.launch({
    executablePath: browserEnv.chromePath,
    headless: browserEnv.headless,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
}, 15_000);

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop();
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await browser?.close();
});

describe("Gitee Web UI workflow", () => {
  async function setupGiteeProject(name = "deepmdt-frontend-pc"): Promise<string> {
    makeTempHub();
    const { repo } = makeGiteeGitRepo();
    await initProject(repo, { name, privacyMode: "local" });
    await updateProjectConfig(repo, {
      gitee: { repo: "openstring/deepmdt-frontend-pc", enterprise: ENTERPRISE_SLUG, defaultBaseBranch: "master" },
    });
    return repo;
  }

  async function openEnterpriseImport(
    options: Parameters<typeof createMockGiteeDeps>[0] = {},
    onPage?: (page: BrowserPage) => void,
  ) {
    const repo = await setupGiteeProject();
    const fixture = createMockGiteeDeps(options);
    const server = await startWorkbenchServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      giteeDeps: fixture.giteeDeps,
    });
    servers.push(server);
    const page = await browser!.newPage();
    onPage?.(page);
    await page.setViewport({ width: 1360, height: 860 });
    await page.goto(server.url, { waitUntil: "networkidle2" });
    await clickReady(page, '[data-testid="new-req-btn"]');
    await clickReady(page, '[data-testid="new-req-mode-import"]');
    return { ...fixture, page, server, repo };
  }

  test("enterprise metadata retains empty facets, filters collaborators, paginates, and imports full descriptions", async () => {
    const { page, server, issueCalls, detailCalls, requests } = await openEnterpriseImport();
    const importBodies: Record<string, unknown>[] = [];
    page.on("request", (request: { url(): string; method(): string; postData(): string | undefined }) => {
      if (request.method() === "POST" && request.url().includes("/api/requirements/import-issue")) {
        importBodies.push(JSON.parse(request.postData()!));
      }
    });
    try {
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]', { timeout: 10_000 });
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-owner-filter"]')?.textContent)).toContain("我是协作者");
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-result-count"]')?.textContent)).toContain("2");
      // Switch to the broader related-role to exercise pagination across all fixture items.
      await selectUiOption(page, '[data-testid="gitee-owner-filter"]', "all");
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="gitee-result-count"]')?.textContent ?? "").includes("51"),
        { timeout: 10_000 },
      );
      expect(await page.evaluate(() => !!document.querySelector('[data-testid="gitee-issue-item-I8ENT51"]'))).toBe(false);
      await clickReady(page, '[data-testid="gitee-load-more"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT51"]', { timeout: 10_000 });
      expect(issueCalls.some((url) => new URL(url).searchParams.get("page") === "2")).toBe(true);

      // Metadata options include states and programs that match no work item.
      await page.click('[data-testid="gitee-status-filter"]');
      await page.waitForSelector('[data-testid="gitee-status-filter-option"][data-value="零工作项状态"]');
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-status-filter-option"][data-value="零工作项状态"]')?.textContent?.trim())).toBe("零工作项状态");
      await page.click('[data-testid="gitee-status-filter-option"][data-value="零工作项状态"]');
      await page.click('[data-testid="gitee-status-filter"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid^="gitee-issue-item-"]'));
      await page.click('[data-testid="gitee-project-filter"]');
      await page.waitForSelector('[data-testid="gitee-project-filter-option"][data-value="零工作项项目"]');
      await page.click('[data-testid="gitee-project-filter-option"][data-value="零工作项项目"]');
      await page.click('[data-testid="gitee-project-filter"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="refresh-gitee-issues-btn"]:disabled'));
      expect(new URL(issueCalls.at(-1)!).searchParams.get("issue_state_ids")).toBe("103");
      expect(new URL(issueCalls.at(-1)!).searchParams.get("program_id")).toBe("202");
      expect(await page.evaluate(() => !!document.querySelector('[data-testid^="gitee-issue-item-"]'))).toBe(false);
      await page.click('[data-testid="gitee-clear-filters"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]');

      await page.click('[data-testid="gitee-status-filter"]');
      await page.click('[data-testid="gitee-status-filter-option"][data-value="开发中"]');
      await page.click('[data-testid="gitee-status-filter"]');
      await page.click('[data-testid="gitee-project-filter"]');
      await page.click('[data-testid="gitee-project-filter-option"][data-value="DeepMDT 3.0"]');
      await page.click('[data-testid="gitee-project-filter"]');
      await selectUiOption(page, '[data-testid="gitee-owner-filter"]', "collaborator");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="gitee-issue-item-"]').length === 1);
      const collaboratorRequest = new URL(issueCalls.at(-1)!);
      expect(collaboratorRequest.searchParams.get("collaborator_ids")).toBe("777");
      expect(collaboratorRequest.searchParams.get("issue_state_ids")).toBe("101");
      expect(collaboratorRequest.searchParams.get("program_id")).toBe("201");
      expect(collaboratorRequest.searchParams.has("assignee_id")).toBe(false);
      expect(collaboratorRequest.searchParams.has("author_id")).toBe(false);
      expect(collaboratorRequest.searchParams.get("page")).toBe("1");
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-active-filters"]')?.textContent)).toContain("DeepMDT 3.0");

      await page.type('[data-testid="gitee-issue-search"]', "no-matching-enterprise-issue");
      await page.waitForFunction(() => !document.querySelector('[data-testid="refresh-gitee-issues-btn"]:disabled'));
      expect(new URL(issueCalls.at(-1)!).searchParams.get("search")).toBe("no-matching-enterprise-issue");
      expect(await page.evaluate(() => !!document.querySelector('[data-testid^="gitee-issue-item-"]'))).toBe(false);
      if (process.env.WORKBENCH_GITEE_SCREENSHOT) {
        await page.click('[data-testid="gitee-status-filter"]');
        await page.waitForSelector('[data-testid="gitee-status-filter-option"][data-value="零工作项状态"]');
        await (page as BrowserPage & { screenshot(options: { path: string; fullPage: boolean }): Promise<unknown> }).screenshot({
          path: process.env.WORKBENCH_GITEE_SCREENSHOT,
          fullPage: true,
        });
        await page.click('[data-testid="gitee-status-filter"]');
      }
      await page.click('[data-testid="gitee-issue-search"]');
      await page.evaluate(() => (document.querySelector('[data-testid="gitee-issue-search"]') as HTMLInputElement).select());
      await page.keyboard.press("Backspace");
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]');

      await page.click('[data-testid="gitee-clear-filters"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT2"]');
      await page.click('[data-testid="gitee-project-filter"]');
      await page.click('[data-testid="gitee-project-filter-option"][data-value="__none__"]');
      await page.click('[data-testid="gitee-project-filter"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="gitee-issue-item-I8ENT1"]'));
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT2"]');
      expect(new URL(issueCalls.at(-1)!).searchParams.get("program_id")).toBe("0");

      await page.click('[data-testid="gitee-issue-item-I8ENT2"]');
      await page.click('[data-testid="import-issue-draft-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'), { timeout: 10_000 });
      // The enterprise list omits descriptions, so only the ref is sent and the server re-fetches the full item.
      expect(importBodies[0]?.giteeIssue).toBeUndefined();
      expect(importBodies[0]?.issueRef).toContain("I8ENT2");
      expect(detailCalls.some((url) => new URL(url).pathname.endsWith("/issues/I8ENT2"))).toBe(true);
      const imported = await (await fetch(new URL("/api/requirements/REQ-001", server.url))).json() as {
        detail: { specMarkdown: string };
      };
      expect(imported.detail.specMarkdown).toContain("完整的企业工作项描述，必须保留到需求正文。");
      expectEnterpriseTransport(requests);
    } finally {
      await page.close();
    }
  }, { timeout: 90_000 });

  test("waits for metadata and keeps deleted remembered names clearable without broadening results", async () => {
    const { promise: metadataGate, resolve: release } = Promise.withResolvers<void>();
    const { promise: requested, resolve: metadataRequested } = Promise.withResolvers<void>();
    const { page, server, issueCalls } = await openEnterpriseImport({
      metadataGate,
      onMetadataRequest: metadataRequested,
    });
    try {
      await requested;
      expect(issueCalls).toEqual([]);
      expect(await page.evaluate(() => !!document.querySelector('[data-testid="gitee-issue-skeleton"]'))).toBe(true);
      if (process.env.WORKBENCH_GITEE_SCREENSHOT) {
        await (page as BrowserPage & { screenshot(options: { path: string; fullPage: boolean }): Promise<unknown> }).screenshot({
          path: `${process.env.WORKBENCH_GITEE_SCREENSHOT}.skeleton.png`,
          fullPage: true,
        });
      }
      release();
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'));
      await page.evaluate(() => localStorage.setItem("wb-gitee-import-filters::repo:openstring/deepmdt-frontend-pc", JSON.stringify({
        v: 1,
        filter: "collaborator",
        statuses: ["已删除状态"],
        projects: ["已删除项目"],
      })));
      await page.goto(server.url, { waitUntil: "networkidle2" });
      const callsBefore = issueCalls.length;
      await clickReady(page, '[data-testid="new-req-btn"]');
      await clickReady(page, '[data-testid="new-req-mode-import"]');
      await page.waitForSelector('[data-testid="gitee-active-filters"]');
      await page.waitForFunction(() => (document.querySelector('[data-testid="gitee-owner-filter"]')?.textContent ?? "").includes("我是协作者"));
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-active-filters"]')?.textContent)).toContain("已删除状态");
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-active-filters"]')?.textContent)).toContain("已删除项目");
      expect(issueCalls.length).toBe(callsBefore);
      expect(await page.evaluate(() => !!document.querySelector('[data-testid^="gitee-issue-item-"]'))).toBe(false);
      await page.click('[data-testid="gitee-clear-filters"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]');
      const lastCall = new URL(issueCalls.at(-1)!);
      expect(lastCall.searchParams.get("collaborator_ids")).toBe("777");
      expect(lastCall.searchParams.has("issue_state_ids")).toBe(false);
      expect(lastCall.searchParams.has("program_id")).toBe(false);
    } finally {
      release();
      await page.close();
    }
  }, { timeout: 45_000 });

  test("shows metadata errors instead of fetching an apparently complete unfiltered list", async () => {
    const options = { failMetadata: true };
    const { page, issueCalls } = await openEnterpriseImport(options);
    try {
      await page.waitForSelector('[data-testid="gitee-options-error"]', { timeout: 10_000 });
      expect(issueCalls).toEqual([]);
      expect(await page.evaluate(() => document.querySelector('[data-testid="gitee-options-error"]')?.textContent)).toContain("Metadata denied");
      options.failMetadata = false;
      await page.click('[data-testid="refresh-gitee-issues-btn"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]', { timeout: 10_000 });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("missing enterprise token warns in the import pane without any settings token input", async () => {
    const apiRequests: string[] = [];
    const { page, server, requests } = await openEnterpriseImport({ token: null }, (createdPage) => {
      createdPage.on("request", (request: { url(): string }) => apiRequests.push(request.url()));
    });
    try {
      await page.waitForSelector('[data-testid="gitee-import-pane"]', { timeout: 10_000 });
      const paneText = await page.evaluate(
        () => document.querySelector('[data-testid="gitee-import-pane"]')?.textContent ?? "",
      );
      expect(paneText).toContain("GITEE_ENT_MCP_ACCESS_TOKEN");
      expect(await page.evaluate(() => !!document.querySelector('[data-testid="goto-gitee-settings-btn"]'))).toBe(false);
      expect(await page.evaluate(() => !!document.querySelector('[data-testid="gitee-issue-list"]'))).toBe(false);

      const status = await (await fetch(new URL("/api/gitee/status", server.url))).json() as {
        reasonCode: string | null;
        tokenConfigured: boolean;
      };
      expect(status.tokenConfigured).toBe(false);
      expect(status.reasonCode).toBe("token_missing");

      // The global settings pane no longer owns a Gitee token field.
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'));
      await clickReady(page, '[data-testid="open-routing-btn"]');
      await clickReady(page, '[data-testid="settings-tab-global"]');
      await page.waitForSelector('[data-testid="settings-pane-global"]', { timeout: 10_000 });
      expect(await page.evaluate(() => !!document.querySelector('[data-testid="hub-gitee-token-input"]'))).toBe(false);

      expect(apiRequests.some((url) => url.includes("/api/gitee/status"))).toBe(true);
      expect(apiRequests.some((url) => url.includes("/api/gitee/import-options"))).toBe(false);
      expect(apiRequests.some((url) => url.includes("/api/gitee/issues"))).toBe(false);
      expect(requests).toEqual([]);
      expect(apiRequests.some((url) => url.includes(EXPECTED_TOKEN))).toBe(false);
    } finally {
      await page.close();
    }
  }, { timeout: 45_000 });

  test("renders localized enterprise auth failure without Chinese prefix in English UI", async () => {
    const { page, requests } = await openEnterpriseImport({ token: "bad-enterprise-token" });
    try {
      await page.waitForSelector('[data-testid="new-req-modal"]', { timeout: 10_000 });
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-req-modal"]'));

      await clickReady(page, '[data-testid="open-routing-btn"]', 10_000);
      await page.waitForSelector('[data-testid="settings-tab-global"]', { timeout: 10_000 });
      await page.click('[data-testid="settings-tab-global"]');
      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });

      await page.click('[data-testid="settings-tab-repository"]');
      await page.waitForSelector('[data-testid="project-provider-status"]', { timeout: 10_000 });
      const badgeText = await page.evaluate(
        () => document.querySelector('[data-testid="project-provider-status"]')?.textContent ?? "",
      );
      expect(badgeText).toBe("Gitee enterprise access token verification failed (HTTP 401): Unauthorized");
      expect(/[\u4e00-\u9fff]/.test(badgeText)).toBe(false);

      await page.evaluate(() => {
        const modal = document.querySelector('[data-testid="routing-modal"]');
        const closeBtn = Array.from(modal?.querySelectorAll("button") ?? []).find(
          (b) => b.textContent?.trim() === "Cancel",
        );
        closeBtn?.click();
      });
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'), { timeout: 10_000 });

      await page.click('[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-mode-import"]', { timeout: 10_000 });
      await page.click('[data-testid="new-req-mode-import"]');
      await page.waitForSelector('[data-testid="gitee-import-pane"]', { timeout: 10_000 });
      const importText = await page.evaluate(
        () => document.querySelector('[data-testid="gitee-import-pane"]')?.textContent ?? "",
      );
      expect(importText).toContain("Gitee enterprise access token verification failed (HTTP 401): Unauthorized");
      expect(/[\u4e00-\u9fff]/.test(importText)).toBe(false);
      expect(requests.length).toBeGreaterThan(0);
      expectEnterpriseTransport(requests, {
        bearer: "bad-enterprise-token",
        forbiddenUrlToken: "bad-enterprise-token",
      });
    } finally {
      await page.close();
    }
  }, { timeout: 45_000 });

  test("localizes manual invalid Gitee work item ref validation in both English and Chinese", async () => {
    const { page } = await openEnterpriseImport();
    try {
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]', { timeout: 10_000 });
      await selectUiOption(page, '[data-testid="ui-language-select"]', "en");
      await page.waitForFunction(() => document.documentElement.lang === "en", { timeout: 10_000 });
      await page.waitForSelector('[data-testid="import-issue-ref"]', { timeout: 10_000 });
      await page.type('[data-testid="import-issue-ref"]', "invalid-gitee-ref!!");
      await page.click('[data-testid="import-issue-draft-btn"]');
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-slot="toast-root"]')?.textContent ?? "").includes(
            "Please enter a valid Gitee work item ID",
          ),
        { timeout: 10_000 },
      );
      const enToast = await page.evaluate(
        () => document.querySelector('[data-slot="toast-root"]')?.textContent ?? "",
      );
      expect(/[\u4e00-\u9fff]/.test(enToast)).toBe(false);

      await selectUiOption(page, '[data-testid="ui-language-select"]', "zh-CN");
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-slot="toast-root"]')?.textContent ?? "").includes(
            "请输入有效的 Gitee 工作项编号",
          ),
        { timeout: 10_000 },
      );
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("allows manually switching an SSH-aliased project to Gitee in Project Settings", async () => {
    makeTempHub();
    const { repo } = makeGiteeGitRepo();
    await initProject(repo, { name: "ssh-alias-project", privacyMode: "local" });

    const fixture = createMockGiteeDeps();
    const aliasDeps: GiteeApiDeps = {
      ...fixture.giteeDeps,
      getRemoteUrl: async () => "git@gitee-work:openstring/deepmdt-frontend-pc.git",
    };
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, giteeDeps: aliasDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await page.waitForSelector('[data-testid="open-routing-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="open-routing-btn"]');
      await page.waitForSelector('[data-testid="settings-tab-repository"]', { timeout: 10_000 });
      await page.click('[data-testid="settings-tab-repository"]');

      await page.waitForSelector('[data-testid="project-provider-gitee"]', { timeout: 10_000 });
      await page.click('[data-testid="project-provider-gitee"]');
      await page.waitForSelector('[data-testid="project-gitee-repo-input"]', { timeout: 10_000 });
      await page.type('[data-testid="project-gitee-repo-input"]', "openstring/deepmdt-frontend-pc");
      await page.type('[data-testid="project-gitee-enterprise-input"]', ENTERPRISE_SLUG);
      await page.click('[data-testid="save-settings-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="routing-modal"]'), { timeout: 10_000 });

      await page.click('[data-testid="new-req-btn"]');
      await page.waitForSelector('[data-testid="new-req-mode-import"]', { timeout: 10_000 });
      const tabLabel = await page.evaluate(
        () => document.querySelector('[data-testid="new-req-mode-import"]')?.textContent ?? "",
      );
      expect(tabLabel).toContain("Gitee");
      await page.click('[data-testid="new-req-mode-import"]');
      await page.waitForSelector('[data-testid="gitee-issue-item-I8ENT1"]', { timeout: 10_000 });
    } finally {
      await page.close();
    }
  }, { timeout: 30_000 });

  test("imports a manual enterprise ref and delivers a Gitee PR with the work item link", async () => {
    const repo = await setupGiteeProject();
    const { giteeDeps, requests, getCreatedPrBody } = createMockGiteeDeps();
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, giteeDeps });
    servers.push(server);

    expect(HAS_BROWSER).toBe(true);
    const page = await browser!.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle2" });

      await page.waitForSelector('[data-testid="new-req-btn"]', { timeout: 10_000 });
      await clickReady(page, '[data-testid="new-req-btn"]');
      await clickReady(page, '[data-testid="new-req-mode-import"]');
      await page.waitForSelector('[data-testid="import-issue-ref"]', { timeout: 10_000 });
      await page.type('[data-testid="import-issue-ref"]', "I8ENT2");
      await page.click('[data-testid="import-issue-draft-btn"]');

      await page.waitForSelector('[data-testid="more-menu-btn"]', { timeout: 15_000 });
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="ws-github-issue-link"]', { timeout: 10_000 });
      const badgeText = await page.evaluate(
        () => document.querySelector('[data-testid="ws-github-issue-link"]')?.textContent ?? "",
      );
      expect(badgeText).toContain("#I8ENT2");
      await page.keyboard.press("Escape");

      await propose(repo, "REQ-001", {
        designMarkdown: "# Design\nImprove filters.",
        criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
        actor: "agent",
      });
      const baseSnap = await observeGitSnapshot(repo);
      await approveDesign(repo, "REQ-001", { baseline: baseSnap });
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
      await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
      const accSnap = await observeGitSnapshot(repo);
      await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });

      await page.goto(server.url, { waitUntil: "networkidle2" });
      await page.waitForSelector('[data-action="set-scope"][data-value="active"]', { timeout: 10_000 });
      await page.click('[data-action="set-scope"][data-value="active"]');
      await page.waitForSelector('[data-testid="req-row-REQ-001"]', { timeout: 10_000 });
      await page.click('[data-testid="req-row-REQ-001"]');

      await page.waitForSelector('[data-testid="open-deliver-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="open-deliver-btn"]');
      await page.waitForSelector('[data-testid="deliver-mode-pr"]', { timeout: 10_000 });
      await page.click('[data-testid="deliver-mode-pr"]');

      await page.waitForFunction(
        () => (document.querySelector('[data-testid="submit-deliver-btn"]')?.textContent ?? "").includes("Gitee PR"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="submit-deliver-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="deliver-modal"]'), { timeout: 15_000 });
      await page.click('[data-testid="more-menu-btn"]');
      await page.waitForSelector('[data-testid="ws-github-pr-link"]', { timeout: 10_000 });

      const prBadge = await page.evaluate(
        () => document.querySelector('[data-testid="ws-github-pr-link"]')?.textContent ?? "",
      );
      expect(prBadge).toContain("PR #31");
      expect(getCreatedPrBody()).toContain("Closes #I8ENT2");
      expectEnterpriseTransport(requests);
    } finally {
      await page.close();
    }
  }, { timeout: 60_000 });
});
