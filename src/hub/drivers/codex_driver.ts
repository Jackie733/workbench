import { driveCodexAppServerProcess, type CodexAppServerOptions } from "../codex_app_server.ts";
import { rpcEligible } from "./eligibility.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  HarnessRunDriver,
  RunDriverSession,
} from "./types.ts";

const CODEX_CAPABILITIES: DriverCapabilities = {
  steerMode: "native_mid_turn",
  interactiveApproval: true,
  tokenStreaming: true,
  nativeResume: true,
  osSandbox: "native",
};

export const codexAppServerDriver: HarnessRunDriver = {
  id: "codex_app_server",
  canHandle: (ctx) => ctx.target.harness === "codex" && rpcEligible(ctx),
  resolveSpawn: (ctx) => {
    const bin = ctx.targetHarnessInfo?.executable || "codex";
    return {
      command: bin,
      args: ["app-server", "--stdio"],
      displayCommand:
        `${bin} app-server --stdio --model ${ctx.target.model}` +
        (ctx.resumedSessionId ? ` --resume ${ctx.resumedSessionId}` : ""),
      stdioPipe: true,
    };
  },
  capabilities: () => CODEX_CAPABILITIES,
  attach: (child, options) => {
    const handle = driveCodexAppServerProcess(child, mapCodexAttachOptions(options));
    const session: RunDriverSession = {
      driverId: "codex_app_server",
      capabilities: CODEX_CAPABILITIES,
      done: handle.done,
      cancel: handle.cancel,
      steer: handle.steer,
      flush: () => {},
      readReplyTail: () => "",
    };
    return session;
  },
};

function mapCodexAttachOptions(options: DriverAttachOptions): CodexAppServerOptions {
  return {
    cwd: options.cwd,
    prompt: options.prompt,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    resumedSessionId: options.resumedSessionId,
    readOnly: options.readOnly,
    ...(options.permissionPolicy ? { permissionPolicy: options.permissionPolicy } : {}),
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options.writableRoots ? { writableRoots: options.writableRoots } : {}),
    onActivity: options.onActivity,
    onSessionId: options.onSessionId,
    onDelta: options.onDelta,
    onTraceEvent: options.onTraceEvent,
    ...(options.onContextUsage ? { onContextUsage: options.onContextUsage } : {}),
    onUsage: (usage, turnsCount) => options.onAuthoritativeTotals({ usage, turnsCount }),
    onReplyText: options.onReplyText,
    onDisplayText: options.onDisplayText,
    onWarning: options.onWarning,
    ...(options.onApprovalRequest ? { onApprovalRequest: options.onApprovalRequest } : {}),
  };
}
