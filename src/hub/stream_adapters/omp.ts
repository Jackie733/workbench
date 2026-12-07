import { type RunTokenUsage } from "../../core/types.ts";
import {
  PendingToolTracker,
  buildTextEvent,
  emptyResult,
  errorLineResult,
  parseJsonEventLine,
  rawLineResult,
  toSafeCount,
  type AdapterLineResult,
  type HarnessStreamAdapter,
  type PartialTraceEvent,
} from "./shared.ts";

export class OmpStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private tools = new PendingToolTracker();

  feedLine(rawLine: string): AdapterLineResult {
    const parsed = parseJsonEventLine(rawLine);
    if ("result" in parsed) return parsed.result;
    const { evt, trimmed } = parsed;
    if (typeof evt.type !== "string") return rawLineResult(trimmed);

    const type = evt.type;
    const sessionId =
      typeof evt.sessionId === "string"
        ? evt.sessionId
        : (type === "session" || type === "session_start") && typeof evt.id === "string"
          ? evt.id
          : undefined;

    if (type === "turn_start") {
      this.turnIndex++;
      return { events: [{ type: "turn.start", turnIndex: this.turnIndex }], displayText: "", replyText: null, sessionId };
    }

    if (type === "tool_execution_start" || type === "tool_call") {
      const turn = Math.max(1, this.turnIndex || 1);
      const toolName = String(evt.toolName ?? evt.tool ?? "tool");
      const callId = String(evt.toolCallId ?? evt.callId ?? `omp-${turn}-${Date.now()}`);
      const { event, display } = this.tools.start(turn, callId, toolName, evt.args ?? evt.arguments ?? evt.input);
      return { events: [event], displayText: `${display}\n`, replyText: null, sessionId };
    }

    if (type === "tool_execution_end" || type === "tool_result") {
      const turn = Math.max(1, this.turnIndex || 1);
      const callId = String(evt.toolCallId ?? evt.callId ?? `omp-${turn}`);
      const event = this.tools.end({
        turnIndex: turn,
        callId,
        fallbackName: String(evt.toolName ?? evt.tool ?? "tool"),
        rawOutput: evt.result ?? evt.output,
        isError: evt.isError === true || evt.success === false,
      });
      return { events: [event], displayText: "", replyText: null, sessionId };
    }

    if (type === "message_update" && evt.assistantMessageEvent && typeof evt.assistantMessageEvent === "object") {
      const ame = evt.assistantMessageEvent as Record<string, unknown>;
      if (ame.type === "text_delta" && typeof ame.delta === "string" && ame.delta) {
        return { ...emptyResult(sessionId), textDelta: ame.delta };
      }
      if (ame.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta) {
        return { ...emptyResult(sessionId), thinkingDelta: ame.delta };
      }
      return emptyResult(sessionId);
    }

    if (type === "message_end" && evt.message && typeof evt.message === "object") {
      const msg = evt.message as Record<string, unknown>;
      if (msg.role === "assistant") {
        const turn = Math.max(1, this.turnIndex || 1);
        const events: PartialTraceEvent[] = [];
        const displayParts: string[] = [];
        const replyParts: string[] = [];
        for (const rawBlock of Array.isArray(msg.content) ? msg.content : []) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const b = rawBlock as Record<string, unknown>;
          if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
            const clean = b.thinking.trim();
            events.push(buildTextEvent("thinking", turn, clean));
            displayParts.push(`💭 ${clean}`);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            const clean = b.text.trim();
            events.push(buildTextEvent("assistant.message", turn, clean));
            displayParts.push(clean);
            replyParts.push(clean);
          }
        }
        if (msg.usage && typeof msg.usage === "object") {
          const uObj = msg.usage as Record<string, unknown>;
          const uncached = toSafeCount(uObj.input ?? uObj.inputTokens);
          const cacheRead = toSafeCount(uObj.cacheRead ?? uObj.cacheReadTokens);
          const cacheWrite = toSafeCount(uObj.cacheWrite ?? uObj.cacheWriteTokens);
          const output = toSafeCount(uObj.output ?? uObj.outputTokens);
          const reasoning = toSafeCount(uObj.reasoning ?? uObj.reasoningTokens);
          const inputTokens = uncached + cacheRead + cacheWrite;
          const usage: RunTokenUsage = {
            inputTokens,
            uncachedInputTokens: uncached,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
            reasoningTokens: reasoning,
            totalTokens: toSafeCount(uObj.totalTokens) || inputTokens + output + reasoning,
          };
          const costObj = uObj.cost && typeof uObj.cost === "object" ? (uObj.cost as Record<string, unknown>) : null;
          const costUsd =
            costObj && typeof costObj.total === "number" && Number.isFinite(costObj.total) && costObj.total >= 0
              ? costObj.total
              : undefined;
          events.push({
            type: "turn.end",
            turnIndex: turn,
            contextTokens: usage.inputTokens || undefined,
            usage,
            ...(costUsd !== undefined ? { costUsd } : {}),
          });
        }
        return {
          events,
          displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
          replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
          sessionId,
        };
      }
    }

    if (type === "compaction" || type === "auto_compaction_end") {
      const beforeTokens = toSafeCount(evt.tokensBefore ?? evt.beforeTokens) || undefined;
      const afterTokens = toSafeCount(evt.tokensAfter ?? evt.afterTokens) || undefined;
      return {
        events: [
          {
            type: "context.compaction",
            turnIndex: Math.max(1, this.turnIndex || 1),
            mode: "explicit",
            beforeTokens,
            afterTokens,
            reclaimedTokens:
              beforeTokens !== undefined && afterTokens !== undefined ? Math.max(0, beforeTokens - afterTokens) : undefined,
          },
        ],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "error") {
      return errorLineResult(typeof evt.message === "string" ? evt.message : trimmed, sessionId);
    }

    return emptyResult(sessionId);
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
