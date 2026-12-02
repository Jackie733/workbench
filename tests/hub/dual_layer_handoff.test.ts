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
import { validateProjectThread, validateRequirementState } from "../../src/core/validate.ts";
import { applyProviderSessionCursor, reserveProviderSessionCursor } from "../../src/core/validate/runs.ts";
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
});
