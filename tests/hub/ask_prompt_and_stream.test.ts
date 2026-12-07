import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequirement, getRequirement, initProject } from "../../src/core/engine.ts";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { synthesizeHandoffPacket } from "../../src/hub/handoff.ts";
import { buildHarnessCommand } from "../../src/hub/harness_cmd.ts";
import { driveAcpProcess } from "../../src/hub/drivers/acp_driver.ts";
import { OPENCODE_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { buildExecutionPrompt } from "../../src/hub/prompt.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import { createHarnessStreamAdapter, isUnsupportedJsonFlagError } from "../../src/hub/stream_adapters.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Ask prompt hygiene & OpenCode ACP streaming", () => {
  test("ask prompt for casual greeting stays compact, skips mandatory read directives, and adapts depth to intent", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-ask-prompt-"));
    tempDirs.push(repo);

    await initProject(repo, { name: "AskHygiene", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "优化中间界面显示的“正在加载需求详情”的UI样式和动画效果。",
    });

    const packet = await synthesizeHandoffPacket(repo, "REQ-001", {
      action: "ask",
      humanInstruction: "hi",
    });

    expect(packet.markdown).not.toContain("请用原生工具直接读取全文");
    expect(packet.markdown).not.toContain("本次执行特别嘱咐");

    const prompt = buildExecutionPrompt(
      packet.detail,
      packet.markdown,
      { action: "ask", message: "hi", anchor: "design.md#概述" },
      { outputLanguage: "zh-CN" },
    );

    expect(prompt).toContain("按问题意图自适应回答深度与工具调用");
    expect(prompt).toContain("不要主动读取文件");
    expect(prompt).toContain("handoff.md");
    expect(prompt).toContain("提问锚点：design.md#概述");
    expect(prompt).toContain("用户问题：hi");
    expect(prompt).not.toContain("请用原生工具直接读取全文");
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThan(1500);
  });

  test("driveOpencodeAcpProcess streams thinking/text deltas in real time, handles permissions, and falls back from expired resume", async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-acp-mock-"));
    tempDirs.push(scriptDir);
    const mockScript = path.join(scriptDir, "mock-acp.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
import { createHash } from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const permOutcomes = {};
const configSets = [];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    permOutcomes[msg.id] = msg.result?.outcome?.outcome ?? null;
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "session expired" } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ses_new_123",
        configOptions: [
          { id: "model", category: "model", type: "select", currentValue: "opencode/big-pickle" },
          {
            id: "reasoning_effort",
            category: "reasoning",
            type: "select",
            currentValue: "low",
            options: [{ value: "low" }, { value: "high" }],
          },
        ],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    configSets.push(msg.params.configId + "=" + msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_new_123", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考片段" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_new_123", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read", kind: "read", rawInput: { path: "README.md" } } },
    });
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: "ses_new_123",
        toolCall: { toolCallId: "tc-2", title: "edit", kind: "edit" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
    });
    send({
      jsonrpc: "2.0",
      id: 902,
      method: "session/request_permission",
      params: {
        sessionId: "ses_new_123",
        toolCall: { toolCallId: "tc-3", title: "bash", kind: "execute" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
    });
    send({
      jsonrpc: "2.0",
      id: 903,
      method: "session/request_permission",
      params: {
        sessionId: "ses_new_123",
        toolCall: { toolCallId: "tc-4", title: "read", kind: "read" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_new_123", update: { sessionUpdate: "usage_update", used: 95 } },
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "ses_new_123", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "ses_new_123", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好，" } } },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses_new_123",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "世界！|" + permOutcomes[901] + "," + permOutcomes[902] + "," + permOutcomes[903] + "|" + configSets.join(","),
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn", usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 } },
        });
      }, 25);
    }, 25);
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [mockScript], {
      cwd: scriptDir,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const deltas: Array<{ channel: string; delta: string; at: number }> = [];
    const traceEvents: string[] = [];
    let resolvedSessionId = "";
    let finalReply = "";
    let usageTokens = 0;

    const handle = driveAcpProcess(child, {
      cwd: scriptDir,
      prompt: "hi",
      model: "opencode-go/deepseek-v4.1-flash",
      reasoningEffort: "high",
      resumedSessionId: "ses_expired",
      readOnly: true,
      onSessionId: (sid) => {
        resolvedSessionId = sid;
      },
      onDelta: (channel, delta) => {
        deltas.push({ channel, delta, at: Date.now() });
      },
      onTraceEvent: (ev) => {
        traceEvents.push(ev.type);
      },
      onUsage: (usage) => {
        usageTokens = usage.totalTokens;
      },
      onReplyText: (text) => {
        finalReply = text;
      },
    }, OPENCODE_ACP_PROFILE);

    const result = await handle.done;
    child.kill();

    expect(result.exitCode).toBe(0);
    expect(resolvedSessionId).toBe("ses_new_123");
    expect(finalReply).toBe(
      "你好，世界！|cancelled,cancelled,selected|model=opencode-go/deepseek-v4.1-flash,reasoning_effort=high",
    );
    expect(usageTokens).toBe(120);
    expect(deltas.map((d) => `${d.channel}:${d.delta}`)).toEqual([
      "thinking:思考片段",
      "text:你好，",
      "text:世界！|cancelled,cancelled,selected|model=opencode-go/deepseek-v4.1-flash,reasoning_effort=high",
    ]);
    // Verify incremental streaming actually happened across separate ticks before completion
    expect(deltas[2]!.at - deltas[1]!.at).toBeGreaterThanOrEqual(15);
    expect(traceEvents.filter((t) => t === "turn.start")).toHaveLength(1);
    expect(traceEvents.filter((t) => t === "turn.end")).toHaveLength(1);
    expect(traceEvents).toContain("tool.start");
    expect(traceEvents).toContain("tool.end");
    expect(traceEvents).toContain("assistant.message");
  });

  test("OpencodeStreamAdapter handles message.part.delta and text_delta when emitted", () => {
    const adapter = createHarnessStreamAdapter("opencode", "opencode-go/deepseek-v4.1-flash", true);
    const d1 = adapter.feedLine(
      JSON.stringify({
        type: "message.part.delta",
        sessionID: "ses-1",
        properties: { field: "reasoning", delta: "分析中" },
      }),
    );
    expect(d1.thinkingDelta).toBe("分析中");
    const d2 = adapter.feedLine(
      JSON.stringify({
        type: "message.part.delta",
        sessionID: "ses-1",
        properties: { field: "text", delta: "结果" },
      }),
    );
    expect(d2.textDelta).toBe("结果");
  });

  test("qodercn ask enables --include-partial-messages, handles unsupported flag fallback, and streams stream_event deltas", () => {
    const askCmd = buildHarnessCommand(
      { harness: "qodercn", model: "Qwen4-Max" },
      { root: process.cwd(), action: "ask", prompt: "hi", harnesses: [] },
    );
    expect(askCmd.args).toContain("-o");
    expect(askCmd.args).toContain("stream-json");
    expect(askCmd.args).toContain("--include-partial-messages");

    const implCmd = buildHarnessCommand(
      { harness: "qodercn", model: "Qwen4-Max" },
      { root: process.cwd(), action: "implement", prompt: "do", harnesses: [] },
    );
    expect(implCmd.args).not.toContain("--include-partial-messages");

    expect(isUnsupportedJsonFlagError("error: unknown option '--include-partial-messages'")).toBe(true);

    const adapter = createHarnessStreamAdapter("qodercn", "Qwen4-Max", true);
    const thinkDelta = adapter.feedLine(
      JSON.stringify({
        type: "stream_event",
        session_id: "q-1",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "思考中" } },
      }),
    );
    expect(thinkDelta.thinkingDelta).toBe("思考中");

    const textDelta = adapter.feedLine(
      JSON.stringify({
        type: "stream_event",
        session_id: "q-1",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "你好" } },
      }),
    );
    expect(textDelta.textDelta).toBe("你好");
  });

  test("driveCodexAppServerProcess streams reasoning/text deltas in real time, falls back from expired resume, normalizes tokens, and declines write approvals in readOnly", async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-codex-app-mock-"));
    tempDirs.push(scriptDir);
    const mockScript = path.join(scriptDir, "mock-codex-app.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
import { createHash } from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let approvalDecision = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    approvalDecision = msg.result?.decision ?? null;
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-mock" } });
  } else if (msg.method === "thread/resume") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "thread not found" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_new_456" }, model: "gpt-6.2-sol", modelProvider: "openai", cwd: process.cwd(), approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly" } } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1", status: "inProgress", items: [], error: null } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_new_456", turn: { id: "turn_1", status: "inProgress", items: [], error: null } } });
    send({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId: "thr_new_456", turnId: "turn_1", itemId: "rs_1", summaryIndex: 0, delta: "正在推理" } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr_new_456", turnId: "turn_1", startedAtMs: Date.now(), item: { id: "cmd_1", type: "commandExecution", command: "ls -la", cwd: process.cwd(), processId: "1", status: "inProgress", commandActions: [] } } });
    send({ jsonrpc: "2.0", id: 88, method: "item/fileChange/requestApproval", params: { threadId: "thr_new_456", turnId: "turn_1", itemId: "fc_1" } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_new_456", turnId: "turn_1", completedAtMs: Date.now(), item: { id: "cmd_1", type: "commandExecution", command: "ls -la", cwd: process.cwd(), processId: "1", status: "completed", commandActions: [], aggregatedOutput: "README.md", exitCode: 0, durationMs: 12 } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_new_456", turnId: "turn_1", completedAtMs: Date.now(), item: { id: "rs_1", type: "reasoning", summary: ["正在推理"], content: [] } } });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_new_456", turnId: "turn_1", itemId: "msg_1", delta: "第一段：" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_new_456", turnId: "turn_1", itemId: "msg_1", delta: "approval=" + approvalDecision } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_new_456", turnId: "turn_1", completedAtMs: Date.now(), item: { id: "msg_1", type: "agentMessage", text: "第一段：approval=" + approvalDecision } } });
        send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "thr_new_456", turnId: "turn_1", tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 1070 }, last: { inputTokens: 500, cachedInputTokens: 300, outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 570 } } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_new_456", turn: { id: "turn_1", status: "completed", items: [], error: null } } });
      }, 25);
    }, 25);
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [mockScript], {
      cwd: scriptDir,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const deltas: Array<{ channel: string; delta: string; at: number }> = [];
    const traceEvents: string[] = [];
    let resolvedThreadId = "";
    let finalReply = "";
    let capturedUsage: import("../../src/core/types.ts").RunTokenUsage | undefined;

    const handle = driveCodexAppServerProcess(child, {
      cwd: scriptDir,
      prompt: "hi",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
      resumedSessionId: "thr_expired",
      readOnly: true,
      onSessionId: (sid) => {
        resolvedThreadId = sid;
      },
      onDelta: (channel, delta) => {
        deltas.push({ channel, delta, at: Date.now() });
      },
      onTraceEvent: (ev) => {
        traceEvents.push(ev.type);
      },
      onUsage: (usage) => {
        capturedUsage = usage;
      },
      onReplyText: (text) => {
        finalReply = text;
      },
    });

    const result = await handle.done;
    child.kill();

    expect(result.exitCode).toBe(0);
    expect(resolvedThreadId).toBe("thr_new_456");
    expect(finalReply).toBe("第一段：approval=decline");
    expect(capturedUsage).toEqual({
      inputTokens: 1000,
      uncachedInputTokens: 400,
      cacheReadTokens: 600,
      cacheWriteTokens: 0,
      outputTokens: 50,
      reasoningTokens: 20,
      totalTokens: 1070,
    });
    expect(deltas.map((d) => `${d.channel}:${d.delta}`)).toEqual([
      "thinking:正在推理",
      "text:第一段：",
      "text:approval=decline",
    ]);
    expect(deltas[2]!.at - deltas[1]!.at).toBeGreaterThanOrEqual(15);
    expect(traceEvents).toContain("tool.start");
    expect(traceEvents).toContain("tool.end");
    expect(traceEvents).toContain("thinking");
    expect(traceEvents).toContain("assistant.message");
    expect(traceEvents).toContain("turn.end");
  });

  test("CodexStreamAdapter routes item.updated reasoning delta to thinkingDelta and HubExecutor falls back cleanly when app-server is unsupported", async () => {
    const adapter = createHarnessStreamAdapter("codex", "gpt-5.4", true);
    const thinkRes = adapter.feedLine(
      JSON.stringify({
        type: "item.updated",
        item: { type: "reasoning", delta: "推理片段" },
      }),
    );
    expect(thinkRes.thinkingDelta).toBe("推理片段");
    expect(thinkRes.textDelta).toBeUndefined();

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-rpc-fallback-"));
    tempDirs.push(repo);
    await initProject(repo, { name: "RpcFallback", privacyMode: "local", routing: buildInitialProjectRouting() });
    await createRequirement(repo, { goal: "测试不支持 app-server 时自动降级" });

    const fakeCodex = path.join(repo, ".mock-old-codex.sh");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env bash
if [ "$1" = "app-server" ]; then
  echo "error: unrecognized subcommand 'app-server'" >&2
  exit 2
fi
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"EXEC_FALLBACK_OK"}}'
echo '{"type":"turn.completed"}'
`,
      { mode: 0o755 },
    );

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "Plus",
          installed: true,
          executable: fakeCodex,
          models: [{ id: "gpt-5.4", label: "GPT-5.4", tier: "balanced", source: "detected" }],
          defaultModel: "gpt-5.4",
          detectedAt: Date.now(),
        },
      ],
    });

    const finishedStatuses: string[] = [];
    const donePromise = new Promise<void>((resolve) => {
      const unsub = executor.subscribe((ev) => {
        if (ev.type === "agent.run.finished") {
          finishedStatuses.push(String(ev.status));
          if (ev.status === "succeeded") {
            unsub();
            resolve();
          }
        }
      });
    });

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "codex",
      model: "gpt-5.4",
      message: "ping",
    });

    await donePromise;
    expect(finishedStatuses).toEqual(["failed", "succeeded"]);
    const detail = getRequirement(repo, "REQ-001");
    expect(detail.state.agentRuns).toHaveLength(2);
    expect(detail.state.discussions?.some((d) => d.actor === "agent" && d.message.includes("EXEC_FALLBACK_OK"))).toBe(
      true,
    );
  });

  test("ACP L2 auto_denied does not spawn phantom turn 2 and strips pre-tool commentary from final reply while preserving trace", async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-acp-l2-"));
    tempDirs.push(scriptDir);
    const mockScript = path.join(scriptDir, "mock-acp-l2.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
import { createHash } from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptCount = 0;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    // Permission response received; now emit clean final answer after tool completes
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_l2", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-bad", status: "failed", rawOutput: "Permission denied" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_l2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## 结论\\n这是最终正式回答。" } } },
    });
    send({ jsonrpc: "2.0", id: globalThis.__promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_l2", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    promptCount += 1;
    globalThis.__promptId = msg.id;
    if (promptCount === 1) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "ses_l2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先核对文档和代码。" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "ses_l2", update: { sessionUpdate: "tool_call", toolCallId: "tc-bad", title: "bash", kind: "execute", rawInput: { command: "touch bad.ts" } } },
      });
      send({
        jsonrpc: "2.0",
        id: 501,
        method: "session/request_permission",
        params: {
          sessionId: "ses_l2",
          toolCall: { toolCallId: "tc-bad", title: "bash", kind: "execute", rawInput: { command: "touch bad.ts" } },
          options: [{ optionId: "reject-once", kind: "reject_once" }],
        },
      });
    } else {
      // Should NEVER happen for L2 auto_denied!
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "ses_l2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到，后续保持只读。" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    const traceEvents: Array<{ type: string; text?: string }> = [];
    let finalReply = "";

    const handle = driveAcpProcess(
      child,
      {
        cwd: scriptDir,
        prompt: "这个需求的难点在哪里？",
        permissionPolicy: "read_only",
        onApprovalRequest: async () => ({
          allowed: false,
          tier: "L2",
          resolution: "auto_denied",
          ruleKey: "deny:read_only",
          reason: "只读模式禁止修改文件或执行非只读命令",
        }),
        onTraceEvent: (ev) => {
          traceEvents.push({ type: ev.type, ...(ev.type === "assistant.message" ? { text: ev.text } : {}) });
        },
        onReplyText: (text) => {
          finalReply = text;
        },
      },
      OPENCODE_ACP_PROFILE,
    );

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    // 绝不触发幽灵 Turn 2，且只保留工具之后的正式答复
    expect(finalReply).toBe("## 结论\n这是最终正式回答。");
    expect(finalReply).not.toContain("我先核对文档和代码");
    expect(finalReply).not.toContain("收到，后续保持只读");
    // 中间旁白仍完整保存在 trace 中供折叠步骤查看
    const assistantTraceTexts = traceEvents.filter((e) => e.type === "assistant.message").map((e) => e.text);
    expect(assistantTraceTexts).toEqual(["我先核对文档和代码。", "## 结论\n这是最终正式回答。"]);
    expect(traceEvents.filter((e) => e.type === "turn.start")).toHaveLength(1);
  });

  test("Codex strips pre-tool commentary from final reply while preserving all messages in trace, and ignores L2 auto_denied steer", async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-codex-clean-"));
    tempDirs.push(scriptDir);
    const mockScript = path.join(scriptDir, "mock-codex-clean.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
import { createHash } from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let steerReceived = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    // approval declined; continue turn
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_c", turnId: "t1", item: { id: "cmd_1", type: "commandExecution", command: "touch bad.ts", exitCode: 1 } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_c", turnId: "t1", item: { id: "msg_final", type: "agentMessage", text: "正式结论：steer=" + steerReceived } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_c", turn: { id: "t1", status: "completed" } } });
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start") {
    globalThis.__approvalHooks = msg.params?.config?.hooks;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_c" } } });
  } else if (msg.method === "hooks/list") {
    const h = globalThis.__approvalHooks;
    const state = Object.values(h?.state || {})[0];
    send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ hooks: [{ command: h?.PreToolUse?.[0]?.hooks?.[0]?.command, enabled: true, trustStatus: "trusted", currentHash: state?.trusted_hash }] }] } });
  } else if (msg.method === "turn/steer") {
    steerReceived = true;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_c", turn: { id: "t1" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_c", turnId: "t1", item: { id: "msg_pre", type: "agentMessage", text: "我先只读核对源码。" } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr_c", turnId: "t1", item: { id: "cmd_1", type: "commandExecution", command: "touch bad.ts" } } });
    send({ jsonrpc: "2.0", id: 701, method: "item/commandExecution/requestApproval", params: { threadId: "thr_c", turnId: "t1", itemId: "cmd_1", command: "touch bad.ts" } });
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    const traceTexts: string[] = [];
    let finalReply = "";

    const handle = driveCodexAppServerProcess(child, {
      cwd: scriptDir,
      prompt: "分析延迟原因",
      permissionPolicy: "read_only",
      onApprovalRequest: async () => ({
        allowed: false,
        tier: "L2",
        resolution: "auto_denied",
        ruleKey: "deny:read_only",
        reason: "只读模式禁止修改文件或执行非只读命令",
      }),
      onTraceEvent: (ev) => {
        if (ev.type === "assistant.message") traceTexts.push(ev.text);
      },
      onReplyText: (text) => {
        finalReply = text;
      },
    });

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(finalReply).toBe("正式结论：steer=false");
    expect(finalReply).not.toContain("我先只读核对源码");
    expect(traceTexts).toEqual(["我先只读核对源码。", "正式结论：steer=false"]);
  });

  test("ACP advertises form elicitation, handles elicitation/create round-trip, and keeps substantive answer emitted before question tool", async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-acp-elicit-"));
    tempDirs.push(scriptDir);
    const mockScript = path.join(scriptDir, "mock-acp-elicit.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sawFormCap = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 801 && !msg.method) {
    const choice = msg.result?.action === "accept" ? msg.result?.content?.scope : "cancelled";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-q", status: "completed", rawOutput: choice } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已收到你的选择：" + choice + "（cap=" + sawFormCap + "）" } } },
    });
    send({ jsonrpc: "2.0", id: globalThis.__promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "initialize") {
    sawFormCap = Boolean(msg.params?.clientCapabilities?.elicitation?.form);
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_elicit", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    globalThis.__promptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先核对源码。" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "tool_call", toolCallId: "tc-read", title: "read", kind: "read", rawInput: { path: "spec.md" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-read", status: "completed", rawOutput: "ok" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## 结论先说\\n\\n- 选项 A：最小方案\\n- 选项 B：保留实时刷新" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_elicit", update: { sessionUpdate: "tool_call", toolCallId: "tc-q", title: "question", kind: "other", rawInput: {} } },
    });
    send({
      jsonrpc: "2.0",
      id: 801,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "ses_elicit",
        toolCallId: "tc-q",
        message: "请选择收敛方案",
        requestedSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              title: "方案",
              oneOf: [
                { const: "A", title: "A. 最小方案" },
                { const: "B", title: "B. 保留实时刷新" },
              ],
            },
          },
          required: ["scope"],
        },
      },
    });
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    let finalReply = "";
    const receivedPrompts: string[] = [];

    const handle = driveAcpProcess(
      child,
      {
        cwd: scriptDir,
        prompt: "分析方案",
        readOnly: true,
        onElicitationRequest: async (req) => {
          receivedPrompts.push(req.message);
          return { action: "accept", content: { scope: "A" } };
        },
        onReplyText: (text) => {
          finalReply = text;
        },
      },
      OPENCODE_ACP_PROFILE,
    );

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(receivedPrompts).toEqual(["请选择收敛方案"]);
    expect(finalReply).toContain("## 结论先说");
    expect(finalReply).toContain("已收到你的选择：A（cap=true）");
    expect(finalReply).not.toContain("我先核对源码");
  });
});
