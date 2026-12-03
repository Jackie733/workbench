import type { ChildProcess } from "node:child_process";
import { createHarnessStreamAdapter, type AdapterLineResult } from "../stream_adapters.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverRunResult,
  HarnessRunDriver,
  RunDriverSession,
} from "./types.ts";

const REPLY_TAIL_LIMIT = 64 * 1024;

function headlessCapabilities(resumedSessionId?: string): DriverCapabilities {
  return {
    steerMode: "none",
    interactiveApproval: false,
    tokenStreaming: false,
    nativeResume: Boolean(resumedSessionId),
  };
}

export const headlessCliDriver: HarnessRunDriver = {
  id: "headless_cli",
  canHandle: () => true,
  resolveSpawn: (ctx) => ({
    command: ctx.built.command,
    args: ctx.built.args,
    displayCommand: ctx.built.displayCommand,
    stdioPipe: false,
  }),
  capabilities: (ctx) => headlessCapabilities(ctx.resumedSessionId),
  attach: (child, options) => {
    const capabilities = headlessCapabilities(options.resumedSessionId);
    const adapter = createHarnessStreamAdapter(options.harness, options.model, options.structuredJsonEnabled);

    let lineBuf = "";
    let replyTail = "";
    let flushed = false;
    let settled = false;
    let resolveDone!: (result: DriverRunResult) => void;
    const done = new Promise<DriverRunResult>((resolve) => {
      resolveDone = resolve;
    });

    const appendReplyTail = (text: string) => {
      if (!text) return;
      const next = replyTail + text;
      replyTail = next.length > REPLY_TAIL_LIMIT ? next.slice(next.length - REPLY_TAIL_LIMIT) : next;
    };

    const handleResult = (parsed: AdapterLineResult, hadTrailingNewline = true) => {
      if (parsed.sessionId) options.onSessionId(parsed.sessionId);
      if (parsed.effectiveModel || parsed.modelFallback) {
        options.onEffectiveModel?.({
          ...(parsed.effectiveModel ? { model: parsed.effectiveModel } : {}),
          ...(parsed.modelFallback ? { fallback: true } : {}),
        });
      }
      if (
        parsed.authoritativeUsage ||
        parsed.authoritativeCostUsd !== undefined ||
        parsed.authoritativeTurnsCount !== undefined
      ) {
        options.onAuthoritativeTotals({
          usage: parsed.authoritativeUsage,
          costUsd: parsed.authoritativeCostUsd,
          turnsCount: parsed.authoritativeTurnsCount,
        });
      }
      for (const ev of parsed.events) {
        options.onTraceEvent(ev);
      }
      if (parsed.thinkingDelta) {
        options.onDelta("thinking", parsed.thinkingDelta);
      }
      if (parsed.textDelta) {
        options.onDelta("text", parsed.textDelta);
      }
      if (parsed.replyText) {
        options.onReplyText(parsed.replyText);
      }
      if (parsed.displayText) {
        const allRawLine = parsed.events.length > 0 && parsed.events.every((e) => e.type === "raw.line");
        const displayOut =
          !hadTrailingNewline && allRawLine ? parsed.displayText.replace(/\n$/, "") : parsed.displayText;
        options.onDisplayText(displayOut);
        if (allRawLine) {
          appendReplyTail(displayOut);
        }
      }
    };

    child.stdout?.on("data", (buf: Buffer) => {
      if (buf.length > 0) options.onActivity();
      lineBuf += buf.toString("utf8");
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleResult(adapter.feedLine(line), true);
      }
    });

    child.once("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      resolveDone({ exitCode: code });
    });

    const session: RunDriverSession = {
      driverId: "headless_cli",
      capabilities,
      done,
      cancel: () => {},
      flush: () => {
        if (flushed) return;
        flushed = true;
        if (lineBuf.trim()) {
          handleResult(adapter.feedLine(lineBuf), false);
          lineBuf = "";
        }
        const flushedResult = adapter.flush();
        if (flushedResult) handleResult(flushedResult);
      },
      readReplyTail: () => replyTail,
    };
    return session;
  },
};

/**
 * 握手失败自动降级判定：只要协议驱动在首个 prompt/turn 下发前失败、且本轮未被取消/超时/禁用 RPC 即降级，
 * 是否快速退出与协商耗时无关；真正的执行期失败由驱动的协议阶段标记排除。
 * 下一轮由续跑链路以 `disableRpcStdio: true` 改走命令行，且只重试一次。
 */
export function shouldFallbackToHeadless(input: {
  rpcStdio: boolean;
  disableRpcStdio?: boolean;
  cancelled: boolean;
  timedOut: boolean;
  spawnErr?: string;
  exitCode: number | null;
  handshakeFailed?: boolean;
}): boolean {
  return (
    input.rpcStdio &&
    !input.disableRpcStdio &&
    !input.cancelled &&
    !input.timedOut &&
    !input.spawnErr &&
    input.exitCode !== 0 &&
    Boolean(input.handshakeFailed)
  );
}
