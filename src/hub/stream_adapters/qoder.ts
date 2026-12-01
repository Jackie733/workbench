import { type RunToolCategory } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { CLI_NOISE_RE, classifyToolName, extractTouchedFiles, extractWbCommand, formatToolInputBounded, formatToolOutputBounded, formatTraceTextBounded, normalizeUsageAnthropic, summarizeToolInput, toSafeCount, type AdapterLineResult, type HarnessStreamAdapter, type PartialTraceEvent } from "./shared.ts";

export class QoderStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private hasPriorReply = false;
  private pendingTools = new Map<string, { name: string; category: RunToolCategory; summary: string; startedAt: number; files: string[]; wbCommand?: string }>();

  constructor(private readonly requestedModel: string) {}

  feedLine(rawLine: string): AdapterLineResult {
    const trimmed = rawLine.trim();
    if (!trimmed || CLI_NOISE_RE.test(trimmed)) {
      return { events: [], displayText: "", replyText: null };
    }
    if (!trimmed.startsWith("{")) {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: null,
      };
    }

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: null,
      };
    }

    const type = evt.type;
    if (
      typeof evt.session_id !== "string" &&
      type !== "system" &&
      type !== "assistant" &&
      type !== "user" &&
      type !== "result" &&
      type !== "stream_event"
    ) {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: null,
      };
    }

    const sessionId = typeof evt.session_id === "string" ? evt.session_id : undefined;

    if (type === "stream_event" && evt.event && typeof evt.event === "object") {
      const inner = evt.event as Record<string, unknown>;
      if (inner.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
        const dObj = inner.delta as Record<string, unknown>;
        if (dObj.type === "text_delta" && typeof dObj.text === "string" && dObj.text) {
          return { events: [], displayText: "", replyText: null, textDelta: dObj.text, sessionId };
        }
        if (dObj.type === "thinking_delta" && typeof dObj.thinking === "string" && dObj.thinking) {
          return { events: [], displayText: "", replyText: null, thinkingDelta: dObj.thinking, sessionId };
        }
      }
      return { events: [], displayText: "", replyText: null, sessionId };
    }

    if (type === "system") {
      if (evt.subtype === "init") {
        const requested = this.requestedModel && this.requestedModel !== "default" ? this.requestedModel : "";
        const reported = typeof evt.model === "string" ? evt.model.trim() : "";
        const actual = reported || this.requestedModel;
        const modelFallback = Boolean(
          requested && requested.toLowerCase() !== "auto" && actual.toLowerCase() === "auto",
        );
        const fallbackNote = modelFallback
          ? ` ⚠️ 请求模型 ${requested} 不可用，已自动回退为 auto`
          : "";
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
        const reclaimedTokens =
          beforeTokens !== undefined && afterTokens !== undefined
            ? Math.max(0, beforeTokens - afterTokens)
            : undefined;
        return {
          events: [
            {
              type: "context.compaction",
              turnIndex: Math.max(1, this.turnIndex),
              mode: "explicit",
              beforeTokens,
              afterTokens,
              reclaimedTokens,
              summary: typeof evt.summary === "string" ? evt.summary : undefined,
            },
          ],
          displayText: "",
          replyText: null,
          sessionId,
        };
      }
      return { events: [], displayText: "", replyText: null, sessionId };
    }

    if (type === "assistant" && evt.message && typeof evt.message === "object") {
      const msg = evt.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const events: PartialTraceEvent[] = [];
      const displayParts: string[] = [];
      const replyParts: string[] = [];

      this.turnIndex++;
      events.push({ type: "turn.start", turnIndex: this.turnIndex });

      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          const clean = block.thinking.trim();
          const bounded = formatTraceTextBounded(clean);
          events.push({
            type: "thinking",
            turnIndex: this.turnIndex,
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true } : {}),
          });
          displayParts.push(`💭 ${clean}`);
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const toolName = block.name;
          const callId = typeof block.id === "string" ? block.id : `call-${this.turnIndex}-${events.length}`;
          const summary = summarizeToolInput(block.input);
          const category = classifyToolName(toolName, block.input);
          const files = extractTouchedFiles(toolName, block.input).all;
          const wbCommand = extractWbCommand(toolName, block.input);
          const inpBounded = formatToolInputBounded(block.input);
          this.pendingTools.set(callId, {
            name: toolName,
            category,
            summary,
            startedAt: Date.now(),
            files,
            wbCommand,
          });
          events.push({
            type: "tool.start",
            turnIndex: this.turnIndex,
            callId,
            toolName,
            category,
            summary,
            ...(inpBounded.text !== undefined ? { inputText: inpBounded.text } : {}),
            ...(inpBounded.truncated ? { inputTruncated: true } : {}),
            ...(files.length > 0 ? { filesTouched: files } : {}),
            ...(wbCommand ? { wbCommand } : {}),
          });
          displayParts.push(`🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}`);
        } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          const text = block.text.trim();
          const bounded = formatTraceTextBounded(text);
          events.push({
            type: "assistant.message",
            turnIndex: this.turnIndex,
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true } : {}),
          });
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
      const content = Array.isArray(msg.content) ? msg.content : [];
      const events: PartialTraceEvent[] = [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type !== "tool_result") continue;
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : `call-${this.turnIndex}`;
        const pending = this.pendingTools.get(callId);
        if (pending) this.pendingTools.delete(callId);
        const durationMs = pending ? Math.max(0, Date.now() - pending.startedAt) : undefined;
        const boundedOut = formatToolOutputBounded(block.content);
        const isError = block.is_error === true;
        events.push({
          type: "tool.end",
          turnIndex: Math.max(1, this.turnIndex),
          callId,
          toolName: pending?.name ?? "tool",
          category: pending?.category ?? "other",
          summary: pending?.summary ?? "",
          ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
          ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
          ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
          ...(isError ? { isError: true } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(pending?.files && pending.files.length > 0 ? { filesTouched: pending.files } : {}),
          ...(pending?.wbCommand ? { wbCommand: pending.wbCommand } : {}),
        });
      }
      return { events, displayText: "", replyText: null, sessionId };
    }

    if (type === "result") {
      const resultText = typeof evt.result === "string" && evt.result.trim() ? evt.result.trim() : null;
      const sec = ((Number(evt.duration_ms) || 0) / 1000).toFixed(1);
      const authUsage =
        evt.usage && typeof evt.usage === "object"
          ? normalizeUsageAnthropic(evt.usage as Record<string, unknown>)
          : undefined;
      const authCost =
        typeof evt.total_cost_usd === "number" && Number.isFinite(evt.total_cost_usd) && evt.total_cost_usd >= 0
          ? evt.total_cost_usd
          : undefined;
      const authTurns =
        typeof evt.num_turns === "number" && Number.isFinite(evt.num_turns) && evt.num_turns > 0
          ? Math.floor(evt.num_turns)
          : undefined;

      const events: PartialTraceEvent[] = [];
      if (evt.is_error) {
        events.push({
          type: "run.error",
          message: resultText ? sanitizeOutput(resultText, 2000).text : `执行异常结束 (${sec}s)`,
        });
        return {
          events,
          displayText: resultText ? `❌ ${resultText}\n` : `❌ 执行异常结束 (${sec}s)\n`,
          replyText: null,
          sessionId,
          ...(authUsage ? { authoritativeUsage: authUsage } : {}),
          ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
          ...(authTurns !== undefined ? { authoritativeTurnsCount: authTurns } : {}),
        };
      }
      const reply = !this.hasPriorReply ? resultText : null;
      if (reply) {
        const bounded = formatTraceTextBounded(reply);
        events.push({
          type: "assistant.message",
          turnIndex: Math.max(1, this.turnIndex),
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
      }
      return {
        events,
        displayText: `\n✓ 执行完成 (耗时 ${sec}s)\n`,
        replyText: reply,
        sessionId,
        ...(authUsage ? { authoritativeUsage: authUsage } : {}),
        ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
        ...(authTurns !== undefined ? { authoritativeTurnsCount: authTurns } : {}),
      };
    }

    return { events: [], displayText: "", replyText: null, sessionId };
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
