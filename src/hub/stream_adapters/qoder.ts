import { sanitizeOutput } from "../../core/validate.ts";
import {
  PendingToolTracker,
  buildTextEvent,
  emptyResult,
  normalizeUsageAnthropic,
  parseJsonEventLine,
  rawLineResult,
  toSafeCount,
  type AdapterLineResult,
  type HarnessStreamAdapter,
  type PartialTraceEvent,
} from "./shared.ts";

export class QoderStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private hasPriorReply = false;
  private tools = new PendingToolTracker();

  constructor(private readonly requestedModel: string) {}

  feedLine(rawLine: string): AdapterLineResult {
    const parsed = parseJsonEventLine(rawLine);
    if ("result" in parsed) return parsed.result;
    const { evt, trimmed } = parsed;

    const type = evt.type;
    if (
      typeof evt.session_id !== "string" &&
      type !== "system" &&
      type !== "assistant" &&
      type !== "user" &&
      type !== "result" &&
      type !== "stream_event"
    ) {
      return rawLineResult(trimmed);
    }

    const sessionId = typeof evt.session_id === "string" ? evt.session_id : undefined;

    if (type === "stream_event" && evt.event && typeof evt.event === "object") {
      const inner = evt.event as Record<string, unknown>;
      if (inner.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
        const dObj = inner.delta as Record<string, unknown>;
        if (dObj.type === "text_delta" && typeof dObj.text === "string" && dObj.text) {
          return { ...emptyResult(sessionId), textDelta: dObj.text };
        }
        if (dObj.type === "thinking_delta" && typeof dObj.thinking === "string" && dObj.thinking) {
          return { ...emptyResult(sessionId), thinkingDelta: dObj.thinking };
        }
      }
      return emptyResult(sessionId);
    }

    if (type === "system") {
      if (evt.subtype === "init") {
        const requested = this.requestedModel && this.requestedModel !== "default" ? this.requestedModel : "";
        const reported = typeof evt.model === "string" ? evt.model.trim() : "";
        const actual = reported || this.requestedModel;
        const modelFallback = Boolean(
          requested && requested.toLowerCase() !== "auto" && actual.toLowerCase() === "auto",
        );
        const fallbackNote = modelFallback ? ` ⚠️ 请求模型 ${requested} 不可用，已自动回退为 auto` : "";
        return {
          events: [],
          displayText: `⚡ Qoder 引擎已就绪 (model: ${actual}${fallbackNote})\n`,
          replyText: null,
          sessionId,
          ...(reported ? { effectiveModel: actual } : {}),
          ...(modelFallback ? { modelFallback: true } : {}),
        };
      }
      if (evt.subtype === "compact_boundary" || evt.subtype === "compaction") {
        const meta = (evt.compact_metadata ?? evt) as Record<string, unknown>;
        const beforeTokens = toSafeCount(meta.pre_tokens ?? meta.beforeTokens) || undefined;
        const afterTokens = toSafeCount(meta.post_tokens ?? meta.afterTokens) || undefined;
        return {
          events: [
            {
              type: "context.compaction",
              turnIndex: Math.max(1, this.turnIndex),
              mode: "explicit",
              beforeTokens,
              afterTokens,
              reclaimedTokens:
                beforeTokens !== undefined && afterTokens !== undefined ? Math.max(0, beforeTokens - afterTokens) : undefined,
              summary: typeof evt.summary === "string" ? evt.summary : undefined,
            },
          ],
          displayText: "",
          replyText: null,
          sessionId,
        };
      }
      return emptyResult(sessionId);
    }

    if (type === "assistant" && evt.message && typeof evt.message === "object") {
      const msg = evt.message as Record<string, unknown>;
      const events: PartialTraceEvent[] = [];
      const displayParts: string[] = [];
      const replyParts: string[] = [];

      this.turnIndex++;
      events.push({ type: "turn.start", turnIndex: this.turnIndex });

      for (const rawBlock of Array.isArray(msg.content) ? msg.content : []) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          const clean = block.thinking.trim();
          events.push(buildTextEvent("thinking", this.turnIndex, clean));
          displayParts.push(`💭 ${clean}`);
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const callId = typeof block.id === "string" ? block.id : `call-${this.turnIndex}-${events.length}`;
          const { event, display } = this.tools.start(this.turnIndex, callId, block.name, block.input);
          events.push(event);
          displayParts.push(display);
        } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          const text = block.text.trim();
          events.push(buildTextEvent("assistant.message", this.turnIndex, text));
          displayParts.push(text);
          replyParts.push(text);
          this.hasPriorReply = true;
        }
      }

      if (msg.usage && typeof msg.usage === "object") {
        const usage = normalizeUsageAnthropic(msg.usage as Record<string, unknown>);
        events.push({
          type: "turn.end",
          turnIndex: this.turnIndex,
          contextTokens: usage.inputTokens > 0 ? usage.inputTokens : undefined,
          usage,
        });
      }

      return {
        events,
        displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
        replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
        sessionId,
      };
    }

    if (type === "user" && evt.message && typeof evt.message === "object") {
      const msg = evt.message as Record<string, unknown>;
      const events: PartialTraceEvent[] = [];
      for (const rawBlock of Array.isArray(msg.content) ? msg.content : []) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type !== "tool_result") continue;
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : `call-${this.turnIndex}`;
        events.push(
          this.tools.end({
            turnIndex: Math.max(1, this.turnIndex),
            callId,
            rawOutput: block.content,
            isError: block.is_error === true,
          }),
        );
      }
      return { events, displayText: "", replyText: null, sessionId };
    }

    if (type === "result") {
      const resultText = typeof evt.result === "string" && evt.result.trim() ? evt.result.trim() : null;
      const sec = ((Number(evt.duration_ms) || 0) / 1000).toFixed(1);
      const authMeta = {
        ...(evt.usage && typeof evt.usage === "object"
          ? { authoritativeUsage: normalizeUsageAnthropic(evt.usage as Record<string, unknown>) }
          : {}),
        ...(typeof evt.total_cost_usd === "number" && Number.isFinite(evt.total_cost_usd) && evt.total_cost_usd >= 0
          ? { authoritativeCostUsd: evt.total_cost_usd }
          : {}),
        ...(typeof evt.num_turns === "number" && Number.isFinite(evt.num_turns) && evt.num_turns > 0
          ? { authoritativeTurnsCount: Math.floor(evt.num_turns) }
          : {}),
      };

      if (evt.is_error) {
        return {
          events: [
            {
              type: "run.error",
              message: resultText ? sanitizeOutput(resultText, 2000).text : `执行异常结束 (${sec}s)`,
            },
          ],
          displayText: resultText ? `❌ ${resultText}\n` : `❌ 执行异常结束 (${sec}s)\n`,
          replyText: null,
          sessionId,
          ...authMeta,
        };
      }
      const reply = !this.hasPriorReply ? resultText : null;
      return {
        events: reply ? [buildTextEvent("assistant.message", Math.max(1, this.turnIndex), reply)] : [],
        displayText: `\n✓ 执行完成 (耗时 ${sec}s)\n`,
        replyText: reply,
        sessionId,
        ...authMeta,
      };
    }

    return emptyResult(sessionId);
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
