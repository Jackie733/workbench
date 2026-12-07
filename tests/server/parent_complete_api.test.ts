import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pendingDeliverySettlement } from "../../src/core/completion.ts";
import { createRequirement, getRequirement, initProject } from "../../src/core/engine.ts";
import { mutateRequirement } from "../../src/core/store.ts";
import { WorkbenchError } from "../../src/core/errors.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createProjectApiHandler, httpStatusForError } from "../../src/server/project_api.ts";

const dirs: string[] = [];
const previousHubDir = process.env.WORKBENCH_HUB_DIR;

beforeEach(() => {
  process.env.WORKBENCH_HUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-parent-complete-hub-"));
});

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  if (previousHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = previousHubDir;
});

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-parent-complete-api-"));
  dirs.push(dir);
  return dir;
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitProject(dir: string): void {
  git(dir, "init");
  git(dir, "config", "user.name", "Workbench Test");
  git(dir, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const ok = true;\n");
  git(dir, "add", "app.ts");
  git(dir, "commit", "-m", "initial commit");
}

async function markChildComplete(root: string, id: string): Promise<void> {
  const state = getRequirement(root, id).state;
  const acceptedAt = Date.now();
  await mutateRequirement(root, id, state.revision, ({ state }) => ({
    state: {
      ...state,
      stage: "done",
      acceptance: {
        acceptedAt,
        specHash: state.specHash,
        codeSnapshotHash: sha(`child-${id}`),
        verificationIds: [],
      },
      deliverySettlement: {
        ...pendingDeliverySettlement(acceptedAt),
        mode: "local",
        targetBranch: "main",
        landedCommit: sha(`landed-${id}`).slice(0, 40),
        landedAt: acceptedAt + 1,
      },
    },
  }));
}

async function setupParent(root: string, childCount = 1): Promise<string> {
  await initProject(root, { privacyMode: "local" });
  const parent = await createRequirement(root, { goal: "父需求收口 API" });
  for (let index = 0; index < childCount; index++) {
    const child = await createRequirement(root, {
      goal: `子需求 ${index + 1}`,
      parentId: parent.state.id,
    });
    await markChildComplete(root, child.state.id);
  }
  return parent.state.id;
}

function makeHandler(events: Array<Record<string, unknown>>) {
  const executor = new HubExecutor({ initialHarnesses: [] });
  return createProjectApiHandler({
    executor,
    broadcastUi: (event) => events.push(event),
    ensureWatcherFor: () => {},
    getHubOutputLanguage: () => "zh-CN",
    reloadWebBundle: async () => ({ reloaded: false }),
  });
}

async function post(
  root: string,
  reqPath: string,
  body: unknown,
  events: Array<Record<string, unknown>>,
) {
  const api = makeHandler(events);
  const url = new URL(`http://localhost${reqPath}`);
  try {
    const resp = await api(
      new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      root,
    );
    if (!resp) throw new Error("project API did not handle complete-parent");
    return resp;
  } catch (err) {
    // 与服务器边界一致：把领域错误映射为 HTTP 状态与 JSON 错误体。
    const error = err instanceof WorkbenchError ? err : null;
    const code = error?.code ?? "execution_failed";
    return new Response(
      JSON.stringify({
        error: {
          code,
          message: error?.message ?? String(err),
          ...(error?.details ? { details: error.details } : {}),
        },
      }),
      { status: httpStatusForError(code), headers: { "Content-Type": "application/json" } },
    );
  }
}

describe("POST /api/requirements/:id/complete-parent", () => {
  test("过期 expectedRevision 返回 409 且不广播", async () => {
    const root = makeTempProject();
    const parentId = await setupParent(root);
    const events: Array<Record<string, unknown>> = [];
    const revision = getRequirement(root, parentId).state.revision;

    const resp = await post(root, `/api/requirements/${parentId}/complete-parent`, {
      expectedRevision: revision - 1,
    }, events);

    expect(resp.status).toBe(409);
    const body = (await resp.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("revision_conflict");
    expect(events).toHaveLength(0);
    expect(getRequirement(root, parentId).state.stage).toBe("planning");
  });

  test("成功收口并同时广播 workbench 与 hub 更新", async () => {
    const root = makeTempProject();
    const parentId = await setupParent(root, 2);
    const events: Array<Record<string, unknown>> = [];

    const resp = await post(root, `/api/requirements/${parentId}/complete-parent`, {
      expectedRevision: getRequirement(root, parentId).state.revision,
      note: "API 收口",
    }, events);

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      detail?: { state?: { stage?: string; acceptance?: { aggregate?: unknown } }; completion?: { status?: string } };
    };
    expect(body.detail?.state?.stage).toBe("done");
    expect(body.detail?.completion?.status).toBe("complete");
    expect(body.detail?.state?.acceptance?.aggregate).toBeDefined();
    expect(getRequirement(root, parentId).completion?.status).toBe("complete");

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "workbench.updated", reason: "parent.completed", id: parentId }),
        expect.objectContaining({ type: "hub.updated", reason: "parent.completed", id: parentId }),
      ]),
    );
  });

  test("无子需求的普通需求调用返回 409 且不广播", async () => {
    const root = makeTempProject();
    await initProject(root, { privacyMode: "local" });
    const ordinary = await createRequirement(root, { goal: "普通需求不能走聚合收口" });
    const events: Array<Record<string, unknown>> = [];

    const resp = await post(root, `/api/requirements/${ordinary.state.id}/complete-parent`, {}, events);

    expect(resp.status).toBe(409);
    const body = (await resp.json()) as { error?: { code?: string; details?: { reason?: string } } };
    expect(body.error?.code).toBe("invalid_transition");
    expect(body.error?.details?.reason).toBe("no_children");
    expect(events).toHaveLength(0);
    expect(getRequirement(root, ordinary.state.id).state.stage).toBe("planning");
  });
});

describe("POST /api/requirements/:id/verify 的父需求收口总回归", () => {
  test("parent_close 会运行与必需条件并存的可选命令，并返回失败结果用于阻止收口", async () => {
    const root = makeTempProject();
    initGitProject(root);
    await initProject(root, { privacyMode: "local" });
    const parent = await createRequirement(root, {
      goal: "父需求总回归验证",
      criteria: [
        { id: "AC-1", description: "必需命令", required: true, command: "echo required-ok" },
        { id: "AC-2", description: "可选总回归命令", required: false, command: "exit 1" },
      ],
    });
    const child = await createRequirement(root, {
      goal: "已完成子需求",
      parentId: parent.state.id,
    });
    await markChildComplete(root, child.state.id);
    const events: Array<Record<string, unknown>> = [];

    // 父需求收口用途必须连同可选总回归一起运行；可选命令失败时返回失败记录。
    const closeVerify = await post(
      root,
      `/api/requirements/${parent.state.id}/verify`,
      { all: true, purpose: "parent_close" },
      events,
    );
    expect(closeVerify.status).toBe(200);
    const closeBody = (await closeVerify.json()) as {
      runs?: Array<{ passed: boolean; criterionIds: string[] }>;
    };
    const passedByCriterion = new Map(
      (closeBody.runs ?? []).map((run) => [run.criterionIds[0], run.passed]),
    );
    expect(closeBody.runs).toHaveLength(2);
    expect(passedByCriterion.get("AC-1")).toBe(true);
    expect(passedByCriterion.get("AC-2")).toBe(false);
    expect(closeBody.runs?.filter((run) => !run.passed)).toHaveLength(1);

    // 验证本身不会自动收口，父需求仍停留在原阶段，失败结果交由收口流程阻断。
    expect(getRequirement(root, parent.state.id).state.stage).toBe("planning");
  });
});
