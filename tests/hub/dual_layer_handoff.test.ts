import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  addDiscussion,
  approveDesign,
  createRequirement,
  getRequirement,
  initProject,
  propose,
  reserveRequirementProviderDispatch,
  revisePlan,
  startAgentRunWithReservation,
  updateRequirementProviderSession,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { createProjectThread, getProjectThread } from "../../src/core/threads.ts";
import { validateProjectThread, validateRequirementState } from "../../src/core/validate.ts";
import { applyProviderSessionCursor, reserveProviderSessionCursor } from "../../src/core/validate/runs.ts";
import { evaluateApproval } from "../../src/core/validity.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeGitRepo(): string {
  const dir = makeTempDir("wb-dl-req-");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeHarness(id: HarnessInfo["id"], model: string): HarnessInfo {
  return {
    id,
    label: id,
    subscription: "Pro",
    installed: true,
    executable: id,
    models: [{ id: model, tier: "balanced", source: "detected" }],
    defaultModel: model,
    detectedAt: Date.now(),
  };
}

afterEach(() => {
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("WB-26: requirement dual-layer context handoff & dispatch fencing", () => {
  test("preserves coding native session across A -> B -> A switch with delta runs, isolates design -> implement, invalidates on revisePlan, and fences stale dispatches", async () => {
    const hubDir = makeTempDir("wb-dl-req-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "DualLayerReqRepo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "qodercn", model: "Qwen4-Max" }, fallbacks: [] },
        sotaLead: { primary: { harness: "codex", model: "gpt-6.2-astra" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-6.2-astra" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, {
      title: "双层需求交接",
      goal: "验证需求编码阶段跨模型切换与安全隔离",
    });

    const seen: Array<{ action: string; harness: string; model: string; nativeSessionId?: string; prompt: string }> = [];
    let qwenCodingSeq = 0;

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("qodercn", "Qwen4-Max"),
        makeHarness("codex", "gpt-6.2-astra"),
      ],
      commandBuilder: (target, ctx) => {
        seen.push({
          action: ctx.action,
          harness: target.harness,
          model: target.model,
          nativeSessionId: ctx.nativeSessionId,
          prompt: ctx.prompt,
        });
        if (ctx.action === "design") {
          const designPath = path.join(repo, ".workbench/items/REQ-001/design.md");
          const md = [
            "# 方案",
            "",
            "## 人类速览",
            "- 方案要点",
            "",
            "```workbench-criteria",
            '[{"id":"AC-1","description":"ok","required":true,"command":"echo ok"}]',
            "```",
          ].join("\n");
          return {
            command: process.execPath,
            args: [
              "-e",
              [
                `require("node:fs").writeFileSync(${JSON.stringify(designPath)}, ${JSON.stringify(md)});`,
                `console.log("session_id: S-DESIGN-Q");`,
              ].join(""),
            ],
            displayCommand: "mock-design",
          };
        }
        const sid =
          target.harness === "qodercn"
            ? ctx.nativeSessionId ?? `S-QWEN-00${++qwenCodingSeq}`
            : ctx.nativeSessionId ?? "S-CODEX-001";
        return {
          command: process.execPath,
          args: [
            "-e",
            `console.log("session_id: " + ${JSON.stringify(sid)}); console.log("done");`,
          ],
          displayCommand: `mock-${ctx.action}-${target.harness}`,
        };
      },
    });

    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
      throw new Error("Timed out waiting for executor idle");
    };

    // 1. Design on qodercn emits S-DESIGN-Q -> approve -> first implement MUST NOT reuse S-DESIGN-Q!
    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "design", harness: "qodercn", model: "Qwen4-Max" });
    await waitIdle();
    const snap1 = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: snap1 });

    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement", harness: "qodercn", model: "Qwen4-Max" });
    await waitIdle();
    expect(seen[1]!.action).toBe("implement");
    expect(seen[1]!.nativeSessionId).toBeUndefined();
    expect(getRequirement(repo, "REQ-001").state.providerSessions?.["coding::qodercn::Qwen4-Max"]?.sessionId).toBe("S-QWEN-001");

    // 2. Switch coding to codex (S-CODEX-001)
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "codex",
      model: "gpt-6.2-astra",
      message: "请 Codex 排查边界",
    });
    await waitIdle();
    expect(seen[2]!.nativeSessionId).toBeUndefined();

    // 3. Switch coding back to qodercn -> resumes S-QWEN-001 with native_resume & includes codex delta!
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "qodercn",
      model: "Qwen4-Max",
      message: "切回 Qwen 收尾",
    });
    await waitIdle();
    expect(seen[3]!.nativeSessionId).toBe("S-QWEN-001");
    expect(seen[3]!.prompt).toContain("自你上次运行以来的跨模型执行增量");
    expect(seen[3]!.prompt).toContain("[fix] codex/gpt-6.2-astra");
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.at(-1)?.handoffMode).toBe("native_resume");

    // 4. revisePlan + re-approve MUST invalidate pre-revisePlan coding cursors
    await revisePlan(repo, "REQ-001", { reason: "调整接口契约" });
    await propose(repo, "REQ-001", {
      designMarkdown: "# 方案 v2\n\n## 人类速览\n- 新版",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    const snap2 = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: snap2 });

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "Qwen4-Max",
    });
    await waitIdle();
    expect(seen[4]!.nativeSessionId).toBeUndefined();
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.at(-1)?.handoffMode).toBe("fresh_handoff");
    expect(getRequirement(repo, "REQ-001").state.providerSessions?.["coding::qodercn::Qwen4-Max"]?.sessionId).toBe("S-QWEN-002");

    // 5. Requirement dispatch fencing rejects stale dispatchSeq writes
    const r1 = await reserveRequirementProviderDispatch(repo, "REQ-001", "coding::qodercn::Qwen4-Max", { harness: "qodercn", model: "Qwen4-Max" }, "RUN-REQ-1");
    const r2 = await reserveRequirementProviderDispatch(repo, "REQ-001", "coding::qodercn::Qwen4-Max", { harness: "qodercn", model: "Qwen4-Max" }, "RUN-REQ-2");
    expect(r2.dispatchSeq).toBe(r1.dispatchSeq + 1);
    const staleWrite = await updateRequirementProviderSession(repo, "REQ-001", "coding::qodercn::Qwen4-Max", {
      harness: "qodercn",
      model: "Qwen4-Max",
      sessionId: "S-STALE",
      lastSyncedAt: Date.now(),
      lastDispatchId: "RUN-REQ-1",
      dispatchSeq: r1.dispatchSeq,
      healthy: true,
    });
    expect(staleWrite.applied).toBe(false);
    expect(getRequirement(repo, "REQ-001").state.providerSessions?.["coding::qodercn::Qwen4-Max"]?.lastDispatchId).toBe("RUN-REQ-2");
  }, 30_000);

  test("validates providerSessions strictly and rejects malformed entries or prototype pollution keys", () => {
    const validThread = {
      schemaVersion: 6,
      id: "thr-abc12345",
      title: "测试",
      revision: 1,
      createdAt: 100,
      updatedAt: 100,
      relatedReqIds: [],
      messages: [],
      agentRuns: [],
      providerSessions: {
        "agy::gemini-4-argon": {
          harness: "agy",
          model: "gemini-4-argon",
          sessionId: "S-1",
          lastSyncedAt: 100,
          lastDispatchId: "RUN-1",
          dispatchSeq: 1,
          healthy: true,
        },
      },
    };
    expect(validateProjectThread(validThread).providerSessions?.["agy::gemini-4-argon"]?.sessionId).toBe("S-1");

    const pollutedReq = {
      schemaVersion: 6,
      id: "REQ-001",
      title: "测试",
      stage: "planning",
      track: "plan_first",
      tier: "standard",
      revision: 1,
      specHash: "a".repeat(64),
      designVersion: 0,
      designHash: "",
      criteria: [],
      approval: null,
      acceptance: null,
      baseline: null,
      verifications: [],
      timeline: [],
      lastFeedback: null,
      createdAt: 100,
      updatedAt: 100,
      providerSessions: Object.defineProperty({}, "__proto__", {
        value: { harness: "agy", model: "m", sessionId: "s", lastSyncedAt: 0, lastDispatchId: "R", healthy: true },
        enumerable: true,
      }),
    };
    expect(() => validateRequirementState(pollutedReq)).toThrow();

    const emptyHealthySession = {
      ...validThread,
      providerSessions: {
        "agy::gemini-4-argon": {
          harness: "agy",
          model: "gemini-4-argon",
          sessionId: "",
          lastSyncedAt: 100,
          lastDispatchId: "RUN-1",
          healthy: true,
        },
      },
    };
    expect(() => validateProjectThread(emptyHealthySession)).toThrow();
  });

  test("ask resume injects cross-model delta, overflow falls back to fresh_handoff, silent resume preserves nativeSessionId, and 32+ cursor pruning/keys stay fenced", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-dl-hub-");
    const repo = makeGitRepo();
    await initProject(repo, { name: "DualLayerEdge", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "校验 ask 增量注入、溢出降级、无回显续接与高容量游标隔离",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });

    const seen: Array<{ action: string; prompt: string; nativeSessionId?: string; harness: string; model: string }> = [];
    let emitSession = true;
    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("qodercn", "Qwen4-Max"),
        makeHarness("codex", "gpt-6.2-astra"),
      ],
      commandBuilder: (target, ctx) => {
        seen.push({
          action: ctx.action,
          prompt: ctx.prompt,
          nativeSessionId: ctx.nativeSessionId,
          harness: target.harness,
          model: target.model,
        });
        const sid = emitSession ? (target.harness === "qodercn" ? "S-ASK-QWEN" : "S-ASK-CODEX") : "";
        const script = [
          sid ? `echo 'session id: ${sid}'` : `echo 'no session header'`,
          `echo 'reply:${target.harness}'`,
        ].join("; ");
        return { command: "bash", args: ["-c", script], displayCommand: `mock-${target.harness}` };
      },
    });
    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
      throw new Error("Timed out waiting for executor idle");
    };

    // A(ask) -> B(ask) -> A(ask) where second A does NOT re-emit session id
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "qodercn",
      model: "Qwen4-Max",
      message: "第一问",
    });
    await waitIdle();

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "codex",
      model: "gpt-6.2-astra",
      message: "跨模型追问 B",
    });
    await waitIdle();

    emitSession = false;
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "qodercn",
      model: "Qwen4-Max",
      message: "切回 A 续问",
    });
    await waitIdle();

    expect(seen[2]!.nativeSessionId).toBe("S-ASK-QWEN");
    expect(seen[2]!.prompt).toContain("自你上次运行以来的跨模型执行增量");
    expect(seen[2]!.prompt).toContain("reply:codex");
    // Finished resumed run without re-emitted session ID still retains effectiveSessionId so next resume stays healthy!
    const qwenSecondRun = getRequirement(repo, "REQ-001").state.agentRuns?.at(-1);
    expect(qwenSecondRun?.nativeSessionId).toBe("S-ASK-QWEN");

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "qodercn",
      model: "Qwen4-Max",
      message: "再次由 A 继续",
    });
    await waitIdle();
    expect(seen[3]!.nativeSessionId).toBe("S-ASK-QWEN");
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.at(-1)?.handoffMode).toBe("native_resume");

    // Adding 8 discussions exceeds MAX_REQ_DELTA_DISCUSSIONS (6) -> must fall back to fresh_handoff!
    for (let i = 0; i < 8; i++) {
      await addDiscussion(repo, "REQ-001", {
        actor: "human",
        mode: "ask",
        kind: "chat",
        message: `额外讨论 #${i + 1}`,
      });
    }
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "qodercn",
      model: "Qwen4-Max",
      message: "增量溢出后提问",
    });
    await waitIdle();
    expect(seen[4]!.nativeSessionId).toBeUndefined();
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.at(-1)?.handoffMode).toBe("fresh_handoff");

    // >128 byte providerSession key + atomic startAgentRunWithReservation succeeds and validates cleanly
    const longModel = `custom/${"m".repeat(145)}`;
    const longKey = `coding::qodercn::${longModel}`;
    expect(Buffer.byteLength(longKey, "utf8")).toBeGreaterThan(128);
    const atomic = await startAgentRunWithReservation(
      repo,
      "REQ-001",
      {
        id: `RUN-LONG-${Date.now()}`,
        action: "implement",
        harness: "qodercn",
        model: longModel,
        status: "running",
        startedAt: Date.now(),
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        logPath: "runs/run-long.log",
      },
      { providerSession: { key: longKey, target: { harness: "qodercn", model: longModel } } },
    );
    expect(atomic.dispatchSeq).toBe(1);
    expect(atomic.detail.state.providerSessions?.[longKey]?.lastDispatchId).toBeTruthy();

    // 32 synced entries must NOT evict a newly reserved entry (lastSyncedAt: 0), and mismatched dispatchId on equal seq is rejected
    const baseMap: Record<string, import("../../src/core/types.ts").ProviderSessionCursor> = {};
    for (let i = 0; i < 32; i++) {
      baseMap[`coding::codex::m-${i}`] = {
        harness: "codex",
        model: `m-${i}`,
        sessionId: `S-${i}`,
        lastSyncedAt: 1000 + i,
        lastDispatchId: `RUN-${i}`,
        dispatchSeq: 1,
        healthy: true,
      };
    }
    const res = reserveProviderSessionCursor(baseMap, "coding::agy::fresh-model", { harness: "agy", model: "fresh-model" }, "RUN-NEW-LIVE");
    expect(res.nextMap["coding::agy::fresh-model"]?.lastDispatchId).toBe("RUN-NEW-LIVE");
    expect(Object.keys(res.nextMap)).toHaveLength(32);

    const mismatched = applyProviderSessionCursor(res.nextMap, "coding::agy::fresh-model", {
      harness: "agy",
      model: "fresh-model",
      sessionId: "S-STALE",
      lastSyncedAt: 9999,
      lastDispatchId: "RUN-OTHER",
      dispatchSeq: res.dispatchSeq,
      healthy: true,
    });
    expect(mismatched.applied).toBe(false);
  }, 30_000);

  test("REQ-050: in-flight steers sync to WB-26 dual-layer ledgers for threads & requirements without self-replay or approval invalidation", async () => {
    const hubDir = makeTempDir("wb-dl-steer-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "DualLayerSteerRepo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "codex", model: "gpt-steer" }, fallbacks: [] },
        sotaLead: { primary: { harness: "opencode", model: "acp-steer" }, fallbacks: [] },
        reviewer: { primary: { harness: "opencode", model: "acp-steer" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, {
      title: "双层总账 Steer 同步",
      goal: "验证 Thread 与 Requirement 运行中 Steer 落盘、跨模型 Delta 与不作废审批",
    });
    await propose(repo, "REQ-001", {
      designMarkdown: "# 方案\n\n## 人类速览\n- 验证双层总账\n",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
      actor: "agent",
    });
    const baseline = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline });
    expect(evaluateApproval(getRequirement(repo, "REQ-001").state).valid).toBe(true);

    const writeExec = (name: string, body: string) => {
      const jsPath = path.join(hubDir, `${name}.js`);
      const shPath = path.join(hubDir, name);
      fs.writeFileSync(jsPath, body, "utf8");
      fs.writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
      return shPath;
    };

    const codexReady = path.join(hubDir, "codex-ready");
    const codexWaitFlag = path.join(hubDir, "codex-wait-steer");
    const codexPromptsLog = path.join(hubDir, "codex-prompts.jsonl");
    const mockCodex = writeExec(
      "mock-codex-dl.sh",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      let activeThreadId = "thr-codex-a";
      let steered = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const reply = "CODEX_DONE" + (steered.length ? ":" + steered.join("|") : "");
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: activeThreadId, turnId: "t1", item: { id: "m1", type: "agentMessage", text: reply } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "t1", status: "completed" } } });
      };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        // 模拟 Codex 对运行内审批钩子的加载状态。
        if (msg.params?.config?.hooks) globalThis.__approvalHooks = msg.params.config.hooks;
        if (msg.method === "hooks/list") {
          const h = globalThis.__approvalHooks;
          const state = Object.values(h?.state || {})[0];
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ hooks: [{
            command: h?.PreToolUse[0].hooks[0].command, enabled: true,
            trustStatus: "trusted", currentHash: state?.trusted_hash,
          }] }] } }) + "\\n");
          return;
        }

        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {} });
        else if (msg.method === "thread/resume") {
          activeThreadId = msg.params?.threadId || "thr-codex-a";
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
        } else if (msg.method === "thread/start") {
          activeThreadId = "thr-codex-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6);
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
        } else if (msg.method === "turn/start") {
          const prompt = msg.params?.input?.[0]?.text || "";
          fs.appendFileSync(${JSON.stringify(codexPromptsLog)}, JSON.stringify({ threadId: activeThreadId, prompt }) + "\\n");
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1" } } });
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: activeThreadId, turn: { id: "t1" } } });
          fs.writeFileSync(${JSON.stringify(codexReady)}, "1");
          if (!fs.existsSync(${JSON.stringify(codexWaitFlag)})) {
            setTimeout(finish, 20);
          }
        } else if (msg.method === "turn/steer") {
          steered.push(msg.params?.input?.[0]?.text || "");
          send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t1" } });
          setTimeout(finish, 20);
        }
      });
      `,
    );

    const acpReady = path.join(hubDir, "acp-ready");
    const acpWaitFlag = path.join(hubDir, "acp-wait-steer");
    const acpPromptsLog = path.join(hubDir, "acp-prompts.jsonl");
    const mockAcp = writeExec(
      "mock-acp-dl.sh",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      let sid = "ses-acp-b";
      let activeId = null;
      let round = 0;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === "session/resume") {
          sid = msg.params?.sessionId || sid;
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
        } else if (msg.method === "session/new") {
          sid = "ses-acp-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6);
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
        } else if (msg.method === "session/set_config_option") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          round += 1;
          activeId = msg.id;
          const prompt = msg.params?.prompt?.[0]?.text || "";
          fs.appendFileSync(${JSON.stringify(acpPromptsLog)}, JSON.stringify({ sessionId: sid, round, prompt }) + "\\n");
          if (round === 1 && fs.existsSync(${JSON.stringify(acpWaitFlag)})) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP_PARTIAL" } } } });
            fs.writeFileSync(${JSON.stringify(acpReady)}, "1");
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP_DONE:" + prompt.slice(0, 60) } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        } else if (msg.method === "session/cancel") {
          if (activeId !== null) {
            const id = activeId;
            activeId = null;
            send({ jsonrpc: "2.0", id, error: { code: -32800, message: "cancelled" } });
          }
        }
      });
      `,
    );

    const executor = new HubExecutor({
      initialHarnesses: [
        { ...makeHarness("codex", "gpt-steer"), executable: mockCodex },
        { ...makeHarness("opencode", "acp-steer"), executable: mockAcp },
      ],
    });

    const finishedRunIds = new Set<string>();
    const unsubscribe = executor.subscribe((ev) => {
      if (ev.type === "agent.run.finished" && ev.runId) {
        finishedRunIds.add(ev.runId);
      }
    });
    const waitMarker = async (p: string) => {
      for (let i = 0; i < 200; i++) {
        if (fs.existsSync(p)) return;
        await delay(15);
      }
      throw new Error(`Timed out waiting for ${p}`);
    };
    const waitFinished = async (runId: string) => {
      for (let i = 0; i < 300; i++) {
        if (finishedRunIds.has(runId) && !executor.getActiveRuns(repo).some((r) => r.id === runId)) {
          return;
        }
        await delay(20);
      }
      throw new Error(`Timed out waiting for run ${runId}`);
    };
    const readJsonl = (p: string) =>
      fs.existsSync(p)
        ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>)
        : [];

    // ===== Part 1: Thread WB-26 Steering Sync (A with steer -> A resume no self-replay -> B with steer -> A resume gets B steer delta) =====
    const thread = await createProjectThread(repo, { title: "WB-26 Steer Thread" });

    // 1.1 Model A starts & receives in-flight steer
    fs.rmSync(codexReady, { force: true });
    fs.writeFileSync(codexWaitFlag, "1");
    const tRunA1 = await executor.startThreadRun({
      root: repo,
      threadId: thread.id,
      message: "话题第一问",
      harness: "codex",
      model: "gpt-steer",
    });
    await waitMarker(codexReady);
    await executor.steerRun({
      root: repo,
      threadId: thread.id,
      runId: tRunA1.run.id,
      text: "THREAD_STEER_ON_MODEL_A",
    });
    await waitFinished(tRunA1.run.id);

    const thrAfterA1 = validateProjectThread(getProjectThread(repo, thread.id), thread.id);
    const idxSteerA = thrAfterA1.messages.findIndex((m) => m.source === "steer" && m.message === "THREAD_STEER_ON_MODEL_A");
    const idxReplyA = thrAfterA1.messages.findIndex((m) => m.actor === "agent" && m.message.includes("CODEX_DONE:THREAD_STEER_ON_MODEL_A"));
    expect(idxSteerA).toBeGreaterThanOrEqual(0);
    expect(idxReplyA).toBeGreaterThan(idxSteerA);

    // 1.2 Same Model A resumes -> must NOT self-replay THREAD_STEER_ON_MODEL_A in delta
    fs.rmSync(codexWaitFlag, { force: true });
    fs.rmSync(codexReady, { force: true });
    const tRunA2 = await executor.startThreadRun({
      root: repo,
      threadId: thread.id,
      message: "话题第二问同模型",
      harness: "codex",
      model: "gpt-steer",
    });
    await waitFinished(tRunA2.run.id);
    const codexThreadPromptsAfterA2 = readJsonl(codexPromptsLog);
    expect(codexThreadPromptsAfterA2[1]!.prompt).not.toContain("THREAD_STEER_ON_MODEL_A");

    const threadSteerB = "THREAD_STEER_ON_MODEL_B\n" + "x".repeat(750) + "\nTHREAD_TAIL_B";
    // 1.3 Switch to Model B (ACP) & inject in-flight steer
    fs.rmSync(acpReady, { force: true });
    fs.writeFileSync(acpWaitFlag, "1");
    const tRunB1 = await executor.startThreadRun({
      root: repo,
      threadId: thread.id,
      message: "切到模型 B 讨论",
      harness: "opencode",
      model: "acp-steer",
    });
    await waitMarker(acpReady);
    await executor.steerRun({
      root: repo,
      threadId: thread.id,
      runId: tRunB1.run.id,
      text: threadSteerB,
    });
    await waitFinished(tRunB1.run.id);
    const thrAfterB1 = getProjectThread(repo, thread.id);
    expect(thrAfterB1.messages.some((m) => m.source === "steer" && m.message === threadSteerB)).toBe(true);

    // 1.4 Switch back to Model A -> native_resume Delta MUST include THREAD_STEER_ON_MODEL_B with [运行中引导]
    fs.rmSync(codexWaitFlag, { force: true });
    const tRunA3 = await executor.startThreadRun({
      root: repo,
      threadId: thread.id,
      message: "切回模型 A 继续",
      harness: "codex",
      model: "gpt-steer",
    });
    await waitFinished(tRunA3.run.id);
    const codexThreadPromptsAfterA3 = readJsonl(codexPromptsLog);
    const promptA3 = codexThreadPromptsAfterA3[2]!.prompt!;
    expect(promptA3).toContain("自你上次运行以来的跨模型对话增量");
    expect(promptA3).toContain("运行中引导");
    expect(promptA3).toContain(threadSteerB);
    expect(promptA3).not.toContain("THREAD_STEER_ON_MODEL_A");

    // ===== Part 2: Requirement Coding WB-26 Steering Sync =====
    fs.rmSync(codexPromptsLog, { force: true });
    fs.rmSync(acpPromptsLog, { force: true });

    // 2.1 Coding run on Model A with in-flight steer
    fs.rmSync(codexReady, { force: true });
    fs.writeFileSync(codexWaitFlag, "1");
    const rRunA1 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "codex",
      model: "gpt-steer",
    });
    await waitMarker(codexReady);
    await executor.steerRun({
      root: repo,
      requirementId: "REQ-001",
      runId: rRunA1.run.id,
      text: "CODING_STEER_ON_MODEL_A",
    });
    await waitFinished(rRunA1.run.id);

    const reqAfterA1 = getRequirement(repo, "REQ-001");
    validateRequirementState(reqAfterA1.state, "REQ-001");
    expect(reqAfterA1.state.stage).toBe("coding");
    // Approval must NOT be invalidated by coding-phase in-flight steer!
    expect(evaluateApproval(reqAfterA1.state).valid).toBe(true);
    expect(reqAfterA1.state.discussions?.some((d) => d.kind === "steer" && d.message === "CODING_STEER_ON_MODEL_A")).toBe(true);
    expect(reqAfterA1.handoffMarkdown).toContain("CODING_STEER_ON_MODEL_A");

    // 2.2 Same Model A continues coding (`fix`) -> must NOT self-replay CODING_STEER_ON_MODEL_A
    fs.rmSync(codexWaitFlag, { force: true });
    const rRunA2 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "codex",
      model: "gpt-steer",
      message: "继续同模型修复",
    });
    await waitFinished(rRunA2.run.id);
    const reqCodexPrompts2 = readJsonl(codexPromptsLog);
    expect(reqCodexPrompts2[1]!.prompt).not.toContain("CODING_STEER_ON_MODEL_A");

    const codingSteerB = "CODING_STEER_ON_MODEL_B\n" + "x".repeat(750) + "\nCODING_TAIL_B";
    // 2.3 Switch to Model B (`fix`) -> fresh_handoff sees CODING_STEER_ON_MODEL_A in handoff, and receives new steer
    fs.rmSync(acpReady, { force: true });
    fs.writeFileSync(acpWaitFlag, "1");
    const rRunB1 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "opencode",
      model: "acp-steer",
      message: "切换模型 B 修复",
    });
    await waitMarker(acpReady);
    await executor.steerRun({
      root: repo,
      requirementId: "REQ-001",
      runId: rRunB1.run.id,
      text: codingSteerB,
    });
    await waitFinished(rRunB1.run.id);

    const reqAcpPrompts = readJsonl(acpPromptsLog);
    expect(reqAcpPrompts[0]!.prompt).toContain("CODING_STEER_ON_MODEL_A");

    // 2.4 Switch back to Model A (`fix`) -> native_resume Delta carries (human/steer) CODING_STEER_ON_MODEL_B, NOT CODING_STEER_ON_MODEL_A
    fs.rmSync(codexWaitFlag, { force: true });
    const rRunA3 = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "codex",
      model: "gpt-steer",
      message: "切回模型 A 最终收尾",
    });
    await waitFinished(rRunA3.run.id);
    const reqCodexPrompts3 = readJsonl(codexPromptsLog);
    const reqPromptA3 = reqCodexPrompts3[2]!.prompt!;
    expect(reqPromptA3).toContain("自你上次运行以来的跨模型执行增量");
    expect(reqPromptA3).toContain("(human/steer)");
    expect(reqPromptA3).toContain(codingSteerB);
    expect(reqPromptA3).not.toContain("CODING_STEER_ON_MODEL_A");
    expect(evaluateApproval(getRequirement(repo, "REQ-001").state).valid).toBe(true);
    // 超预算时，需求与话题均退回完整交接，并提供真实可读的总账原文路径。
    for (const scope of ["thread", "requirement"] as const) {
      const oversizedSteer = `${scope}_LONG_START\n${"长引导".repeat(700)}\n${scope}_LONG_TAIL`;
      fs.rmSync(acpReady, { force: true });
      const runB = scope === "thread"
        ? await executor.startThreadRun({ root: repo, threadId: thread.id, message: "超预算引导", harness: "opencode", model: "acp-steer" })
        : await executor.startRun({ root: repo, requirementId: "REQ-001", action: "fix", harness: "opencode", model: "acp-steer" });
      await waitMarker(acpReady);
      await executor.steerRun({ root: repo, runId: runB.run.id, text: oversizedSteer,
        ...(scope === "thread" ? { threadId: thread.id } : { requirementId: "REQ-001" }) });
      await waitFinished(runB.run.id);
      const runA = scope === "thread"
        ? await executor.startThreadRun({ root: repo, threadId: thread.id, message: "读取完整引导", harness: "codex", model: "gpt-steer" })
        : await executor.startRun({ root: repo, requirementId: "REQ-001", action: "fix", harness: "codex", model: "gpt-steer" });
      await waitFinished(runA.run.id);
      const prompt = readJsonl(codexPromptsLog).at(-1)!.prompt!;
      expect(runA.run.handoffMode).toBe("fresh_handoff");
      const ledgerPath = scope === "thread"
        ? path.join(repo, ".workbench", "threads", thread.id, "thread.json")
        : path.join(repo, ".workbench", "items", "REQ-001", "state.json");
      expect(prompt).toContain(ledgerPath);
      expect(prompt).toContain("完整读取");
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
      const entries = scope === "thread" ? ledger.messages : ledger.discussions;
      expect(entries.some((entry: { message: string }) => entry.message === oversizedSteer)).toBe(true);
    }
    unsubscribe();
  }, 30_000);
});
