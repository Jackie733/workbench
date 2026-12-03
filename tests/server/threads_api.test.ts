import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { initProject, listRequirements } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const runningServers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;

beforeEach(() => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thr-srv-hub-"));
  tempDirs.push(hubDir);
  process.env.WORKBENCH_HUB_DIR = hubDir;
});

afterEach(() => {
  while (runningServers.length > 0) {
    runningServers.pop()!.stop();
  }
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thr-srv-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const ready = true;\n");
  execFileSync("git", ["add", "index.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return fs.realpathSync(dir);
}

async function apiJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const resp = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await resp.json()) as Record<string, unknown>;
  return { status: resp.status, body };
}

describe("server/project_api threads endpoints", () => {
  test("full REST lifecycle for project threads, messages, trace, cancel, single/batch action apply + startDesign, dismiss, and WS broadcasts", async () => {
    const repo = initGitRepo();
    await initProject(repo, {
      name: "ThreadsAPI",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    registerHubProject(repo, { name: "ThreadsAPI", activate: true });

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
        if (ctx.action === "design") {
          return {
            command: process.execPath,
            args: ["-e", "console.log('mock design complete');"],
            displayCommand: "mock-design",
          };
        }
        if (ctx.prompt.includes("HANG_FOR_CANCEL")) {
          return {
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000);"],
            displayCommand: "mock-hang",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-api",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"建议拆出三个需求：\\n\\n\`\`\`workbench-actions\\n[{\\"kind\\":\\"create_requirement\\",\\"payload\\":{\\"title\\":\\"子需求 1\\",\\"spec\\":\\"目标 1\\"}},{\\"kind\\":\\"create_requirement\\",\\"payload\\":{\\"title\\":\\"子需求 2\\",\\"spec\\":\\"目标 2\\"}},{\\"kind\\":\\"create_requirement\\",\\"payload\\":{\\"title\\":\\"子需求 3\\",\\"spec\\":\\"目标 3\\"}}]\\n\`\`\`"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-api",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-thread-api",
        };
      },
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    runningServers.push(server);

    const uiEvents: Array<Record<string, unknown>> = [];
    const uiWs = new WebSocket(`${server.url.replace("http", "ws")}/ws?role=ui`);
    await new Promise<void>((resolve) => uiWs.addEventListener("open", () => resolve()));
    uiWs.addEventListener("message", (ev) => uiEvents.push(JSON.parse(String(ev.data)) as Record<string, unknown>));

    try {
      const emptyList = await apiJson(`${server.url}/api/project/threads`);
      expect(emptyList.status).toBe(200);
      expect(emptyList.body.threads).toEqual([]);

      const created = await apiJson(`${server.url}/api/project/threads`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      expect(created.status).toBe(201);
      const thr = created.body.thread as { id: string; revision: number };
      expect(thr.id).toMatch(/^thr-/);

      // Invalid ID rejected with 400
      const badGet = await apiJson(`${server.url}/api/project/threads/REQ-001`);
      expect(badGet.status).toBe(400);

      // Send message -> runs agent, emits WS events, parses 3 actions
      const msgRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: "请拆分这个想法" }),
      });
      expect(msgRes.status).toBe(201);
      const runId = (msgRes.body.run as { id: string }).id;

      type LoadedThread = {
        id: string;
        title: string;
        revision: number;
        messages: Array<{ id: string; actor: string; actions?: Array<{ id: string; kind: string; status: string }> }>;
      };
      let loadedThread: LoadedThread | null = null;
      for (let i = 0; i < 100; i++) {
        const res = await apiJson(`${server.url}/api/project/threads/${thr.id}`);
        const candidate = res.body.thread as LoadedThread | undefined;
        if (candidate && candidate.messages.length >= 2) {
          loadedThread = candidate;
          break;
        }
        await delay(25);
      }
      expect(loadedThread).not.toBeNull();
      expect(loadedThread!.title).toBe("请拆分这个想法");
      const agentMsg = loadedThread!.messages[1]!;
      expect(agentMsg.actions).toHaveLength(3);

      // Trace endpoint returns persisted events
      const traceRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/runs/${runId}/trace`);
      expect(traceRes.status).toBe(200);
      expect(traceRes.body.hasTrace).toBe(true);

      // Single apply with startDesign: true on first create_requirement
      const [act1, act2, act3] = agentMsg.actions!;
      const apply1 = await apiJson(`${server.url}/api/project/threads/${thr.id}/actions/${act1!.id}/apply`, {
        method: "POST",
        body: JSON.stringify({
          messageId: agentMsg.id,
          startDesign: true,
          payload: { title: "微调后子需求 1", spec: "微调后目标 1" },
        }),
      });
      expect(apply1.status).toBe(200);
      expect((apply1.body.action as { status: string; result?: { requirementId?: string } }).status).toBe("applied");
      expect((apply1.body.action as { result?: { requirementId?: string } }).result?.requirementId).toBe("REQ-001");
      expect((apply1.body.designRun as { action?: string } | undefined)?.action).toBe("design");

      // Wait for design run to completely finish (including finalize & WS event)
      for (let i = 0; i < 150; i++) {
        if (uiEvents.some((e) => e.type === "agent.run.finished" && e.requirementId === "REQ-001")) break;
        await delay(20);
      }

      // Batch apply remaining create_requirement and dismiss act3!
      const batchRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/actions/apply-batch`, {
        method: "POST",
        body: JSON.stringify({
          messageId: agentMsg.id,
          items: [{ actionId: act2!.id }],
        }),
      });
      expect(batchRes.status).toBe(200);
      const batchResults = batchRes.body.results as Array<{ ok: boolean }>;
      expect(batchResults).toHaveLength(1);
      expect(batchResults[0]!.ok).toBe(true);
      expect(new Set(listRequirements(repo).map((r) => r.id))).toEqual(new Set(["REQ-001", "REQ-002"]));

      // Dismiss act3
      const dismissRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/actions/${act3!.id}/dismiss`, {
        method: "POST",
        body: JSON.stringify({ messageId: agentMsg.id }),
      });
      expect(dismissRes.status).toBe(200);

      // Patch rename & CAS conflict
      const fetched = await apiJson(`${server.url}/api/project/threads/${thr.id}`);
      const rev = (fetched.body.thread as { revision: number }).revision;
      const renamed = await apiJson(`${server.url}/api/project/threads/${thr.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "重命名话题", expectedRevision: rev }),
      });
      expect(renamed.status).toBe(200);
      const conflict = await apiJson(`${server.url}/api/project/threads/${thr.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "过期", expectedRevision: rev }),
      });
      expect(conflict.status).toBe(409);

      // Start hanging thread run -> verify DELETE returns 409 -> cancel -> verify DELETE succeeds
      const hangRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: "HANG_FOR_CANCEL" }),
      });
      expect(hangRes.status).toBe(201);
      const hangRunId = (hangRes.body.run as { id: string }).id;

      const delWhileRunning = await apiJson(`${server.url}/api/project/threads/${thr.id}`, { method: "DELETE" });
      expect(delWhileRunning.status).toBe(409);

      const cancelRes = await apiJson(`${server.url}/api/project/threads/${thr.id}/runs/${hangRunId}/cancel`, {
        method: "POST",
      });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.cancelled).toBe(true);

      for (let i = 0; i < 150; i++) {
        if (uiEvents.some((e) => e.type === "agent.run.finished" && e.runId === hangRunId)) break;
        await delay(20);
      }

      const delAfterCancel = await apiJson(`${server.url}/api/project/threads/${thr.id}`, { method: "DELETE" });
      expect(delAfterCancel.status).toBe(200);
      expect(uiEvents.some((e) => e.type === "workbench.updated" && e.reason === "thread.action_applied")).toBe(true);
    } finally {
      uiWs.close();
    }
  });

  test("thread message attachments: upload -> only-attachment send -> safe serve, malicious rejection, semantic isolation, and delete cleanup", async () => {
    const repo = initGitRepo();
    await initProject(repo, {
      name: "ThreadAttachmentAPI",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    registerHubProject(repo, { name: "ThreadAttachmentAPI", activate: true });

    const reply = [
      "已阅读附件。",
      "",
      "```workbench-actions",
      '[{"kind":"create_requirement","payload":{"title":"附件隔离需求","spec":"不得复制会话附件"}}]',
      "```",
    ].join("\n");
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
        if (ctx.action !== "ask") {
          return { command: process.execPath, args: ["-e", "console.log('ok');"], displayCommand: "mock-noop" };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-att",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(reply)}}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-att",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-attachment-api",
        };
      },
    });
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    runningServers.push(server);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const logBytes = Buffer.from("ERROR keepalive\n");
    const form = new FormData();
    form.append("files", new File([Uint8Array.from(pngBytes)], "paste-shot.png", { type: "image/png" }));
    form.append("files", new File([Uint8Array.from(logBytes)], "run.log", { type: "text/plain" }));
    const uploadRes = await fetch(`${server.url}/api/uploads`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { attachments: Array<{ id: string; mimeType: string }> };
    expect(uploaded.attachments).toHaveLength(2);
    const [png, log] = uploaded.attachments;

    const created = await apiJson(`${server.url}/api/project/threads`, { method: "POST", body: JSON.stringify({}) });
    const threadId = (created.body.thread as { id: string }).id;

    const invalidIds = await apiJson(`${server.url}/api/project/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "bad", attachmentIds: "not-array" }),
    });
    expect(invalidIds.status).toBe(400);

    const emptySend = await apiJson(`${server.url}/api/project/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "" }),
    });
    expect(emptySend.status).toBe(400);

    const missingAtt = await apiJson(`${server.url}/api/project/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "", attachmentIds: ["ATT-not-exist"] }),
    });
    expect(missingAtt.status).toBe(404);

    const send = await apiJson(`${server.url}/api/project/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "", attachmentIds: [png!.id, log!.id] }),
    });
    expect(send.status).toBe(201);

    type LoadedMessage = {
      id: string;
      actor: string;
      message: string;
      attachments?: Array<{ id: string; name: string }>;
      actions?: Array<{ id: string; kind: string }>;
    };
    let human: LoadedMessage | undefined;
    let loaded: { title: string; messages: LoadedMessage[] } | undefined;
    for (let i = 0; i < 120; i += 1) {
      const res = await apiJson(`${server.url}/api/project/threads/${threadId}`);
      const candidate = res.body.thread as { title: string; messages: LoadedMessage[] };
      human = candidate.messages.find((m) => m.actor === "human");
      if (human && candidate.messages.some((m) => m.actor === "agent")) {
        loaded = candidate;
        break;
      }
      await delay(25);
    }
    expect(human?.message).toBe("");
    expect(human?.attachments).toHaveLength(2);
    expect(loaded?.title).toBe("paste-shot.png 等 2 个附件");

    const imgRes = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/${png!.id}`,
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("content-disposition")).toContain("inline");
    expect(imgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(imgRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(pngBytes)).toBe(true);

    const logRes = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/${log!.id}`,
    );
    expect(logRes.status).toBe(200);
    expect(logRes.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await logRes.arrayBuffer()).equals(logBytes)).toBe(true);

    // 符号链接附件被拒绝读取，且不会跟随到项目外文件。
    const pngDiskPath = path.join(
      repo,
      ".workbench",
      "threads",
      threadId,
      "attachments",
      human!.id,
      `${png!.id}.png`,
    );
    const outsidePath = path.join(repo, "outside-secret.png");
    fs.renameSync(pngDiskPath, outsidePath);
    fs.symlinkSync(outsidePath, pngDiskPath);
    const symlinkRes = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/${png!.id}`,
    );
    expect([400, 404]).toContain(symlinkRes.status);
    fs.rmSync(pngDiskPath, { force: true });
    fs.renameSync(outsidePath, pngDiskPath);

    const missingRes = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/ATT-nope`,
    );
    expect(missingRes.status).toBe(404);
    const traversalMsg = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/..%2F..%2Fetc/attachments/${png!.id}`,
    );
    expect([400, 404]).toContain(traversalMsg.status);
    const traversalAtt = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/..%2F..%2Fetc%2Fpasswd`,
    );
    expect([400, 404]).toContain(traversalAtt.status);

    // 操作卡片转需求不复制会话附件。
    const actionId = loaded?.messages.find((m) => m.actor === "agent")?.actions?.[0]?.id;
    expect(actionId).toBeTruthy();
    const applied = await apiJson(`${server.url}/api/project/threads/${threadId}/actions/${actionId}/apply`, {
      method: "POST",
      body: JSON.stringify({ messageId: loaded!.messages.find((m) => m.actor === "agent")!.id }),
    });
    expect(applied.status).toBe(200);
    const reqList = listRequirements(repo);
    expect(reqList.map((r) => r.id)).toContain("REQ-001");
    const reqRes = await apiJson(`${server.url}/api/requirements/REQ-001`);
    const reqDetail = reqRes.body.detail as { state: { attachments?: unknown[] } };
    expect(reqDetail.state.attachments).toBeUndefined();
    const threadRes = await apiJson(`${server.url}/api/project/threads/${threadId}`);
    const threadAfterApply = threadRes.body.thread as { messages: LoadedMessage[] };
    expect(threadAfterApply.messages.find((m) => m.id === human!.id)?.attachments).toHaveLength(2);

    const attRoot = path.join(repo, ".workbench", "threads", threadId, "attachments");
    expect(fs.existsSync(attRoot)).toBe(true);
    const del = await apiJson(`${server.url}/api/project/threads/${threadId}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(fs.existsSync(attRoot)).toBe(false);
    const afterDelete = await fetch(
      `${server.url}/api/project/threads/${threadId}/messages/${human!.id}/attachments/${png!.id}`,
    );
    expect(afterDelete.status).toBe(404);
  });

  test("returns 400 for non-object payload, aligns batch startDesign after filtering invalid items, and enforces cancel thread ownership", async () => {
    const repo = initGitRepo();
    await initProject(repo, {
      name: "ThreadsEdgeAPI",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    registerHubProject(repo, { name: "ThreadsEdgeAPI", activate: true });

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
        if (ctx.action === "design") {
          return {
            command: process.execPath,
            args: ["-e", "console.log('mock design complete');"],
            displayCommand: "mock-design",
          };
        }
        if (ctx.prompt.includes("HOLD_OWNERSHIP")) {
          return {
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000);"],
            displayCommand: "mock-hang",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-edge",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"卡片列表\\n\\n\`\`\`workbench-actions\\n[{\\"kind\\":\\"create_requirement\\",\\"payload\\":{\\"title\\":\\"目标需求\\",\\"spec\\":\\"目标规格\\"}}]\\n\`\`\`"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-edge",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-edge",
        };
      },
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: true, executor });
    runningServers.push(server);

    const thr1Res = await apiJson(`${server.url}/api/project/threads`, { method: "POST", body: JSON.stringify({}) });
    const thr2Res = await apiJson(`${server.url}/api/project/threads`, { method: "POST", body: JSON.stringify({}) });
    const thr1Id = (thr1Res.body.thread as { id: string }).id;
    const thr2Id = (thr2Res.body.thread as { id: string }).id;

    await apiJson(`${server.url}/api/project/threads/${thr1Id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "生成卡片" }),
    });

    let msgId = "";
    let actionId = "";
    for (let i = 0; i < 100; i++) {
      const res = await apiJson(`${server.url}/api/project/threads/${thr1Id}`);
      const msgs = (res.body.thread as { messages: Array<{ id: string; actor: string; actions?: Array<{ id: string }> }> }).messages;
      const agentMsg = msgs.find((m) => m.actor === "agent");
      if (agentMsg?.actions?.[0]) {
        msgId = agentMsg.id;
        actionId = agentMsg.actions[0].id;
        break;
      }
      await delay(20);
    }
    expect(actionId).toBeTruthy();

    // Non-object payload returns 400 invalid_input (not 500 corrupt_record)
    const badPayloadRes = await apiJson(`${server.url}/api/project/threads/${thr1Id}/actions/${actionId}/apply`, {
      method: "POST",
      body: JSON.stringify({ messageId: msgId, payload: "not-an-object" }),
    });
    expect(badPayloadRes.status).toBe(400);
    expect((badPayloadRes.body.error as { code: string }).code).toBe("invalid_input");

    // Batch apply with a malformed item preceding the valid item with startDesign: true
    const batchRes = await apiJson(`${server.url}/api/project/threads/${thr1Id}/actions/apply-batch`, {
      method: "POST",
      body: JSON.stringify({
        messageId: msgId,
        items: [{ invalid: true }, { actionId, startDesign: true }],
      }),
    });
    expect(batchRes.status).toBe(200);
    const batchResults = batchRes.body.results as Array<{ ok: boolean; designRun?: { action: string } }>;
    expect(batchResults).toHaveLength(1);
    expect(batchResults[0]!.ok).toBe(true);
    expect(batchResults[0]!.designRun?.action).toBe("design");

    for (let i = 0; i < 100; i++) {
      if (executor.getActiveRuns(repo).length === 0) break;
      await delay(20);
    }

    // Cancel ownership check: cancelling thr1's run via thr2's endpoint must return cancelled: false
    const holdRes = await apiJson(`${server.url}/api/project/threads/${thr1Id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "HOLD_OWNERSHIP" }),
    });
    expect(holdRes.status).toBe(201);
    const holdRunId = (holdRes.body.run as { id: string }).id;

    const wrongThreadCancel = await apiJson(`${server.url}/api/project/threads/${thr2Id}/runs/${holdRunId}/cancel`, {
      method: "POST",
    });
    expect(wrongThreadCancel.status).toBe(200);
    expect(wrongThreadCancel.body.cancelled).toBe(false);
    expect(executor.getActiveRuns(repo).some((r) => r.id === holdRunId)).toBe(true);

    const rightThreadCancel = await apiJson(`${server.url}/api/project/threads/${thr1Id}/runs/${holdRunId}/cancel`, {
      method: "POST",
    });
    expect(rightThreadCancel.status).toBe(200);
    expect(rightThreadCancel.body.cancelled).toBe(true);

    for (let i = 0; i < 100; i++) {
      if (executor.getActiveRuns(repo).length === 0) break;
      await delay(20);
    }
  });
});
