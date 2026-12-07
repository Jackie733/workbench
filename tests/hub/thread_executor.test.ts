import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { approveDesign, createRequirement, getRequirement, initProject, listRequirements, propose } from "../../src/core/engine.ts";
import { WorkbenchError } from "../../src/core/errors.ts";
import { appendThreadMessage, createProjectThread, getProjectThread, listProjectThreads, reserveThreadProviderDispatch, updateThreadProviderSession } from "../../src/core/threads.ts";
import { stageUpload } from "../../src/core/attachments.ts";
import { buildProjectThreadPrompt, HubExecutor, type RunExecutorEvent } from "../../src/hub/executor.ts";

const tempDirs: string[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeGitRepo(): string {
  const dir = makeTempDir("wb-thr-exec-");
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("hub/thread_executor", () => {
  test("buildProjectThreadPrompt constructs compact project index, focusedReq tail, native_resume, and fresh_handoff summaries", async () => {
    const repo = makeGitRepo();
    await initProject(repo, { name: "PromptDemo", privacyMode: "local" });
    const req = await createRequirement(repo, {
      title: "搜索排序",
      goal: "支持按相关性排序",
    });
    const thr = await createProjectThread(repo, { title: "搜索规划" });

    const firstPrompt = buildProjectThreadPrompt({
      root: repo,
      projectName: "PromptDemo",
      thread: thr,
      priorMessages: [],
      message: "帮我拆成两个子任务",
      focusedReq: req,
      anchor: "spec.md#目标",
      requirements: listRequirements(repo, { scope: "all" }),
      handoffMode: "first_run",
      outputLanguage: "zh-CN",
    });

    expect(firstPrompt).toContain("只读");
    expect(firstPrompt).toContain("不要在正文中复述系统规则");
    expect(firstPrompt).toContain("workbench-actions");
    expect(firstPrompt).toContain("REQ-001 | planning | feature | standard");
    expect(firstPrompt).toContain("**当前聚焦需求**：REQ-001");
    expect(firstPrompt).toContain("提问锚点：spec.md#目标");
    expect(firstPrompt).toContain("用户消息：帮我拆成两个子任务");

    const resumedPrompt = buildProjectThreadPrompt({
      root: repo,
      projectName: "PromptDemo",
      thread: thr,
      priorMessages: thr.messages,
      message: "继续",
      focusedReq: null,
      requirements: [],
      handoffMode: "native_resume",
      outputLanguage: "zh-CN",
    });
    expect(resumedPrompt).toContain("同会话原生续接");
    expect(resumedPrompt).not.toContain("需求概览索引");

    await appendThreadMessage(repo, thr.id, { actor: "human", message: "之前讨论过缓存策略" });
    await appendThreadMessage(repo, thr.id, { actor: "agent", harness: "agy", model: "gemini-4-argon", message: "建议使用 LRU 缓存" });
    const updatedThr = getProjectThread(repo, thr.id);
    const handoffPrompt = buildProjectThreadPrompt({
      root: repo,
      projectName: "PromptDemo",
      thread: updatedThr,
      priorMessages: updatedThr.messages,
      message: "切模型后继续评估",
      focusedReq: req,
      requirements: listRequirements(repo, { scope: "all" }),
      handoffMode: "fresh_handoff",
      outputLanguage: "zh-CN",
    });
    expect(handoffPrompt).toContain("历史对话上下文摘要");
    expect(handoffPrompt).toContain("建议使用 LRU 缓存");
  });

  test("startThreadRun parses workbench-actions, supports native_resume & fresh_handoff, runs concurrently with implement, guards same thread, and cancels", async () => {
    const hubDir = makeTempDir("wb-thr-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "ExecDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, {
      title: "基础模块",
      goal: "实现基础功能",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# 设计\n\n方案", actor: "agent" });
    await approveDesign(repo, "REQ-001");

    const thr = await createProjectThread(repo);
    const implHoldFile = path.join(hubDir, "impl-hold");
    const promptsSeen: Array<{ action: string; reqId: string; nativeSessionId?: string; prompt: string }> = [];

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
        {
          id: "codex",
          label: "Codex",
          subscription: "Plus",
          installed: true,
          executable: "codex",
          models: [{ id: "gpt-6-astra", tier: "sota", source: "detected" }],
          defaultModel: "gpt-6-astra",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (_target, ctx) => {
        promptsSeen.push({
          action: ctx.action,
          reqId: ctx.requirementId,
          nativeSessionId: ctx.nativeSessionId,
          prompt: ctx.prompt,
        });
        if (ctx.action === "implement") {
          return {
            command: process.execPath,
            args: [
              "-e",
              `const fs=require('fs');const f=${JSON.stringify(implHoldFile)};const t=setInterval(()=>{if(fs.existsSync(f)){clearInterval(t);process.exit(0);}},30);`,
            ],
            displayCommand: "mock-implement-hold",
          };
        }
        if (ctx.prompt.includes("HOLD_FOR_CANCEL")) {
          return {
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000);"],
            displayCommand: "mock-thread-hang",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"ses-thr-1",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"建议拆出一条新需求。\\n\\n\`\`\`workbench-actions\\n[{\\"kind\\":\\"create_requirement\\",\\"rationale\\":\\"独立模块\\",\\"payload\\":{\\"title\\":\\"独立缓存\\",\\"spec\\":\\"新增缓存层\\"}}]\\n\`\`\`"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"ses-thr-1",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.2}}));`,
            ].join(""),
          ],
          displayCommand: "mock-thread-reply",
        };
      },
    });

    const events: RunExecutorEvent[] = [];
    executor.subscribe((ev) => events.push(ev));

    // Start an implement run on REQ-001 (holds write lock on codeRoot)
    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement" });

    // Concurrently run startThreadRun (must NOT conflict with implement lock!)
    const first = await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "帮我规划一个缓存模块",
      focusedReqId: "REQ-001",
    });
    expect(first.run.threadId).toBe(thr.id);
    expect(executor.getActiveRuns(repo).some((r) => r.threadId === thr.id && r.requirementId === "")).toBe(true);

    // Wait for thread run to finish
    for (let i = 0; i < 100; i++) {
      if (!executor.getActiveRuns(repo).some((r) => r.id === first.run.id)) break;
      await delay(20);
    }

    const afterFirst = getProjectThread(repo, thr.id);
    expect(afterFirst.messages).toHaveLength(2);
    expect(afterFirst.messages[0]!.actor).toBe("human");
    expect(afterFirst.messages[1]!.actor).toBe("agent");
    expect(afterFirst.messages[1]!.message).toBe("建议拆出一条新需求。");
    expect(afterFirst.messages[1]!.actions).toHaveLength(1);
    expect(afterFirst.messages[1]!.actions![0]!.kind).toBe("create_requirement");
    expect(afterFirst.agentRuns[0]!.nativeSessionId).toBe("ses-thr-1");

    // Second turn with same harness resumes nativeSessionId
    const second = await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "再补充一点",
    });
    for (let i = 0; i < 100; i++) {
      if (!executor.getActiveRuns(repo).some((r) => r.id === second.run.id)) break;
      await delay(20);
    }
    const threadPrompts = promptsSeen.filter((p) => p.action === "ask");
    expect(threadPrompts[1]!.nativeSessionId).toBe("ses-thr-1");
    expect(threadPrompts[1]!.prompt).toContain("同会话原生续接");

    // Switching harness uses fresh_handoff with conversation summary
    const third = await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "换模型复核",
      harness: "codex",
      model: "gpt-6-astra",
    });
    for (let i = 0; i < 100; i++) {
      if (!executor.getActiveRuns(repo).some((r) => r.id === third.run.id)) break;
      await delay(20);
    }
    const thirdPrompt = promptsSeen.filter((p) => p.action === "ask")[2]!;
    expect(thirdPrompt.nativeSessionId).toBeUndefined();
    expect(thirdPrompt.prompt).toContain("历史对话上下文摘要");

    // Same-thread concurrent guard & cancel
    const fourth = await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "HOLD_FOR_CANCEL",
    });
    await expect(
      executor.startThreadRun({
        root: repo,
        threadId: thr.id,
        message: "并发消息应被拦截",
      }),
    ).rejects.toThrow(WorkbenchError);

    expect(executor.cancelRun(fourth.run.id)).toBe(true);
    for (let i = 0; i < 100; i++) {
      if (!executor.getActiveRuns(repo).some((r) => r.id === fourth.run.id)) break;
      await delay(20);
    }
    const afterCancel = getProjectThread(repo, thr.id);
    expect(afterCancel.agentRuns.find((r) => r.id === fourth.run.id)?.status).toBe("cancelled");

    // Release implement run cleanly and wait for its finalize event before temp dir cleanup
    fs.writeFileSync(implHoldFile, "go");
    for (let i = 0; i < 150; i++) {
      if (events.some((e) => e.type === "agent.run.finished" && e.requirementId === "REQ-001")) break;
      await delay(20);
    }
    expect(events.some((e) => e.type === "agent.run.started" && e.threadId === thr.id && e.requirementId === "")).toBe(true);
    expect(events.some((e) => e.type === "agent.run.finished" && e.threadId === thr.id && e.requirementId === "")).toBe(true);
  });

  test("extracts trailing workbench-actions from >32KB reply and guards synchronous concurrent startThreadRun calls", async () => {
    const hubDir = makeTempDir("wb-thr-edge-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "ThreadEdgeDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    const thrLong = await createProjectThread(repo, { title: "长回复测试" });
    const thrRace = await createProjectThread(repo, { title: "并发竞争测试" });

    const longBody = "详细分析段落。".repeat(6000); // > 32KB characters
    const longReply = `${longBody}\n\n\`\`\`workbench-actions\n[{"kind":"create_requirement","payload":{"title":"长回复需求卡片","spec":"超长回复末尾卡片不可截断"}}]\n\`\`\``;
    const holdRaceFile = path.join(hubDir, "race-hold");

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
        if (ctx.prompt.includes("RACE_TEST")) {
          return {
            command: process.execPath,
            args: [
              "-e",
              `const fs=require('fs');const f=${JSON.stringify(holdRaceFile)};const t=setInterval(()=>{if(fs.existsSync(f)){clearInterval(t);process.exit(0);}},25);`,
            ],
            displayCommand: "mock-race",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-long",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(longReply)}}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"c-long",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-long-reply",
        };
      },
    });

    const longRun = await executor.startThreadRun({
      root: repo,
      threadId: thrLong.id,
      message: "请输出详细长回复并附带经验卡片",
    });
    for (let i = 0; i < 100; i++) {
      if (!executor.getActiveRuns(repo).some((r) => r.id === longRun.run.id)) break;
      await delay(20);
    }
    const updatedLong = getProjectThread(repo, thrLong.id);
    const agentMsg = updatedLong.messages.find((m) => m.actor === "agent");
    expect(agentMsg).toBeDefined();
    expect(agentMsg!.actions).toHaveLength(1);
    expect(agentMsg!.actions![0]!.kind).toBe("create_requirement");
    expect((agentMsg!.actions![0]!.payload as { spec: string }).spec).toBe("超长回复末尾卡片不可截断");
    expect(agentMsg!.message.length).toBeLessThanOrEqual(32 * 1024);

    // Concurrent Promise.all on the same thread must allow exactly 1 and reject the other with revision_conflict
    const raceResults = await Promise.allSettled([
      executor.startThreadRun({ root: repo, threadId: thrRace.id, message: "RACE_TEST 1" }),
      executor.startThreadRun({ root: repo, threadId: thrRace.id, message: "RACE_TEST 2" }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]!.status === "rejected") {
      expect(rejected[0]!.reason).toBeInstanceOf(WorkbenchError);
      expect((rejected[0]!.reason as WorkbenchError).code).toBe("revision_conflict");
    }

    fs.writeFileSync(holdRaceFile, "done");
    for (let i = 0; i < 100; i++) {
      if (executor.getActiveRuns(repo).length === 0) break;
      await delay(20);
    }
  });

  test("switching model on the same harness degrades to fresh_handoff instead of native_resume", async () => {
    const hubDir = makeTempDir("wb-model-switch-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "ModelSwitchDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-neon" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, {
      title: "同 CLI 换模型",
      goal: "验证同 harness 切换模型时不复用旧 nativeSessionId",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# 设计\n\n方案", actor: "agent" });
    await approveDesign(repo, "REQ-001");
    const thr = await createProjectThread(repo, { title: "换模型测试" });

    const seen: Array<{ action: string; model: string; nativeSessionId?: string; prompt: string }> = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [
            { id: "gemini-4-argon", tier: "balanced", source: "detected" },
            { id: "gemini-4-neon", tier: "sota", source: "detected" },
          ],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (target, ctx) => {
        seen.push({
          action: ctx.action,
          model: target.model,
          nativeSessionId: ctx.nativeSessionId,
          prompt: ctx.prompt,
        });
        const sid = `ses-${ctx.action}-${target.model}`;
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:${JSON.stringify(sid)},step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"ok"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:${JSON.stringify(sid)},step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: `mock-${ctx.action}-${target.model}`,
        };
      },
    });

    const waitIdle = async () => {
      for (let i = 0; i < 100; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
    };

    // 1. Thread: turn 1 on gemini-4-argon -> turn 2 on same harness but gemini-4-neon must NOT resume
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第一轮",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();

    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "同 CLI 切模型续聊",
      harness: "agy",
      model: "gemini-4-neon",
    });
    await waitIdle();

    const updatedThread = getProjectThread(repo, thr.id);
    expect(updatedThread.agentRuns).toHaveLength(2);
    expect(updatedThread.agentRuns[0]!.handoffMode).toBe("first_run");
    expect(updatedThread.agentRuns[1]!.handoffMode).toBe("fresh_handoff");
    expect(seen[1]!.nativeSessionId).toBeUndefined();
    expect(seen[1]!.prompt).toContain("历史对话上下文摘要");

    // 2. Requirement: implement on gemini-4-argon -> fix on same harness but gemini-4-neon must NOT resume
    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "fix",
      harness: "agy",
      model: "gemini-4-neon",
    });
    await waitIdle();

    const reqRuns = getRequirement(repo, "REQ-001").state.agentRuns ?? [];
    expect(reqRuns).toHaveLength(2);
    expect(reqRuns[0]!.handoffMode).toBe("first_run");
    expect(reqRuns[1]!.handoffMode).toBe("fresh_handoff");
    expect(seen[3]!.nativeSessionId).toBeUndefined();
  });

  test("WB-26: dual-layer context handoff preserves per-model native sessions across A -> B -> A switches with delta-only sync, marks expired sessions unhealthy, and fences stale dispatches", async () => {
    const hubDir = makeTempDir("wb-dl-thr-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "DualLayerThread",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    const thr = await createProjectThread(repo, { title: "双层交接测试" });
    const seen: Array<{ harness: string; nativeSessionId?: string; prompt: string }> = [];
    let simulateExpiredOnce = false;
    let agySessionCounter = 0;

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [{ id: "gemini-4-argon", tier: "balanced", source: "detected" }],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "Plus",
          installed: true,
          executable: "codex",
          models: [{ id: "gpt-6-astra", tier: "balanced", source: "detected" }],
          defaultModel: "gpt-6-astra",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (target, ctx) => {
        seen.push({ harness: target.harness, nativeSessionId: ctx.nativeSessionId, prompt: ctx.prompt });
        if (target.harness === "agy" && ctx.nativeSessionId === "S-AGY-1" && simulateExpiredOnce) {
          simulateExpiredOnce = false;
          return {
            command: process.execPath,
            args: ["-e", 'console.error("session expired"); process.exit(1);'],
            displayCommand: "mock-agy-expired",
          };
        }
        const sid =
          target.harness === "agy"
            ? ctx.nativeSessionId ?? `S-AGY-${++agySessionCounter}`
            : ctx.nativeSessionId ?? "S-CODEX-1";
        const reply =
          target.harness === "agy"
            ? `AGY_REPLY_${seen.length}`
            : `CODEX_REPLY_WITH_DETAIL`;
        if (target.harness === "codex") {
          return {
            command: process.execPath,
            args: [
              "-e",
              [
                `console.log(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(sid)}}));`,
                `console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:${JSON.stringify(reply)}}}));`,
              ].join(""),
            ],
            displayCommand: `mock-codex`,
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:${JSON.stringify(sid)},step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(reply)}}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:${JSON.stringify(sid)},step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: `mock-${target.harness}`,
        };
      },
    });

    const waitIdle = async () => {
      for (let i = 0; i < 100; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
    };

    // Turn 1: AGY (S-AGY-1)
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第一轮AGY独有消息",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();

    // Turn 2: Codex (S-CODEX-1)
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第二轮CODEX讨论",
      harness: "codex",
      model: "gpt-6-astra",
    });
    await waitIdle();

    // Turn 3: Switch back to AGY -> must resume S-AGY-1 with Turn 2 delta ONLY!
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第三轮切回AGY",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();

    expect(seen[2]!.nativeSessionId).toBe("S-AGY-1");
    expect(seen[2]!.prompt).toContain("自你上次运行以来的跨模型对话增量");
    expect(seen[2]!.prompt).toContain("第二轮CODEX讨论");
    expect(seen[2]!.prompt).toContain("CODEX_REPLY_WITH_DETAIL");
    expect(seen[2]!.prompt).not.toContain("第一轮AGY独有消息");
    expect(seen[2]!.prompt).not.toContain("需求概览索引");

    // Turn 4: Switch back to Codex -> must resume S-CODEX-1 with Turn 3 delta!
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第四轮切回CODEX",
      harness: "codex",
      model: "gpt-6-astra",
    });
    await waitIdle();

    expect(seen[3]!.nativeSessionId).toBe("S-CODEX-1");
    expect(seen[3]!.prompt).toContain("第三轮切回AGY");
    expect(seen[3]!.prompt).toContain("AGY_REPLY_3");
    expect(seen[3]!.prompt).not.toContain("第二轮CODEX讨论");

    const afterTurn4 = getProjectThread(repo, thr.id);
    expect(afterTurn4.agentRuns[2]!.handoffMode).toBe("native_resume");
    expect(afterTurn4.agentRuns[3]!.handoffMode).toBe("native_resume");
    expect(afterTurn4.providerSessions?.["agy::gemini-4-argon"]?.sessionId).toBe("S-AGY-1");
    expect(afterTurn4.providerSessions?.["codex::gpt-6-astra"]?.sessionId).toBe("S-CODEX-1");

    // Turn 5: Expired S-AGY-1 -> marks unhealthy & retries fresh -> stores S-AGY-2
    simulateExpiredOnce = true;
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "第五轮触发会话过期",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();
    const afterExpired = getProjectThread(repo, thr.id);
    expect(afterExpired.providerSessions?.["agy::gemini-4-argon"]?.sessionId).toBe("S-AGY-2");
    expect(afterExpired.providerSessions?.["agy::gemini-4-argon"]?.healthy).toBe(true);

    // Dispatch fencing: seq 1 update rejected after seq 2 reserved
    const res1 = await reserveThreadProviderDispatch(repo, thr.id, "agy::gemini-4-argon", { harness: "agy", model: "gemini-4-argon" }, "RUN-FENCE-1");
    const res2 = await reserveThreadProviderDispatch(repo, thr.id, "agy::gemini-4-argon", { harness: "agy", model: "gemini-4-argon" }, "RUN-FENCE-2");
    expect(res2.dispatchSeq).toBe(res1.dispatchSeq + 1);
    const staleUpdate = await updateThreadProviderSession(repo, thr.id, "agy::gemini-4-argon", {
      harness: "agy",
      model: "gemini-4-argon",
      sessionId: "S-STALE",
      lastSyncedAt: Date.now(),
      lastDispatchId: "RUN-FENCE-1",
      dispatchSeq: res1.dispatchSeq,
      healthy: true,
    });
    expect(staleUpdate.applied).toBe(false);
    expect(getProjectThread(repo, thr.id).providerSessions?.["agy::gemini-4-argon"]?.lastDispatchId).toBe("RUN-FENCE-2");
  });

  test("preserves silent resume sessionId on thread runs and falls back to fresh_handoff when delta overflows", async () => {
    process.env.WORKBENCH_HUB_DIR = makeTempDir("wb-thr-hub-");
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "ThreadEdgeRepo",
      privacyMode: "local",
    });
    const thr = await createProjectThread(repo, { title: "增量溢出与续接持久化测试" });

    const seen: Array<{ nativeSessionId?: string; prompt: string; harness: string }> = [];
    let emitSession = true;
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [{ id: "gemini-4-argon", tier: "balanced", source: "detected" }],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "Plus",
          installed: true,
          executable: "codex",
          models: [{ id: "gpt-6-astra", tier: "balanced", source: "detected" }],
          defaultModel: "gpt-6-astra",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (target, ctx) => {
        seen.push({ nativeSessionId: ctx.nativeSessionId, prompt: ctx.prompt, harness: target.harness });
        const reply = `ok-${seen.length}`;
        if (target.harness === "codex") {
          return {
            command: process.execPath,
            args: [
              "-e",
              [
                `console.log(JSON.stringify({type:"thread.started",thread_id:"S-THR-codex"}));`,
                `console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:${JSON.stringify(reply)}}}));`,
              ].join(""),
            ],
            displayCommand: "mock-codex",
          };
        }
        const convProp = emitSession ? `conversation_id:"S-THR-agy",` : "";
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{${convProp}step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:${JSON.stringify(reply)}}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{${convProp}step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-agy",
        };
      },
    });
    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
      throw new Error("Timed out waiting for thread executor idle");
    };

    // Turn 1 emits S-THR-agy
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "首轮 AGY",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();

    // Turn 2 resumes without re-emitting session id -> must keep S-THR-agy on finished AgentRunRecord
    emitSession = false;
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "静默续接 AGY",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();
    expect(seen[1]!.nativeSessionId).toBe("S-THR-agy");
    expect(getProjectThread(repo, thr.id).agentRuns[1]!.nativeSessionId).toBe("S-THR-agy");

    // Inject >12 messages via another model so AGY delta overflows MAX_THREAD_DELTA_MESSAGES -> fresh_handoff
    for (let i = 0; i < 7; i++) {
      await executor.startThreadRun({
        root: repo,
        threadId: thr.id,
        message: `Codex 穿插 #${i + 1}`,
        harness: "codex",
        model: "gpt-6-astra",
      });
      await waitIdle();
    }

    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "切回 AGY 应降级全量",
      harness: "agy",
      model: "gemini-4-argon",
    });
    await waitIdle();
    const lastSeen = seen[seen.length - 1]!;
    expect(lastSeen.nativeSessionId).toBeUndefined();
    expect(getProjectThread(repo, thr.id).agentRuns.at(-1)?.handoffMode).toBe("fresh_handoff");
  }, 30_000);

  test("会话附件注入：仅附件触发回复、原生续接/跨模型接力历史可见、内部重试保活且不重复认领", async () => {
    const hubDir = makeTempDir("wb-thr-att-exec-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "ThreadAttachmentDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-neon" }, fallbacks: [] },
        reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    const thr = await createProjectThread(repo);
    const [png, log] = stageUpload([
      { name: "composer-shot.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { name: "error.log", bytes: Buffer.from("ERROR thread attachment\n") },
    ]);

    const promptsSeen: Array<{ prompt: string; nativeSessionId?: string }> = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "Pro",
          installed: true,
          executable: "agy",
          models: [
            { id: "gemini-4-argon", tier: "balanced", source: "detected" },
            { id: "gemini-4-neon", tier: "sota", source: "detected" },
          ],
          defaultModel: "gemini-4-argon",
          detectedAt: Date.now(),
        },
      ],
      commandBuilder: (_target, ctx) => {
        promptsSeen.push({ prompt: ctx.prompt, nativeSessionId: ctx.nativeSessionId });
        return {
          command: process.execPath,
          args: [
            "-e",
            [
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"ses-att-1",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"已阅读附件并回复"}}));`,
              `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"ses-att-1",step_index:1,state:"DONE",step_type:"agent_response",duration_seconds:0.1}}));`,
            ].join(""),
          ],
          displayCommand: "mock-attachment-reply",
        };
      },
    });

    const waitIdle = async () => {
      for (let i = 0; i < 150; i += 1) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
    };

    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "",
      attachmentIds: [png!.id, log!.id],
    });
    await waitIdle();

    const afterFirst = getProjectThread(repo, thr.id);
    const humanMessage = afterFirst.messages.find((m) => m.actor === "human");
    expect(humanMessage?.message).toBe("");
    expect(humanMessage?.attachments).toHaveLength(2);
    expect(afterFirst.messages.some((m) => m.actor === "agent" && m.message.includes("已阅读附件并回复"))).toBe(true);
    expect(afterFirst.title).toBe("composer-shot.png 等 2 个附件");

    const firstPrompt = promptsSeen[0]!.prompt;
    expect(firstPrompt).toContain("本轮消息附件（按需只读查看，严禁修改任何文件）");
    expect(firstPrompt).toContain("composer-shot.png");
    expect(firstPrompt).toContain("image/png");
    expect(firstPrompt).toContain("error.log");
    expect(firstPrompt).toContain("用户仅发送了附件");
    expect(firstPrompt).toContain(
      path.join(repo, ".workbench", "threads", thr.id, "attachments", humanMessage!.id, `${png!.id}.png`),
    );

    // 内部重试透传 retryMessageId：不重复认领暂存区，仍能拿到本轮附件清单并原生续接。
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "",
      isInternalRetry: true,
      retryMessageId: humanMessage!.id,
    });
    await waitIdle();
    const retryPrompt = promptsSeen[1]!.prompt;
    expect(retryPrompt).toContain("同会话原生续接");
    expect(retryPrompt).toContain("本轮消息附件");
    expect(retryPrompt).toContain("error.log");
    const afterRetry = getProjectThread(repo, thr.id);
    expect(afterRetry.messages.filter((m) => m.actor === "human")).toHaveLength(1);

    // 切换到其它模型 fresh_handoff：历史摘要须包含附件名，并附带只读绝对路径。
    await executor.startThreadRun({
      root: repo,
      threadId: thr.id,
      message: "切模型后继续看刚才的日志",
      harness: "agy",
      model: "gemini-4-neon",
    });
    await waitIdle();
    const handoffPrompt = promptsSeen[2]!.prompt;
    expect(handoffPrompt).toContain("历史对话上下文摘要");
    expect(handoffPrompt).toContain("[附件: composer-shot.png、error.log]");
    expect(handoffPrompt).toContain("历史消息附件路径");
    expect(handoffPrompt).toContain("error.log");

    // 原生续接的跨模型增量同样能看到历史附件名与路径。
    const deltaPrompt = buildProjectThreadPrompt({
      root: repo,
      projectName: "ThreadAttachmentDemo",
      thread: afterRetry,
      priorMessages: [],
      deltaMessages: [humanMessage!],
      message: "继续",
      handoffMode: "native_resume",
      outputLanguage: "zh-CN",
      currentMessageId: "M-current",
      currentAttachments: [],
    });
    expect(deltaPrompt).toContain("跨模型对话增量");
    expect(deltaPrompt).toContain("[附件: composer-shot.png、error.log]");
    expect(deltaPrompt).toContain("历史消息附件路径");
  }, 30_000);

  test("双作用域隔离：需求专属会话不注入无关需求列表，项目全局会话支持 @REQ-xxx 显式引用", async () => {
    const hubDir = makeTempDir("wb-dual-scope-hub-");
    process.env.WORKBENCH_HUB_DIR = hubDir;
    const repo = makeGitRepo();
    await initProject(repo, {
      name: "DualScopeDemo",
      privacyMode: "local",
      routing: {
        defaultLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        sotaLead: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
        reviewer: { primary: { harness: "codex", model: "gpt-6-astra" }, fallbacks: [] },
        autoReview: false,
        autoHeal: false,
      },
    });
    await createRequirement(repo, { title: "鉴权改造", goal: "实现跨源令牌鉴权" });
    await createRequirement(repo, { title: "无关的图表优化", goal: "优化折线图渲染性能" });

    const reqThread = await createProjectThread(repo, { requirementId: "REQ-001" });
    const projThread = await createProjectThread(repo, { title: "全局架构讨论" });

    expect(reqThread.requirementId).toBe("REQ-001");
    expect(projThread.requirementId).toBeUndefined();
    expect(listProjectThreads(repo, { requirementId: "REQ-001" }).map((t) => t.id)).toEqual([reqThread.id]);
    expect(listProjectThreads(repo, { requirementId: null }).map((t) => t.id)).toEqual([projThread.id]);

    const promptsSeen: string[] = [];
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
        promptsSeen.push(ctx.prompt);
        return {
          command: process.execPath,
          args: [
            "-e",
            `console.log(JSON.stringify({event:"step_update",step_update:{conversation_id:"ses-scope",step_index:1,state:"ACTIVE",step_type:"agent_response",text_delta:"已收到。"}}));`,
          ],
          displayCommand: "mock-scope-reply",
        };
      },
    });

    const waitIdle = async () => {
      const deadline = Date.now() + 8000;
      while (executor.getActiveRuns(repo).length > 0 && Date.now() < deadline) {
        await delay(20);
      }
    };

    // 1. 需求专属会话：只包含 REQ-001，绝不注入无关的 REQ-002 或全项目需求概览索引
    await executor.startThreadRun({
      root: repo,
      threadId: reqThread.id,
      message: "这个需求的难点在哪里？",
      focusedReqId: "REQ-002", // 即使误传其他 focusedReqId，也应被锁定回 REQ-001
    });
    await waitIdle();

    const reqPrompt = promptsSeen[0]!;
    expect(reqPrompt).toContain("**当前聚焦需求**：REQ-001");
    expect(reqPrompt).not.toContain("需求概览索引");
    expect(reqPrompt).not.toContain("无关的图表优化");
    expect(reqPrompt).not.toContain("REQ-002");

    // 2. 项目全局会话：通过 @REQ-002 显式引用需求，消息持久化 referencedReqIds 且 prompt 精准指向 REQ-002
    await executor.startThreadRun({
      root: repo,
      threadId: projThread.id,
      message: "对比一下 @REQ-002 和整体性能路线",
    });
    await waitIdle();

    const projPrompt = promptsSeen[1]!;
    expect(projPrompt).toContain("**引用需求**：REQ-002（无关的图表优化）");
    expect(projPrompt).toContain(".workbench/items/REQ-002/spec.md");
    const savedProjThread = getProjectThread(repo, projThread.id);
    const humanMsg = savedProjThread.messages.find((m) => m.actor === "human");
    expect(humanMsg?.referencedReqIds).toEqual(["REQ-002"]);
  }, 20_000);
});
