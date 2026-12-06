import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import * as coreEngine from "../../src/core/engine.ts";
import * as coreThreads from "../../src/core/threads.ts";
import type { AgentRunRecord, RunTokenUsage } from "../../src/core/types.ts";
import { OPENCODE_ACP_PROFILE, QODERCN_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { headlessCliDriver, shouldFallbackToHeadless } from "../../src/hub/drivers/headless_driver.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry, rpcEligible } from "../../src/hub/drivers/registry.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverResolveContext,
} from "../../src/hub/drivers/types.ts";
import type { CustomCommandBuilder } from "../../src/hub/harness_cmd.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const registry = new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
const { createRequirement, initProject } = coreEngine;

let reservationGate: { wait: Promise<void>; entered(): void } | null = null;
const realStartAgentRunWithReservation = coreEngine.startAgentRunWithReservation;
mock.module("../../src/core/engine.ts", () => ({
  ...coreEngine,
  startAgentRunWithReservation: async (
    ...args: Parameters<typeof realStartAgentRunWithReservation>
  ): Promise<Awaited<ReturnType<typeof realStartAgentRunWithReservation>>> => {
    const gate = reservationGate;
    if (gate) {
      gate.entered();
      await gate.wait;
    }
    return realStartAgentRunWithReservation(...args);
  },
}));

let threadReservationGate: { wait: Promise<void>; entered(): void } | null = null;
const realRecordThreadAgentRunWithReservation = coreThreads.recordThreadAgentRunWithReservation;
mock.module("../../src/core/threads.ts", () => ({
  ...coreThreads,
  recordThreadAgentRunWithReservation: async (
    ...args: Parameters<typeof realRecordThreadAgentRunWithReservation>
  ): Promise<Awaited<ReturnType<typeof realRecordThreadAgentRunWithReservation>>> => {
    const gate = threadReservationGate;
    if (gate) {
      gate.entered();
      await gate.wait;
    }
    return realRecordThreadAgentRunWithReservation(...args);
  },
}));

afterEach(() => {
  reservationGate = null;
  threadReservationGate = null;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  mock.restore();
});

function makeContext(overrides: Partial<DriverResolveContext> = {}): DriverResolveContext {
  return {
    target: { harness: "opencode", model: "claude-sonnet" },
    action: "ask",
    structuredJsonEnabled: true,
    rpcFallbackHarnesses: new Set(),
    commandBuilderAvailable: false,
    built: { command: "opencode", args: ["run", "prompt"], displayCommand: "opencode run prompt" },
    ...overrides,
  };
}

function makeHarnessInfo(harness: HarnessInfo["id"], executable: string): HarnessInfo {
  return {
    id: harness,
    label: harness,
    subscription: "test",
    installed: true,
    executable,
    models: [{ id: "test-model", label: "Test", tier: "balanced", source: "detected" }],
    defaultModel: "test-model",
    detectedAt: Date.now(),
  };
}

function makeFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  close(code: number | null): void;
} {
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
  return {
    child: emitter as unknown as ChildProcess,
    stdout,
    stderr,
    close: (code) => emitter.emit("close", code),
  };
}

function makeAttachOptions(overrides: Partial<DriverAttachOptions> = {}): DriverAttachOptions {
  return {
    harness: "opencode",
    cwd: process.cwd(),
    prompt: "ping",
    model: "test-model",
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
    ...overrides,
  };
}

const HEADLESS_CAPABILITIES: DriverCapabilities = {
  steerMode: "none",
  interactiveApproval: false,
  tokenStreaming: false,
  nativeResume: false,
  osSandbox: "none",
};

describe("hub/run_drivers", () => {
  test("registry resolves protocol drivers for all five actions and keeps agy/omp on headless", () => {
    const actions = ["ask", "design", "implement", "fix", "review"] as const;
    for (const action of actions) {
      expect(registry.resolve(makeContext({ action })).driver.id).toBe("acp");
      expect(
        registry.resolve(makeContext({ target: { harness: "qodercn", model: "test-model" }, action })).driver.id,
      ).toBe("acp");
      expect(
        registry.resolve(makeContext({ target: { harness: "codex", model: "gpt-5.4" }, action })).driver.id,
      ).toBe("codex_app_server");
      expect(
        registry.resolve(makeContext({ target: { harness: "agy", model: "gemini" }, action })).driver.id,
      ).toBe("headless_cli");
      expect(
        registry.resolve(makeContext({ target: { harness: "omp", model: "omp-x" }, action })).driver.id,
      ).toBe("headless_cli");
    }

    const codexPlan = registry.resolve(
      makeContext({ target: { harness: "codex", model: "gpt-5.4" } }),
    );
    expect(codexPlan.spawn.command).toBe("codex");
    expect(codexPlan.spawn.args).toEqual(["app-server", "--stdio"]);

    expect(registry.resolve(makeContext({ disableRpcStdio: true })).driver.id).toBe("headless_cli");
    expect(registry.resolve(makeContext({ structuredJsonEnabled: false })).driver.id).toBe("headless_cli");
    expect(registry.resolve(makeContext({ commandBuilderAvailable: true })).driver.id).toBe("headless_cli");
    expect(
      registry.resolve(makeContext({ rpcFallbackHarnesses: new Set(["opencode"]) })).driver.id,
    ).toBe("headless_cli");
    expect(
      registry.resolve(
        makeContext({ target: { harness: "qodercn", model: "test-model" }, rpcFallbackHarnesses: new Set(["qodercn"]) }),
      ).driver.id,
    ).toBe("headless_cli");
  });

  test("registry honours executable overrides and keeps display commands equal to real argv", () => {
    const acpPlan = registry.resolve(
      makeContext({
        targetHarnessInfo: makeHarnessInfo("opencode", "/opt/opencode"),
        resumedSessionId: "sess-1",
      }),
    );
    expect(acpPlan.spawn.command).toBe("/opt/opencode");
    expect(acpPlan.spawn.args).toEqual(["acp"]);
    expect(acpPlan.spawn.displayCommand).toBe("/opt/opencode acp --resume sess-1");
    expect(acpPlan.spawn.stdioPipe).toBe(true);

    const codexPlan = registry.resolve(
      makeContext({
        target: { harness: "codex", model: "gpt-5.4" },
        targetHarnessInfo: makeHarnessInfo("codex", "/opt/codex"),
      }),
    );
    expect(codexPlan.spawn.command).toBe("/opt/codex");
    expect(codexPlan.spawn.displayCommand).toBe("/opt/codex app-server --stdio --model gpt-5.4");

    const built = { command: "custom", args: ["--flag"], displayCommand: "custom --flag" };
    const headlessPlan = registry.resolve(
      makeContext({ target: { harness: "agy", model: "gemini" }, built, action: "implement" }),
    );
    expect(headlessPlan.spawn).toEqual({
      command: "custom",
      args: ["--flag"],
      displayCommand: "custom --flag",
      stdioPipe: false,
    });
  });

  test("qodercn ACP carries isolation flags plus mapped model/effort and exempts special options", () => {
    const harness: HarnessInfo = {
      ...makeHarnessInfo("qodercn", "/opt/qodercn"),
      models: [
        { id: "DeepSeek-Flash", label: "DeepSeek Flash", tier: "balanced", source: "detected", supportedEfforts: ["low", "high"] },
        { id: "Auto", label: "Auto", tier: "balanced", source: "detected", supportedEfforts: [] },
        { id: "Fast", label: "Fast", tier: "fast", source: "detected", supportedEfforts: [] },
        { id: "Locked", label: "Locked", tier: "sota", source: "detected", supportedEfforts: ["high"], effortLocked: true },
      ],
    };
    const resolveQoder = (model: string, reasoningEffort?: "low" | "medium" | "high") =>
      registry.resolve(
        makeContext({
          target: { harness: "qodercn", model, ...(reasoningEffort ? { reasoningEffort } : {}) },
          targetHarnessInfo: harness,
          action: "design",
        }),
      );

    const mapped = resolveQoder("DeepSeek-Flash", "high");
    expect(mapped.driver.id).toBe("acp");
    expect(mapped.spawn.args).toEqual([
      "--acp",
      "--setting-sources",
      "project,local",
      "-m",
      "DeepSeek-Flash",
      "--reasoning-effort",
      "high",
    ]);
    expect(mapped.spawn.displayCommand).toBe(
      "/opt/qodercn --acp --setting-sources project,local -m DeepSeek-Flash --reasoning-effort high",
    );

    // Auto 不作为具体模型下发，思考深度也一并不下发。
    expect(resolveQoder("Auto", "high").spawn.args).toEqual([
      "--acp",
      "--setting-sources",
      "project,local",
    ]);
    // Fast 同样属于特殊档位，不作为具体模型 ID 下发，并豁免思考深度。
    expect(resolveQoder("Fast", "high").spawn.args).toEqual([
      "--acp",
      "--setting-sources",
      "project,local",
    ]);
    // effortLocked 且不支持的思考深度不下发。
    expect(resolveQoder("Locked", "medium").spawn.args).toEqual([
      "--acp",
      "--setting-sources",
      "project,local",
      "-m",
      "Locked",
    ]);

    const noIsolation = registry.resolve(
      makeContext({
        target: { harness: "qodercn", model: "DeepSeek-Flash" },
        targetHarnessInfo: harness,
        action: "implement",
        isolateGlobalConfig: false,
      }),
    );
    expect(noIsolation.spawn.args).toEqual(["--acp", "-m", "DeepSeek-Flash"]);
    expect(QODERCN_ACP_PROFILE.supportedActions).toEqual(["ask", "design", "implement", "fix", "review"]);
  });

  test("rpcEligible mirrors the four legacy denial conditions", () => {
    expect(rpcEligible(makeContext())).toBe(true);
    expect(rpcEligible(makeContext({ structuredJsonEnabled: false }))).toBe(false);
    expect(rpcEligible(makeContext({ disableRpcStdio: true }))).toBe(false);
    expect(rpcEligible(makeContext({ commandBuilderAvailable: true }))).toBe(false);
    expect(rpcEligible(makeContext({ rpcFallbackHarnesses: new Set(["opencode"]) }))).toBe(false);
  });

  test("capability declarations stay honest for each driver", () => {
    const acpCaps = registry.resolve(makeContext()).capabilities;
    expect(acpCaps).toEqual({
      steerMode: "cancel_and_continue",
      interactiveApproval: true,
      tokenStreaming: true,
      nativeResume: true,
      osSandbox: "none",
    });

    const codexCaps = registry.resolve(makeContext({ target: { harness: "codex", model: "gpt-5.4" } }))
      .capabilities;
    expect(codexCaps).toEqual({
      steerMode: "native_mid_turn",
      interactiveApproval: true,
      tokenStreaming: true,
      nativeResume: true,
      osSandbox: "native",
    });

    expect(
      registry.resolve(makeContext({ target: { harness: "agy", model: "gemini" }, action: "review" })).capabilities,
    ).toEqual(HEADLESS_CAPABILITIES);
    expect(
      registry.resolve(
        makeContext({ target: { harness: "agy", model: "gemini" }, action: "review", resumedSessionId: "sess-2" }),
      ).capabilities.nativeResume,
    ).toBe(true);
    expect(OPENCODE_ACP_PROFILE.supportedActions).toEqual(["ask", "design", "implement", "fix", "review"]);
  });

  test("headless driver parses stdout lines, maps adapter results, buffers reply tail, and flushes tails", async () => {
    const fake = makeFakeChild();
    const deltas: Array<{ channel: string; delta: string }> = [];
    const traceEvents: Array<{ type: string; usage?: RunTokenUsage }> = [];
    const replyParts: string[] = [];
    const displayParts: string[] = [];
    let sessionId: string | undefined;
    const effective: Array<{ model?: string; fallback?: boolean }> = [];

    const session = headlessCliDriver.attach(
      fake.child,
      makeAttachOptions({
        onSessionId: (id) => {
          sessionId = id;
        },
        onDelta: (channel, delta) => deltas.push({ channel, delta }),
        onTraceEvent: (ev) => traceEvents.push(ev),
        onReplyText: (text) => replyParts.push(text),
        onDisplayText: (text) => displayParts.push(text),
        onEffectiveModel: (update) => effective.push(update),
      }),
    );

    expect(session.driverId).toBe("headless_cli");
    expect(session.capabilities).toEqual(HEADLESS_CAPABILITIES);

    fake.stdout.write('{"type":"reasoning_delta","sessionID":"S1","delta":"思考"}\n');
    fake.stdout.write('{"type":"text_delta","sessionID":"S1","delta":"你好"}\n');
    fake.stdout.write(
      '{"type":"tool_use","sessionID":"S1","part":{"tool":"bash","callID":"c1","state":{"status":"completed","output":"ok"}}}\n',
    );
    fake.stdout.write(
      '{"type":"step_finish","sessionID":"S1","part":{"tokens":{"input":10,"output":5},"cost":0.01}}\n',
    );
    fake.stdout.write('{"type":"text","sessionID":"S1","part":{"text":"完整回答"}}\n');
    fake.stdout.write("未换行尾行");
    await new Promise((resolve) => setTimeout(resolve, 5));

    session.flush();
    session.flush(); // 幂等：重复冲刷不应重复追加尾行。
    expect(session.readReplyTail()).toBe("未换行尾行");

    fake.close(0);
    const result = await session.done;

    expect(result).toEqual({ exitCode: 0 });
    expect(sessionId).toBe("S1");
    expect(deltas).toEqual([
      { channel: "thinking", delta: "思考" },
      { channel: "text", delta: "你好" },
    ]);
    expect(traceEvents.map((ev) => ev.type)).toContain("tool.start");
    expect(traceEvents.map((ev) => ev.type)).toContain("tool.end");
    expect(traceEvents.map((ev) => ev.type)).toContain("assistant.message");
    expect(traceEvents.map((ev) => ev.type)).toContain("turn.end");
    expect(traceEvents.find((ev) => ev.type === "turn.end")?.usage?.totalTokens).toBe(15);
    expect(replyParts).toContain("完整回答");
    expect(displayParts).toContain("完整回答\n");
    expect(effective).toEqual([]);
  });

  test("headless driver maps authoritative totals and effective model from adapters", async () => {
    const fake = makeFakeChild();
    const totals: Array<{ usage?: RunTokenUsage; costUsd?: number; turnsCount?: number }> = [];
    const effective: Array<{ model?: string; fallback?: boolean }> = [];

    const session = headlessCliDriver.attach(
      fake.child,
      makeAttachOptions({
        harness: "qodercn",
        onAuthoritativeTotals: (value) => totals.push(value),
        onEffectiveModel: (update) => effective.push(update),
      }),
    );

    fake.stdout.write(
      '{"type":"result","result":"DONE","usage":{"input_tokens":10,"output_tokens":5},"total_cost_usd":0.02,"num_turns":2}\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    fake.close(0);
    await session.done;

    expect(totals).toHaveLength(1);
    expect(totals[0]?.usage?.totalTokens).toBe(15);
    expect(totals[0]?.costUsd).toBe(0.02);
    expect(totals[0]?.turnsCount).toBe(2);
    expect(effective).toEqual([]);
  });

  test("shouldFallbackToHeadless only fires for a genuine early handshake failure", () => {
    const base = {
      rpcStdio: true,
      cancelled: false,
      timedOut: false,
      exitCode: 1,
      handshakeFailed: true,
    };
    expect(shouldFallbackToHeadless(base)).toBe(true);
    expect(shouldFallbackToHeadless({ ...base, handshakeFailed: false })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, cancelled: true })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, timedOut: true })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, disableRpcStdio: true })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, spawnErr: "ENOENT" })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, exitCode: 0 })).toBe(false);
    expect(shouldFallbackToHeadless({ ...base, rpcStdio: false })).toBe(false);
  });

  test("HubExecutor exposes capabilities on agent.run.started and getActiveRuns for headless runs", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-run-drivers-"));
    tempDirs.push(repo);
    await initProject(repo, {
      name: "RunDrivers",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });
    await createRequirement(repo, { goal: "验证运行驱动能力声明" });

    const commandBuilder: CustomCommandBuilder = () => ({
      command: process.execPath,
      args: ["-e", "console.log('BUILDER_OK')"],
      displayCommand: "mock-builder",
    });

    const { HubExecutor } = await import("../../src/hub/executor.ts");
    const executor = new HubExecutor({
      initialHarnesses: [makeHarnessInfo("opencode", "opencode")],
      commandBuilder,
    });

    let startedCapabilities: DriverCapabilities | undefined;
    let activeCapabilities: DriverCapabilities | undefined;
    let activeRun: (AgentRunRecord & { capabilities: DriverCapabilities }) | undefined;
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("headless ask run did not finish")), 15_000);
      executor.subscribe((ev) => {
        if (ev.type === "agent.run.started") {
          startedCapabilities = ev.capabilities;
        }
        if (ev.type === "agent.run.finished") {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "opencode",
      model: "test-model",
      message: "ping",
      forcePlainText: true,
    });
    activeRun = executor.getActiveRuns(repo)[0] as typeof activeRun;
    activeCapabilities = activeRun?.capabilities;

    await finished;

    expect(startedCapabilities).toEqual(HEADLESS_CAPABILITIES);
    expect(activeCapabilities).toEqual(HEADLESS_CAPABILITIES);
    expect(executor.getActiveRuns(repo)).toEqual([]);
  });

  test("driver plan resolves after async preparation so a fallback marker added while waiting applies before spawn", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-run-driver-timing-"));
    tempDirs.push(repo);
    await initProject(repo, {
      name: "RunDriverTiming",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });
    await createRequirement(repo, { goal: "验证并发降级标记在启动前生效" });

    const fakeOpencode = path.join(repo, ".mock-opencode.sh");
    fs.writeFileSync(
      fakeOpencode,
      `#!/usr/bin/env bash
if [ "$1" = "acp" ]; then
  echo "acp protocol should not be selected after fallback" >&2
  exit 3
fi
echo '{"type":"step_finish","part":{"tokens":{"input":1,"output":1},"cost":0}}'
echo '{"type":"text","part":{"text":"HEADLESS_AFTER_FALLBACK"}}'
`,
      { mode: 0o755 },
    );

    const { HubExecutor } = await import("../../src/hub/executor.ts");
    const executor = new HubExecutor({
      initialHarnesses: [makeHarnessInfo("opencode", fakeOpencode)],
    });

    let releaseReservation!: () => void;
    const reservationWait = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    let signalReservationEntered!: () => void;
    const reservationEntered = new Promise<void>((resolve) => {
      signalReservationEntered = resolve;
    });
    reservationGate = { wait: reservationWait, entered: signalReservationEntered };

    let startedCapabilities: DriverCapabilities | undefined;
    let startedRunId: string | undefined;
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("concurrent fallback ask run did not finish")), 15_000);
      executor.subscribe((ev) => {
        if (ev.type === "agent.run.started") {
          startedCapabilities = ev.capabilities;
          startedRunId = ev.runId;
        }
        if (ev.type === "agent.run.finished") {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const runPromise = executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "ask",
      harness: "opencode",
      model: "test-model",
    });

    // 模拟另一并发轮次在本轮异步预留期间完成握手失败降级。
    await reservationEntered;
    (executor as unknown as { rpcFallbackHarnesses: Set<string> }).rpcFallbackHarnesses.add("opencode");
    releaseReservation();

    await finished;
    await runPromise;

    expect(startedCapabilities).toEqual(HEADLESS_CAPABILITIES);
    expect(startedRunId).toBeTruthy();
    const firstLogLine = (executor.getLiveLog(startedRunId!) ?? "").split("\n")[0] ?? "";
    expect(firstLogLine).toBe(
      `$ ${fakeOpencode} run --format json --standalone --model test-model`,
    );
  });

  test("thread driver plan also resolves after record reservation so a late fallback marker wins", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thread-driver-timing-"));
    tempDirs.push(repo);
    await initProject(repo, {
      name: "ThreadDriverTiming",
      privacyMode: "local",
      routing: buildInitialProjectRouting(),
    });

    const fakeOpencode = path.join(repo, ".mock-opencode.sh");
    fs.writeFileSync(
      fakeOpencode,
      `#!/usr/bin/env bash
if [ "$1" = "acp" ]; then
  echo "acp protocol should not be selected after fallback" >&2
  exit 3
fi
echo '{"type":"text","part":{"text":"THREAD_HEADLESS_AFTER_FALLBACK"}}'
`,
      { mode: 0o755 },
    );

    const { HubExecutor } = await import("../../src/hub/executor.ts");
    const thread = await coreThreads.createProjectThread(repo);
    const executor = new HubExecutor({
      initialHarnesses: [makeHarnessInfo("opencode", fakeOpencode)],
    });

    let releaseReservation!: () => void;
    const reservationWait = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    let signalReservationEntered!: () => void;
    const reservationEntered = new Promise<void>((resolve) => {
      signalReservationEntered = resolve;
    });
    threadReservationGate = { wait: reservationWait, entered: signalReservationEntered };

    let startedCapabilities: DriverCapabilities | undefined;
    let startedRunId: string | undefined;
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("concurrent fallback thread run did not finish")), 15_000);
      executor.subscribe((ev) => {
        if (ev.type === "agent.run.started") {
          startedCapabilities = ev.capabilities;
          startedRunId = ev.runId;
        }
        if (ev.type === "agent.run.finished") {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const runPromise = executor.startThreadRun({
      root: repo,
      threadId: thread.id,
      message: "ping",
      harness: "opencode",
      model: "test-model",
    });

    await reservationEntered;
    (executor as unknown as { rpcFallbackHarnesses: Set<string> }).rpcFallbackHarnesses.add("opencode");
    releaseReservation();

    await finished;
    await runPromise;

    expect(startedCapabilities).toEqual(HEADLESS_CAPABILITIES);
    expect(startedRunId).toBeTruthy();
    const firstLogLine = (executor.getLiveLog(startedRunId!) ?? "").split("\n")[0] ?? "";
    expect(firstLogLine).toBe(
      `$ ${fakeOpencode} run --format json --standalone --model test-model`,
    );
  });
});
