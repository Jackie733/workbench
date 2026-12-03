import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acceptRequirement, approveDesign, initProject, propose } from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import type { GiteeApiDeps } from "../../src/core/gitee.ts";
import { runVerification } from "../../src/core/runner.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
const SERVER_ENTERPRISE_TOKEN = "token-secret-1234";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGiteeGitRepo(): { repo: string; bareRemote: string } {
  const bareRemote = makeTempDir("wb-gitee-srv-bare-");
  const repo = makeTempDir("wb-gitee-srv-repo-");
  execFileSync("git", ["init", "--bare", "--initial-branch=master"], { cwd: bareRemote, stdio: "ignore" });
  execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Gitee User"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "user@example.com"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["push", "-u", "origin", "master"], { cwd: repo, stdio: "ignore" });
  return { repo, bareRemote };
}

type MockPr = {
  id: number;
  iid: number;
  title: string;
  body: string;
  state: "opened" | "merged" | "closed";
  source_branch: string;
  target_branch: string;
  merged_at: string | null;
};

function createServerMockGiteeDeps(): {
  deps: GiteeApiDeps;
  calls: Array<{ method: string; url: string; body?: Record<string, unknown> }>;
  prs: Map<number, MockPr>;
} {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const prs = new Map<number, MockPr>();
  let nextPrIid = 21;
  let nextPrId = 2100;

  const json = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

  const fetchMock: NonNullable<GiteeApiDeps["fetch"]> = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.trim()
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ method, url, body });

    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://api.gitee.com");
    expect(url).not.toContain(SERVER_ENTERPRISE_TOKEN);
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${SERVER_ENTERPRISE_TOKEN}`);
    expect(headers.get("User-Agent")).toBe("mcp-gitee-ent workbench");

    const p = parsed.pathname;
    if (p === "/enterprises/list") {
      return json({ total_count: 1, data: [{ id: 9, path: "openstring", name: "Openstring" }] });
    }
    if (p === "/enterprises/users") {
      return json({ id: 77, login: "jackie", name: "Jackie" });
    }
    if (p === "/enterprises/9/issue_states") {
      return json({ total_count: 1, data: [{ id: 11, title: "开启", color: "#fe7300", serial: 0 }] });
    }
    if (p === "/enterprises/9/programs") {
      return json({ total_count: 1, data: [{ id: 31, name: "PC 客户端" }] });
    }
    if (p === "/enterprises/9/issues/I9NODE" && method === "GET") {
      return json({
        ident: "I9NODE",
        title: "远程 WSL2 无仓库工作项",
        description: "从企业工作项直接导入并提 PR",
        state: "open",
        issue_state_id: 11,
        issue_state: { id: 11, title: "开启" },
        issue_type: { title: "需求" },
        program_id: 31,
        labels: [{ name: "web" }],
        updated_at: "2026-11-18T12:00:00+08:00",
      });
    }
    if (p === "/enterprises/9/issues" && method === "GET") {
      const filter = parsed.searchParams;
      if (filter.get("assignee_id") !== null) expect(filter.get("assignee_id")).toBe("77");
      if (filter.get("collaborator_ids") !== null) expect(filter.get("collaborator_ids")).toBe("77");
      return json({
        total_count: 1,
        data: [{
          ident: "I9NODE",
          title: "远程 WSL2 无仓库工作项",
          body: "从企业工作项直接导入并提 PR",
          state: "open",
          issue_state_id: 11,
          issue_state: { id: 11, title: "开启" },
          issue_type: { title: "需求" },
          program_id: 31,
          labels: [{ name: "web" }],
          repository: null,
          updated_at: "2026-11-18T12:00:00+08:00",
        }],
      });
    }
    if (p === "/enterprises/9/projects") {
      expect(parsed.searchParams.get("search")).toBe("deepmdt-frontend-pc");
      return json({
        total_count: 1,
        data: [{ id: 5, path_with_namespace: "openstring/deepmdt-frontend-pc" }],
      });
    }
    if (p === "/enterprises/9/projects/5/pull_requests") {
      if (method === "POST") {
        const pr: MockPr = {
          id: nextPrId++,
          iid: nextPrIid++,
          title: String(body?.title ?? ""),
          body: String(body?.body ?? ""),
          state: "opened",
          source_branch: String(body?.source_branch ?? ""),
          target_branch: String(body?.target_branch ?? ""),
          merged_at: null,
        };
        prs.set(pr.id, pr);
        return json([pr], 201);
      }
      const state = parsed.searchParams.get("state");
      const items = [...prs.values()].filter((pr) => !state || pr.state === state);
      return json({ total_count: items.length, data: items });
    }
    const prDetail = /^\/enterprises\/9\/projects\/5\/pull_requests\/(\d+)$/.exec(p);
    if (prDetail) {
      const pr = prs.get(Number(prDetail[1]));
      if (!pr) return json({ message: "Not Found" }, 404);
      if (method === "PUT") {
        pr.title = String(body?.title ?? pr.title);
        pr.body = String(body?.body ?? pr.body);
      }
      return json(pr);
    }
    return json({ message: `Unhandled mock route: ${method} ${p}` }, 404);
  };

  return {
    calls,
    prs,
    deps: {
      enterpriseToken: SERVER_ENTERPRISE_TOKEN,
      fetch: fetchMock,
      getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
    },
  };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop();
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Gitee local Hub API", () => {
  test("imports a local work item and delivers a PR without exposing enterprise credentials", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-gitee-hub-");
    const hubRepo = makeTempDir("wb-gitee-local-");
    const { repo: remoteRepo } = makeGiteeGitRepo();
    await initProject(remoteRepo, { name: "deepmdt-frontend-pc", privacyMode: "local" });

    const { deps: giteeDeps, calls, prs } = createServerMockGiteeDeps();
    const server = await startWorkbenchServer({
      root: hubRepo,
      port: 0,
      hubMode: true,
      writeDiscovery: false,
      giteeDeps,
    });
    servers.push(server);

    // Register the local Gitee project on the Hub.
    const addResp = await fetch(`${server.url}/api/hub/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: remoteRepo, name: "deepmdt-frontend-pc" }),
    });
    expect(addResp.status).toBe(201);
    const added = (await addResp.json()) as { project: { id: string } };
    const pid = added.project.id;

    const hubStateResp = await fetch(`${server.url}/api/hub/state`);
    const hubState = (await hubStateResp.json()) as Record<string, unknown>;
    expect(hubState).not.toHaveProperty("giteeTokenConfigured");
    expect(hubState).not.toHaveProperty("giteeTokenMasked");
    expect(JSON.stringify(hubState)).not.toContain(SERVER_ENTERPRISE_TOKEN);
    expect(hubState).not.toHaveProperty("nodes");
    expect(hubState).not.toHaveProperty("activeNodeId");
    expect(hubState).not.toHaveProperty("managementWarnings");
    expect(hubState.projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pid, root: remoteRepo }),
    ]));
    for (const project of hubState.projects as Record<string, unknown>[]) {
      expect(project).not.toHaveProperty("nodeId");
      expect(project).not.toHaveProperty("nodeName");
      expect(project).not.toHaveProperty("nodeOnline");
    }

    // Check Gitee status for the local project.
    const statusResp = await fetch(`${server.url}/api/gitee/status?project=${encodeURIComponent(pid)}`);
    expect(statusResp.status).toBe(200);
    const statusJson = (await statusResp.json()) as {
      ready: boolean; account: string; enterprise: string; tokenConfigured: boolean;
    };
    expect(statusJson.ready).toBe(true);
    expect(statusJson.account).toBe("jackie");
    expect(statusJson.enterprise).toBe("openstring");
    expect(statusJson.tokenConfigured).toBe(true);

    // List assigned Gitee issues (contains an unlinked repository: null issue).
    const listResp = await fetch(
      `${server.url}/api/gitee/issues?project=${encodeURIComponent(pid)}&filter=assigned&state=active`,
    );
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as {
      account: string;
      items: Array<{ ident: string; importedRequirementId: string | null }>;
    };
    expect(listJson.account).toBe("jackie");
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]?.ident).toBe("I9NODE");
    expect(listJson.items[0]?.importedRequirementId).toBeNull();

    // Import options come from enterprise metadata.
    const optionsResp = await fetch(`${server.url}/api/gitee/import-options?project=${encodeURIComponent(pid)}`);
    expect(optionsResp.status).toBe(200);
    expect(await optionsResp.json()).toMatchObject({
      enterpriseEnabled: true,
      states: [expect.objectContaining({ id: 11, name: "开启" })],
      programs: [expect.objectContaining({ id: 31, name: "PC 客户端" })],
    });

    // Import the unlinked Gitee work item into the local project.
    const importResp = await fetch(`${server.url}/api/requirements/import-issue?project=${encodeURIComponent(pid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "gitee",
        giteeIssue: listJson.items[0],
        dispatchAgent: false,
      }),
    });
    expect(importResp.status).toBe(201);
    const imported = (await importResp.json()) as {
      alreadyExisted: boolean;
      detail: { state: { id: string; github?: { provider?: string; issue?: { number: string } } } };
    };
    expect(imported.alreadyExisted).toBe(false);
    expect(imported.detail.state.id).toBe("REQ-001");
    expect(imported.detail.state.github?.provider).toBe("gitee");
    expect(imported.detail.state.github?.issue?.number).toBe("I9NODE");

    // Re-listing marks I9NODE as already imported, and re-importing returns alreadyExisted=true.
    const listAgain = (await (await fetch(`${server.url}/api/gitee/issues?project=${encodeURIComponent(pid)}`)).json()) as {
      items: Array<{ ident: string; importedRequirementId: string | null }>;
    };
    expect(listAgain.items[0]?.importedRequirementId).toBe("REQ-001");

    // Collaborator queries are valid with the server-side enterprise token.
    const collaboratorResp = await fetch(
      `${server.url}/api/gitee/issues?project=${encodeURIComponent(pid)}&filter=collaborator&state=all`,
    );
    expect(collaboratorResp.status).toBe(200);
    const collaboratorJson = (await collaboratorResp.json()) as {
      account: string;
      items: Array<{ ident: string; importedRequirementId: string | null }>;
    };
    expect(collaboratorJson.account).toBe("jackie");
    expect(collaboratorJson.items[0]?.ident).toBe("I9NODE");
    expect(collaboratorJson.items[0]?.importedRequirementId).toBe("REQ-001");
    expect(
      calls.some((call) => {
        if (!call.url.includes("/enterprises/9/issues")) return false;
        return new URL(call.url).searchParams.get("collaborator_ids") === "77";
      }),
    ).toBe(true);

    const dupImportResp = await fetch(`${server.url}/api/requirements/import-issue?project=${encodeURIComponent(pid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "gitee", giteeIssue: listJson.items[0] }),
    });
    expect(dupImportResp.status).toBe(200);
    expect(((await dupImportResp.json()) as { alreadyExisted: boolean }).alreadyExisted).toBe(true);

    // Complete design -> verify -> accept -> deliver PR.
    await propose(remoteRepo, "REQ-001", {
      designMarkdown: "# Plan",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
      actor: "agent",
    });
    const baseSnap = await observeGitSnapshot(remoteRepo);
    await approveDesign(remoteRepo, "REQ-001", { baseline: baseSnap });
    fs.writeFileSync(path.join(remoteRepo, "index.ts"), "export const x = 2;\n");
    await runVerification(remoteRepo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(remoteRepo);

    const accResp = await fetch(`${server.url}/api/requirements/REQ-001/accept?project=${encodeURIComponent(pid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentCodeSnapshotHash: accSnap!.fingerprint }),
    });
    expect(accResp.status).toBe(200);

    const deliverResp = await fetch(`${server.url}/api/requirements/REQ-001/deliver?project=${encodeURIComponent(pid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: ["index.ts"],
        commitMessage: "feat(req-001): implement I9NODE",
        createPr: true,
        baseBranch: "master",
      }),
    });
    const deliverText = await deliverResp.text();
    expect(deliverResp.status, deliverText).toBe(200);
    const deliverJson = JSON.parse(deliverText) as {
      pr?: { number: number; providerId?: number; url: string };
    };
    expect(deliverJson.pr?.number).toBe(21);
    expect(deliverJson.pr?.providerId).toBe(2100);
    expect(deliverJson.pr?.url).toBe("https://gitee.com/openstring/deepmdt-frontend-pc/pulls/21");
    expect(prs.get(2100)?.body).toContain("Closes #I9NODE");

    // Sync PR merged state and ensure issue state/comments were never touched.
    prs.get(2100)!.state = "merged";
    prs.get(2100)!.merged_at = "2026-11-18T13:00:00+08:00";
    const syncResp = await fetch(`${server.url}/api/requirements/REQ-001/github/pr-sync?project=${encodeURIComponent(pid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(syncResp.status).toBe(200);
    const syncJson = (await syncResp.json()) as {
      pr: { state: string; providerId?: number };
      detail: { state: { github?: { issue?: { state: string } } } };
    };
    expect(syncJson.pr.state).toBe("merged");
    expect(syncJson.pr.providerId).toBe(2100);
    expect(syncJson.detail.state.github?.issue?.state).toBe("open");

    const issueMutations = calls.filter(
      (call) => (call.method === "POST" || call.method === "PUT" || call.method === "PATCH") &&
        new URL(call.url).pathname.includes("/issues"),
    );
    expect(issueMutations).toHaveLength(0);
    for (const call of calls) {
      expect(call.url.startsWith("https://api.gitee.com/enterprises/")).toBe(true);
      expect(call.url).not.toContain("/api/v5/");
      expect(call.url).not.toContain(SERVER_ENTERPRISE_TOKEN);
    }
  }, 20_000);

  test("rejects collaborator queries without a server token and disables enterprise options", async () => {
    const { repo } = makeGiteeGitRepo();
    await initProject(repo, { name: "Gitee without token", privacyMode: "local" });
    let fetches = 0;
    const server = await startWorkbenchServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      giteeDeps: {
        enterpriseToken: null,
        fetch: async () => {
          fetches++;
          throw new Error("No enterprise request may be issued without a token");
        },
        getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
        resolveDefaultBaseBranch: async () => "master",
      },
    });
    servers.push(server);

    const issuesResp = await fetch(`${server.url}/api/gitee/issues?filter=collaborator&state=all`);
    expect(issuesResp.status).toBe(400);
    expect(await issuesResp.text()).toContain("gitee.errEnterpriseTokenMissing");
    expect(fetches).toBe(0);

    const optionsResp = await fetch(`${server.url}/api/gitee/import-options`);
    expect(optionsResp.status).toBe(200);
    expect(await optionsResp.json()).toEqual({ enterpriseEnabled: false, states: [], programs: [] });
    expect(fetches).toBe(0);
  });

  test("pages collaborator queries and imports authoritative detail with enterprise facets", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-gitee-enterprise-hub-");
    const { repo } = makeGiteeGitRepo();
    await initProject(repo, { name: "Gitee enterprise filters", privacyMode: "local" });
    const enterpriseCalls: URL[] = [];
    const enterpriseToken = "enterprise-secret-5678";
    let denyEnterprise = false;
    const giteeDeps: GiteeApiDeps = {
      enterpriseToken,
      getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
      fetch: async (url, init) => {
        const u = new URL(url);
        enterpriseCalls.push(u);
        expect(u.origin).toBe("https://api.gitee.com");
        expect(url).not.toContain(enterpriseToken);
        expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${enterpriseToken}`);
        const json = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
        if (denyEnterprise) return json({ message: "Access denied" }, 401);
        if (u.pathname === "/enterprises/users") return json({ id: 77, login: "enterprise-user", name: "协作用户" });
        if (u.pathname === "/enterprises/list") {
          return json({ total_count: 1, data: [{ id: 9, path: "openstring", name: "企业" }] });
        }
        if (u.pathname === "/enterprises/9/issue_states") {
          return json({
            total_count: 2,
            data: [
              { id: 11, title: "待办的", color: "#fe7300", serial: 0 },
              { id: 22, title: "待测试", color: "#febc08", serial: 1 },
            ],
          });
        }
        if (u.pathname === "/enterprises/9/programs") {
          return json({
            total_count: 2,
            data: [{ id: 31, name: "DeepMDT" }, { id: 33, name: "暂无工作项的项目" }],
          });
        }
        if (u.pathname === "/enterprises/9/issues/I9COL") {
          return json({
            ident: "I9COL",
            title: "协作工作项",
            description: "完整描述不能被列表摘要替代",
            state: "open",
            issue_state_id: 11,
            issue_state: { id: 11, title: "待办的" },
            program_id: 31,
            repository: null,
            updated_at: "2026-12-03T01:00:00Z",
          });
        }
        if (u.pathname === "/enterprises/9/issues") {
          const page = Number(u.searchParams.get("page") ?? "1");
          const data = page <= 2 ? [{
            id: page,
            ident: page === 1 ? "I9COL" : "I9COL2",
            title: "协作工作项",
            state: "open",
            issue_state_id: 11,
            program_id: 31,
            issue_state: { id: 11, title: "待办的" },
            issue_type: { title: "需求" },
            collaborators: [{ id: 77, login: "enterprise-user" }],
            assignee: { id: 99, login: "someone-else" },
            labels: [],
            updated_at: "2026-12-03T01:00:00Z",
          }] : [];
          return json({ total_count: 2, data });
        }
        return json({ message: "Not Found" }, 404);
      },
    };
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, giteeDeps });
    servers.push(server);

    const optionsResp = await fetch(`${server.url}/api/gitee/import-options`);
    expect(optionsResp.status).toBe(200);
    const options = (await optionsResp.json()) as {
      enterpriseEnabled: boolean;
      states: Array<{ name: string; color?: string }>;
      programs: Array<{ name: string }>;
    };
    expect(options.enterpriseEnabled).toBe(true);
    expect(options.states).toContainEqual(expect.objectContaining({ name: "待测试", color: "#febc08" }));
    expect(options.programs).toContainEqual(expect.objectContaining({ name: "暂无工作项的项目" }));

    const query = "filter=collaborator&state=all&stateIds=11&programIds=31&perPage=1";
    const firstResp = await fetch(`${server.url}/api/gitee/issues?${query}`);
    expect(firstResp.status).toBe(200);
    const first = (await firstResp.json()) as {
      account: string;
      items: Array<{ ident: string; bodyLoaded: boolean; importedRequirementId: string | null }>;
      page: number;
      perPage: number;
      totalCount: number;
      hasMore: boolean;
    };
    expect(first.account).toBe("enterprise-user");
    expect(first.items[0]).toMatchObject({ ident: "I9COL", bodyLoaded: false, importedRequirementId: null });
    expect(first).toMatchObject({ page: 1, perPage: 1, totalCount: 2, hasMore: true });
    const issueRequest = enterpriseCalls.find((u) => u.pathname === "/enterprises/9/issues")!;
    expect(issueRequest.searchParams.get("collaborator_ids")).toBe("77");
    expect(issueRequest.searchParams.has("assignee_id")).toBe(false);
    expect(issueRequest.searchParams.has("author_id")).toBe(false);
    expect(issueRequest.searchParams.get("issue_state_ids")).toBe("11");
    expect(issueRequest.searchParams.get("program_id")).toBe("31");
    const secondResp = await fetch(`${server.url}/api/gitee/issues?${query}&page=2`);
    expect(secondResp.status).toBe(200);
    const second = (await secondResp.json()) as {
      page: number;
      hasMore: boolean;
      items: Array<{ ident: string }>;
    };
    expect(second.page).toBe(2);
    expect(second.hasMore).toBe(false);
    expect(second.items[0]?.ident).toBe("I9COL2");

    for (const invalid of ["stateIds=-1", "stateIds=NaN", "stateIds=", "programIds=1.5", "page=0", "perPage=101"]) {
      const response = await fetch(`${server.url}/api/gitee/issues?${invalid}`);
      expect(response.status).toBe(400);
    }
    const unassignedResp = await fetch(`${server.url}/api/gitee/issues?state=all&programIds=0`);
    expect(unassignedResp.status).toBe(200);
    expect(enterpriseCalls.some((u) => u.searchParams.get("program_id") === "0")).toBe(true);

    const importResp = await fetch(`${server.url}/api/requirements/import-issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "gitee", issueRef: "I9COL", enterprise: "openstring", dispatchAgent: false }),
    });
    expect(importResp.status).toBe(201);
    const imported = (await importResp.json()) as { detail: { specMarkdown: string } };
    expect(imported.detail.specMarkdown).toContain("完整描述不能被列表摘要替代");
    expect(
      enterpriseCalls.some((u) =>
        u.pathname === "/enterprises/9/issues/I9COL" && u.searchParams.get("qt") === "ident",
      ),
    ).toBe(true);
    const listedAgain = (await (await fetch(`${server.url}/api/gitee/issues?${query}`)).json()) as {
      items: Array<{ importedRequirementId: string | null }>;
    };
    expect(listedAgain.items[0]?.importedRequirementId).toBe("REQ-001");

    denyEnterprise = true;
    const denied = await fetch(`${server.url}/api/gitee/issues?${query}`);
    expect(denied.ok).toBe(false);
    const errorText = await denied.text();
    expect(errorText).not.toContain(enterpriseToken);
    expect(
      enterpriseCalls.some((u) => u.pathname.includes("/api/v5/") || u.pathname === "/api/v5/user/issues"),
    ).toBe(false);
  }, 20_000);
});
