import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { createRequirement, getRequirement, initProject } from "../../src/core/engine.ts";
import type { AgentAction, ReasoningEffort, RunTokenUsage } from "../../src/core/types.ts";
import { OPENCODE_ACP_PROFILE, QODERCN_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { shouldFallbackToHeadless } from "../../src/hub/drivers/headless_driver.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverResolveContext,
  RunPermissionPolicy,
} from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildHarnessIsolationArgs, buildHarnessIsolationEnv, buildHarnessSessionEnv } from "../../src/hub/harness_cmd.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const registry = new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
const ALL_ACTIONS: readonly AgentAction[] = ["ask", "design", "implement", "fix", "review"];
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`场景在 ${ms}ms 内未结束`)), ms)),
  ]);
}

const ACP_CAPABILITIES: DriverCapabilities = {
  steerMode: "cancel_and_continue",
  interactiveApproval: true,
  tokenStreaming: true,
  nativeResume: true,
};

const CODEX_CAPABILITIES: DriverCapabilities = {
  steerMode: "native_mid_turn",
  interactiveApproval: true,
  tokenStreaming: true,
  nativeResume: true,
  osSandbox: "native",
};

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function createFakeChild(
  onMessage: (msg: RpcMessage, reply: (payload: Record<string, unknown>) => void) => void,
): { child: ChildProcess; send: (payload: Record<string, unknown>) => void; close: (code: number) => void } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    pid: number;
  };
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.stdin = stdin;
  emitter.pid = process.pid;

  const send = (payload: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  const close = (code: number) => {
    emitter.emit("close", code);
  };

  let lineBuf = "";
  stdin.on("data", (chunk: Buffer) => {
    lineBuf += chunk.toString("utf8");
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      onMessage(JSON.parse(line) as RpcMessage, send);
    }
  });

  return { child: emitter as unknown as ChildProcess, send, close };
}

function makeHarnessInfo(
  harness: HarnessInfo["id"],
  model: string,
  options: { efforts?: ReasoningEffort[]; effortLocked?: boolean } = {},
): HarnessInfo {
  return {
    id: harness,
    label: harness,
    subscription: "test",
    installed: true,
    executable: harness,
    models: [
      {
        id: model,
        label: model,
        tier: "balanced",
        source: "detected",
        ...(options.efforts ? { supportedEfforts: options.efforts } : {}),
        ...(options.effortLocked ? { effortLocked: true } : {}),
      },
    ],
    defaultModel: model,
    detectedAt: Date.now(),
  };
}

function makeAttachOptions(overrides: Partial<DriverAttachOptions> = {}): DriverAttachOptions {
  return {
    harness: "opencode",
    cwd: process.cwd(),
    prompt: "ping",
    model: "target/model",
    readOnly: true,
    structuredJsonEnabled: true,
    onActivity: () => {},
    onSessionId: () => {},
    onDelta: () => {},
    onTraceEvent: () => {},
    onAuthoritativeTotals: () => {},
    onReplyText: () => {},
    onDisplayText: () => {},
    onWarning: () => {},
    onEffectiveModel: () => {},
    ...overrides,
  };
}

function permissionPolicyFor(action: AgentAction, isDesignReview: boolean): RunPermissionPolicy {
  if (action === "ask" || (action === "review" && isDesignReview)) return "read_only";
  if (action === "review") return "active_review";
  return "write";
}

interface AcpScenarioOptions {
  harness?: "opencode" | "qodercn";
  model?: string;
  reasoningEffort?: ReasoningEffort;
  action?: AgentAction;
  permissionPolicy?: RunPermissionPolicy;
  configOptions?: Array<Record<string, unknown>>;
  modelEfforts?: ReasoningEffort[];
  effortLocked?: boolean;
  newSessionError?: boolean;
  promptError?: boolean;
  promptUsage?: "with" | "none";
  resumedSessionId?: string;
  /** 模拟会话恢复时进程立即退出（传输中断）。 */
  resumeDisconnect?: boolean;
  /** 覆盖 usage_update 的上下文值序列，用于验证运行中实时上报与峰值。 */
  usageUpdates?: Array<{ used: number; usage?: Record<string, unknown> }>;
}

interface AcpScenarioResult {
  exitCode: number | null;
  sessionId?: string;
  handshakeFailed?: boolean;
  deltas: Array<{ channel: string; delta: string }>;
  traceEvents: Array<{ type: string; usage?: RunTokenUsage; contextTokens?: number }>;
  usage?: RunTokenUsage;
  reply: string;
  warnings: string[];
  configSets: string[];
  permissionOutcomes: string[];
  contextUsages: Array<{ contextTokens?: number; usage?: RunTokenUsage }>;
}

async function runAcpScenario(options: AcpScenarioOptions = {}): Promise<AcpScenarioResult> {
  const harness = options.harness ?? "opencode";
  const model = options.model ?? "target/model";
  const action = options.action ?? "ask";
  const policy = options.permissionPolicy ?? permissionPolicyFor(action, false);

  const configSets: string[] = [];
  const permissionOutcomes: string[] = [];

  const defaultConfigOptions: Array<Record<string, unknown>> = [
    {
      id: "model",
      category: "model",
      currentValue: model,
      options: [{ value: model }],
    },
    {
      id: "reasoning_effort",
      category: "reasoning",
      currentValue: options.reasoningEffort ?? "low",
      options: [{ value: "low" }, { value: "high" }],
    },
  ];

  let closeChild: (code: number) => void = () => {};
  const fake = createFakeChild((msg, reply) => {
    if (msg.id !== undefined && msg.method === undefined) {
      const idx = Number(msg.id) - 901;
      if (idx >= 0 && idx < 3) {
        const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
        permissionOutcomes[idx] = outcome ?? "none";
      }
      return;
    }
    const params = msg.params ?? {};
    switch (msg.method) {
      case "initialize":
        reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        return;
      case "session/resume":
        if (options.resumeDisconnect) {
          closeChild(1);
          return;
        }
        reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "expired" } });
        return;
      case "session/new":
        if (options.newSessionError) {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session/new failed" } });
        } else {
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "ses-fake", configOptions: options.configOptions ?? defaultConfigOptions },
          });
        }
        return;
      case "session/set_config_option":
        configSets.push(`${String(params.configId)}=${String(params.value)}`);
        reply({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      case "session/prompt": {
        if (options.promptError) {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "prompt failed" } });
          return;
        }
        const promptId = msg.id;
        const requestIds = [901, 902, 903];
        permissionOutcomes.length = 0;
        for (const rid of requestIds) permissionOutcomes.push("pending");

        reply({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "ses-fake", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考片段" } } },
        });
        reply({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses-fake",
            update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read", kind: "read", rawInput: { path: "README.md" } },
          },
        });
        reply({
          jsonrpc: "2.0",
          id: 901,
          method: "session/request_permission",
          params: {
            sessionId: "ses-fake",
            toolCall: { toolCallId: "tc-write", title: "edit", kind: "edit" },
            options: [{ optionId: "allow_once", kind: "allow_once" }],
          },
        });
        reply({
          jsonrpc: "2.0",
          id: 902,
          method: "session/request_permission",
          params: {
            sessionId: "ses-fake",
            toolCall: { toolCallId: "tc-exec", title: "bash", kind: "execute" },
            options: [{ optionId: "allow_once", kind: "allow_once" }],
          },
        });
        reply({
          jsonrpc: "2.0",
          id: 903,
          method: "session/request_permission",
          params: {
            sessionId: "ses-fake",
            toolCall: { toolCallId: "tc-read", title: "read", kind: "read" },
            options: [{ optionId: "allow_once", kind: "allow_once" }],
          },
        });
        setTimeout(() => {
          const usageUpdates =
            options.usageUpdates ?? [
              {
                used: 321,
                usage: { inputTokens: 1000, cachedReadTokens: 600, outputTokens: 50, thoughtTokens: 20 },
              },
            ];
          for (const update of usageUpdates) {
            reply({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "ses-fake",
                update: {
                  sessionUpdate: "usage_update",
                  used: update.used,
                  ...(update.usage ? { usage: update.usage } : {}),
                },
              },
            });
          }
          reply({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses-fake",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-1",
                status: "completed",
                rawOutput: "ok",
              },
            },
          });
          reply({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses-fake",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `回复|cfg=${configSets.join(",")}|perm=${permissionOutcomes.join(",")}` },
              },
            },
          });
          reply({
            jsonrpc: "2.0",
            id: promptId,
            result: {
              stopReason: "end_turn",
              ...(options.promptUsage === "none"
                ? {}
                : { usage: { totalTokens: 400, inputTokens: 300, cachedReadTokens: 200, outputTokens: 100 } }),
            },
          });
        }, 15);
        return;
      }
      default:
        return;
    }
  });

  closeChild = fake.close;

  const deltas: Array<{ channel: string; delta: string }> = [];
  const traceEvents: Array<{ type: string; usage?: RunTokenUsage; contextTokens?: number }> = [];
  const warnings: string[] = [];
  const contextUsages: Array<{ contextTokens?: number; usage?: RunTokenUsage }> = [];
  let usage: RunTokenUsage | undefined;
  let reply = "";

  const targetHarnessInfo = makeHarnessInfo(harness, model, {
    ...(options.modelEfforts ? { efforts: options.modelEfforts } : {}),
    ...(options.effortLocked ? { effortLocked: true } : {}),
  });

  const plan = registry.resolve({
    target: { harness, model, ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) },
    action,
    structuredJsonEnabled: true,
    rpcFallbackHarnesses: new Set(),
    commandBuilderAvailable: false,
    targetHarnessInfo,
    built: { command: harness, args: [], displayCommand: harness },
    ...(options.resumedSessionId ? { resumedSessionId: options.resumedSessionId } : {}),
  });
  expect(plan.driver.id).toBe("acp");

  const session = plan.driver.attach(
    fake.child,
    makeAttachOptions({
      harness,
      model,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.resumedSessionId ? { resumedSessionId: options.resumedSessionId } : {}),
      readOnly: policy === "read_only",
      permissionPolicy: policy,
      onDelta: (channel, delta) => deltas.push({ channel, delta }),
      onTraceEvent: (ev) => traceEvents.push(ev as { type: string; usage?: RunTokenUsage; contextTokens?: number }),
      onContextUsage: (update) => contextUsages.push(update),
      onAuthoritativeTotals: ({ usage: value }) => {
        usage = value;
      },
      onReplyText: (text) => {
        reply = text;
      },
      onWarning: (line) => warnings.push(line),
    }),
  );

  const result = await session.done;
  return {
    exitCode: result.exitCode,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    ...(result.handshakeFailed !== undefined ? { handshakeFailed: result.handshakeFailed } : {}),
    deltas,
    traceEvents,
    ...(usage ? { usage } : {}),
    reply,
    warnings,
    configSets,
    permissionOutcomes,
    contextUsages,
  };
}

interface CodexScenarioOptions {
  action?: AgentAction;
  permissionPolicy?: RunPermissionPolicy;
  threadStartError?: boolean;
  turnStartError?: boolean;
  resumedSessionId?: string;
  /** 模拟会话恢复时进程立即退出（传输中断）。 */
  resumeDisconnect?: boolean;
  lastInputTokens?: number;
}

interface CodexScenarioResult {
  exitCode: number | null;
  handshakeFailed?: boolean;
  sandbox: string;
  approvalPolicy: string;
  turnApprovalPolicy: string;
  commandDecision: string;
  fileDecision: string;
  reply: string;
  contextUsages: Array<{ contextTokens?: number; usage?: RunTokenUsage }>;
}

async function runCodexScenario(options: CodexScenarioOptions = {}): Promise<CodexScenarioResult> {
  const action = options.action ?? "ask";
  const policy = options.permissionPolicy ?? permissionPolicyFor(action, false);
  const captured = {
    sandbox: "",
    approvalPolicy: "",
    turnApprovalPolicy: "",
    commandDecision: "pending",
    fileDecision: "pending",
  };
  const contextUsages: Array<{ contextTokens?: number; usage?: RunTokenUsage }> = [];

  let closeChild: (code: number) => void = () => {};
  const fake = createFakeChild((msg, reply) => {
    if (msg.id !== undefined && msg.method === undefined) {
      if (msg.id === 88) captured.fileDecision = String((msg.result as { decision?: string } | undefined)?.decision);
      if (msg.id === 89) captured.commandDecision = String((msg.result as { decision?: string } | undefined)?.decision);
      return;
    }
    switch (msg.method) {
      case "initialize":
        reply({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-mock" } });
        return;
      case "thread/resume":
        if (options.resumeDisconnect) {
          closeChild(1);
          return;
        }
        reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "thread not found" } });
        return;
      case "thread/start":
        if (options.threadStartError) {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "thread/start failed" } });
          return;
        }
        captured.sandbox = String((msg.params ?? {}).sandbox ?? "");
        captured.approvalPolicy = String((msg.params ?? {}).approvalPolicy ?? "");
        reply({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-fake" } } });
        return;
      case "turn/start": {
        if (options.turnStartError) {
          reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "turn/start failed" } });
          return;
        }
        captured.turnApprovalPolicy = String((msg.params ?? {}).approvalPolicy ?? "");
        reply({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-fake" } } });
        reply({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-fake", turn: { id: "turn-fake" } } });
        reply({
          jsonrpc: "2.0",
          method: "item/reasoning/summaryTextDelta",
          params: { threadId: "thr-fake", turnId: "turn-fake", itemId: "rs-1", delta: "推理片段" },
        });
        reply({
          jsonrpc: "2.0",
          id: 88,
          method: "item/fileChange/requestApproval",
          params: { threadId: "thr-fake", turnId: "turn-fake", itemId: "fc-1" },
        });
        reply({
          jsonrpc: "2.0",
          id: 89,
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thr-fake", turnId: "turn-fake", itemId: "cmd-1" },
        });
        setTimeout(() => {
          const text = `sandbox=${captured.sandbox}|cmd=${captured.commandDecision}|file=${captured.fileDecision}`;
          reply({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-fake", turnId: "turn-fake", itemId: "msg-1", delta: text } });
          reply({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: "thr-fake",
              turnId: "turn-fake",
              item: { id: "msg-1", type: "agentMessage", text },
            },
          });
          reply({
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thr-fake",
              turnId: "turn-fake",
              tokenUsage: {
                total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, totalTokens: 110 },
                ...(options.lastInputTokens ? { last: { inputTokens: options.lastInputTokens } } : {}),
              },
            },
          });
          reply({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-fake", turn: { id: "turn-fake", status: "completed" } } });
        }, 15);
        return;
      }
      default:
        return;
    }
  });

  closeChild = fake.close;

  let reply = "";
  const targetHarnessInfo = makeHarnessInfo("codex", "gpt-test");
  const plan = registry.resolve({
    target: { harness: "codex", model: "gpt-test" },
    action,
    structuredJsonEnabled: true,
    rpcFallbackHarnesses: new Set(),
    commandBuilderAvailable: false,
    targetHarnessInfo,
    built: { command: "codex", args: [], displayCommand: "codex" },
    ...(options.resumedSessionId ? { resumedSessionId: options.resumedSessionId } : {}),
  });
  expect(plan.driver.id).toBe("codex_app_server");
  expect(plan.capabilities).toEqual(CODEX_CAPABILITIES);

  const session = plan.driver.attach(
    fake.child,
    makeAttachOptions({
      harness: "codex",
      model: "gpt-test",
      ...(options.resumedSessionId ? { resumedSessionId: options.resumedSessionId } : {}),
      readOnly: policy === "read_only",
      permissionPolicy: policy,
      onContextUsage: (update) => contextUsages.push(update),
      onReplyText: (text) => {
        reply = text;
      },
    }),
  );

  const result = await session.done;
  return {
    exitCode: result.exitCode,
    ...(result.handshakeFailed !== undefined ? { handshakeFailed: result.handshakeFailed } : {}),
    sandbox: captured.sandbox,
    approvalPolicy: captured.approvalPolicy,
    turnApprovalPolicy: captured.turnApprovalPolicy,
    commandDecision: captured.commandDecision,
    fileDecision: captured.fileDecision,
    reply,
    contextUsages,
  };
}

describe("hub/protocol_parity", () => {
  test("ACP protocol link completes for all five actions across opencode and qodercn", async () => {
    for (const harness of ["opencode", "qodercn"] as const) {
      for (const action of ALL_ACTIONS) {
        const scenario = await runAcpScenario({ harness, action });
        expect(scenario.exitCode).toBe(0);
        expect(scenario.sessionId).toBe("ses-fake");
        expect(scenario.deltas.some((d) => d.channel === "thinking" && d.delta === "思考片段")).toBe(true);
        expect(scenario.deltas.some((d) => d.channel === "text" && d.delta.includes("回复"))).toBe(true);
        const types = scenario.traceEvents.map((ev) => ev.type);
        expect(types).toContain("turn.start");
        expect(types).toContain("tool.start");
        expect(types).toContain("tool.end");
        expect(types).toContain("assistant.message");
        expect(types).toContain("turn.end");
        const turnEnd = scenario.traceEvents.find((ev) => ev.type === "turn.end");
        expect(turnEnd?.contextTokens).toBe(321);
        expect(scenario.usage).toEqual({
          inputTokens: 300,
          uncachedInputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
          totalTokens: 400,
        });
      }
    }
  });

  test("Codex App Server completes all five actions with streaming and turn settlement", async () => {
    for (const action of ALL_ACTIONS) {
      const scenario = await runCodexScenario({ action });
      expect(scenario.exitCode).toBe(0);
      expect(scenario.reply).toContain("sandbox=");
      expect(scenario.reply).toContain("cmd=");
      expect(scenario.reply).toContain("file=");
      const expectedSandbox = action === "ask" ? "read-only" : "workspace-write";
      expect(scenario.approvalPolicy).toBe("on-request");
      expect(scenario.turnApprovalPolicy).toBe("on-request");
      if (action === "ask") {
        expect(scenario.sandbox).toBe("read-only");
      } else if (action === "review") {
        // 主动审查可执行命令取证，但文件变更仍拒绝。
        expect(scenario.sandbox).toBe("workspace-write");
        expect(scenario.commandDecision).toBe("accept");
        expect(scenario.fileDecision).toBe("decline");
      } else {
        expect(scenario.sandbox).toBe(expectedSandbox);
        expect(scenario.commandDecision).toBe("accept");
        expect(scenario.fileDecision).toBe("accept");
      }
    }
  });

  test("gate 1 isolation: qodercn keeps CLI isolation flags and opencode keeps env guards", () => {
    expect(buildHarnessIsolationArgs("qodercn")).toEqual(["--setting-sources", "project,local"]);
    expect(buildHarnessIsolationArgs("opencode")).toEqual([]);
    expect(buildHarnessIsolationArgs("qodercn", false)).toEqual([]);
    expect(buildHarnessIsolationEnv("opencode")).toEqual({ OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" });

    const guarded = JSON.parse(
      buildHarnessSessionEnv("opencode", { readOnly: true }).OPENCODE_CONFIG_CONTENT,
    ) as { tools?: Record<string, unknown> };
    expect(guarded.tools).toMatchObject({ write: false, edit: false, patch: false });

    const unguarded = JSON.parse(
      buildHarnessSessionEnv("opencode", { readOnly: false }).OPENCODE_CONFIG_CONTENT,
    ) as { tools?: Record<string, unknown> };
    expect(unguarded.tools?.write).toBeUndefined();

    expect(QODERCN_ACP_PROFILE.spawnArgs).toEqual(["--acp"]);
    expect(QODERCN_ACP_PROFILE.supportedActions).toEqual([...ALL_ACTIONS]);
    expect(OPENCODE_ACP_PROFILE.supportedActions).toEqual([...ALL_ACTIONS]);
  });

  test("gate 2 model mapping: config options are only set when different and supported", async () => {
    const mapped = await runAcpScenario({
      harness: "qodercn",
      model: "DeepSeek-Flash",
      reasoningEffort: "high",
      modelEfforts: ["low", "high"],
      action: "design",
      configOptions: [
        { id: "model", category: "model", currentValue: "stale/model", options: [{ value: "DeepSeek-Flash" }, { value: "stale/model" }] },
        { id: "reasoning_effort", category: "reasoning", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
      ],
    });
    expect(mapped.configSets).toEqual(["model=DeepSeek-Flash", "reasoning_effort=high"]);

    const auto = await runAcpScenario({
      harness: "qodercn",
      model: "Auto",
      reasoningEffort: "high",
      action: "design",
      configOptions: [
        { id: "model", category: "model", currentValue: "stale/model", options: [{ value: "DeepSeek-Flash" }] },
        { id: "reasoning_effort", category: "reasoning", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
      ],
    });
    expect(auto.configSets).toEqual([]);

    const fast = await runAcpScenario({
      harness: "qodercn",
      model: "Fast",
      reasoningEffort: "high",
      action: "design",
      configOptions: [
        { id: "model", category: "model", currentValue: "stale/model", options: [{ value: "Fast" }] },
        { id: "reasoning_effort", category: "reasoning", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
      ],
    });
    expect(fast.configSets).toEqual([]);

    const unsupported = await runAcpScenario({
      harness: "opencode",
      model: "unlisted/model",
      action: "ask",
      configOptions: [
        { id: "model", category: "model", currentValue: "stable/model", options: [{ value: "stable/model" }] },
      ],
    });
    expect(unsupported.configSets).toEqual([]);
    expect(unsupported.warnings.some((line) => line.includes("不支持模型"))).toBe(true);
  });

  test("gate 3 usage: cached tokens normalise without double counting and usage_update backs missing prompt usage", async () => {
    const scenario = await runAcpScenario({
      harness: "qodercn",
      model: "DeepSeek-Flash",
      action: "implement",
      promptUsage: "none",
    });
    expect(scenario.usage).toEqual({
      inputTokens: 1000,
      uncachedInputTokens: 400,
      cacheReadTokens: 600,
      cacheWriteTokens: 0,
      outputTokens: 50,
      reasoningTokens: 20,
      totalTokens: 1070,
    });
    const turnEnd = scenario.traceEvents.find((ev) => ev.type === "turn.end");
    expect(turnEnd?.contextTokens).toBe(321);
    expect(turnEnd?.usage?.totalTokens).toBe(1070);
  });

  test("gate 4 ACP permissions follow read_only / active_review / write matrix", async () => {
    const readOnly = await runAcpScenario({ action: "ask", permissionPolicy: "read_only" });
    expect(readOnly.permissionOutcomes).toEqual(["cancelled", "cancelled", "selected"]);

    const activeReview = await runAcpScenario({ action: "review", permissionPolicy: "active_review" });
    expect(activeReview.permissionOutcomes).toEqual(["cancelled", "selected", "selected"]);

    const write = await runAcpScenario({ action: "implement", permissionPolicy: "write" });
    expect(write.permissionOutcomes).toEqual(["selected", "selected", "selected"]);
  });

  test("gate 4 Codex permissions follow sandbox and approval matrix", async () => {
    const readOnly = await runCodexScenario({ action: "ask", permissionPolicy: "read_only" });
    expect(readOnly.sandbox).toBe("read-only");
    expect(readOnly.approvalPolicy).toBe("on-request");
    expect(readOnly.turnApprovalPolicy).toBe("on-request");
    expect(readOnly.commandDecision).toBe("decline");
    expect(readOnly.fileDecision).toBe("decline");

    const activeReview = await runCodexScenario({ action: "review", permissionPolicy: "active_review" });
    expect(activeReview.sandbox).toBe("workspace-write");
    expect(activeReview.approvalPolicy).toBe("on-request");
    expect(activeReview.turnApprovalPolicy).toBe("on-request");
    expect(activeReview.commandDecision).toBe("accept");
    expect(activeReview.fileDecision).toBe("decline");

    const write = await runCodexScenario({ action: "implement", permissionPolicy: "write" });
    expect(write.sandbox).toBe("workspace-write");
    expect(write.approvalPolicy).toBe("on-request");
    expect(write.turnApprovalPolicy).toBe("on-request");
    expect(write.commandDecision).toBe("accept");
    expect(write.fileDecision).toBe("accept");
  });

  test("handshake failures before the first prompt/turn degrade, later failures do not", async () => {
    const acpSessionFailure = await runAcpScenario({ action: "design", newSessionError: true });
    expect(acpSessionFailure.exitCode).toBe(1);
    expect(acpSessionFailure.handshakeFailed).toBe(true);

    const acpPromptFailure = await runAcpScenario({ action: "design", promptError: true });
    expect(acpPromptFailure.exitCode).toBe(1);
    expect(Boolean(acpPromptFailure.handshakeFailed)).toBe(false);

    const codexThreadFailure = await runCodexScenario({ action: "design", threadStartError: true });
    expect(codexThreadFailure.exitCode).toBe(1);
    expect(codexThreadFailure.handshakeFailed).toBe(true);

    const codexTurnFailure = await runCodexScenario({ action: "design", turnStartError: true });
    expect(codexTurnFailure.exitCode).toBe(1);
    expect(Boolean(codexTurnFailure.handshakeFailed)).toBe(false);
  });

  test("resume transport interruption settles as a handshake failure instead of hanging", async () => {
    const acp = await withTimeout(
      runAcpScenario({ action: "design", resumedSessionId: "ses-old", resumeDisconnect: true }),
      120,
    );
    expect(acp.exitCode).toBe(1);
    expect(acp.handshakeFailed).toBe(true);

    const codex = await withTimeout(
      runCodexScenario({ action: "design", resumedSessionId: "thr-old", resumeDisconnect: true }),
      120,
    );
    expect(codex.exitCode).toBe(1);
    expect(codex.handshakeFailed).toBe(true);

    // 握手失败不再受“必须 5 秒内结束”限制，由协议阶段决定是否降级。
    expect(
      shouldFallbackToHeadless({
        rpcStdio: true,
        cancelled: false,
        timedOut: false,
        exitCode: 1,
        handshakeFailed: true,
      }),
    ).toBe(true);
  });

  test("live context usage is reported during the run and peak survives final settlement", async () => {
    const acpLive = await runAcpScenario({
      harness: "qodercn",
      action: "implement",
      usageUpdates: [
        { used: 120000, usage: { inputTokens: 120000 } },
        { used: 30000, usage: { inputTokens: 30000 } },
      ],
    });
    expect(acpLive.contextUsages.map((u) => u.contextTokens)).toEqual([120000, 30000]);
    const acpTurnEnd = acpLive.traceEvents.find((ev) => ev.type === "turn.end");
    expect(acpTurnEnd?.contextTokens).toBe(30000);

    const codexLive = await runCodexScenario({ action: "implement", lastInputTokens: 120000 });
    expect(codexLive.contextUsages.some((u) => u.contextTokens === 120000)).toBe(true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-live-context-"));
    tempDirs.push(dir);
    const metricPeaks: Array<number | undefined> = [];
    const collector = new RunTraceCollector({
      runId: "RUN-LIVE-CONTEXT",
      action: "implement",
      traceFilePath: path.join(dir, "trace.jsonl"),
      startedAt: Date.now() - 1000,
      billingMode: "subscription",
      quotaPool: "qoder-cn",
      modelSpec: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: 200000, source: "builtin" },
      onMetrics: (metrics) => metricPeaks.push(metrics.peakContextTokens),
    });
    collector.observeContextUsage({ contextTokens: 120000 });
    expect(metricPeaks.at(-1)).toBe(120000);
    collector.observeContextUsage({ contextTokens: 30000 });
    expect(metricPeaks.at(-1)).toBe(120000);
    collector.append({
      type: "turn.end",
      turnIndex: 1,
      contextTokens: 30000,
      usage: {
        inputTokens: 30000,
        uncachedInputTokens: 30000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        totalTokens: 30100,
      },
    });
    expect(collector.snapshotMetrics().peakContextTokens).toBe(120000);
  });

  test("executor retries exactly once through headless after a protocol handshake failure", async () => {
    for (const harness of ["opencode", "qodercn", "codex"] as const) {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), `wb-parity-retry-${harness}-`));
      tempDirs.push(repo);
      await initProject(repo, { name: "ParityRetry", privacyMode: "local", routing: buildInitialProjectRouting() });
      await createRequirement(repo, { goal: "验证握手失败仅触发一次命令行重试" });

      const protocolArg = harness === "opencode" ? "acp" : harness === "qodercn" ? "--acp" : "app-server";
      const capturePath = path.join(repo, "invocations.txt");
      const fakeCli = path.join(repo, "fake-cli.sh");
      fs.writeFileSync(
        fakeCli,
        `#!/usr/bin/env bash
printf '%s\\n' "$1" >> ${JSON.stringify(capturePath)}
if [ "$1" = ${JSON.stringify(protocolArg)} ]; then
  exit 1
fi
echo '{"type":"text","part":{"text":"HEADLESS_OK"}}'
echo '{"type":"step_finish","part":{"tokens":{"input":1,"output":1},"cost":0}}'
echo '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"HEADLESS_OK"}}'
echo '{"type":"result","result":"HEADLESS_OK","usage":{"input_tokens":1,"output_tokens":1},"total_cost_usd":0,"num_turns":1}'
`,
        { mode: 0o755 },
      );

      const harnessInfo: HarnessInfo = {
        id: harness,
        label: harness,
        subscription: "test",
        installed: true,
        executable: fakeCli,
        models: [{ id: "test-model", tier: "balanced", source: "detected" }],
        defaultModel: "test-model",
        detectedAt: Date.now(),
      };
      const executor = new HubExecutor({ initialHarnesses: [harnessInfo] });

      let finishedCount = 0;
      const finished = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${harness} 未在预期内完成两次运行`)), 15_000);
        executor.subscribe((ev) => {
          if (ev.type !== "agent.run.finished") return;
          finishedCount += 1;
          if (finishedCount >= 2) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      await executor.startRun({
        root: repo,
        requirementId: "REQ-001",
        action: "ask",
        harness,
        model: "test-model",
      });
      await finished;

      expect(finishedCount).toBe(2);
      const invocations = fs
        .readFileSync(capturePath, "utf8")
        .split("\n")
        .filter(Boolean);
      expect(invocations).toHaveLength(2);
      expect(invocations[0]).toBe(protocolArg);
      expect(invocations[1]).not.toBe(protocolArg);

      const detail = getRequirement(repo, "REQ-001");
      expect(detail.state.agentRuns).toHaveLength(2);
      expect(detail.state.agentRuns?.[0]?.status).toBe("failed");
      expect(detail.state.agentRuns?.[0]?.errorSummary).toContain("降级");
      expect(detail.state.agentRuns?.[1]?.status).toBe("succeeded");
      expect(executor.getLiveLog(detail.state.agentRuns![1]!.id)).toContain("HEADLESS_OK");
    }
  });
});
