import { type RunTokenUsage, type RunToolCategory } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { CLI_NOISE_RE, classifyToolName, extractTouchedFiles, extractWbCommand, formatToolInputBounded, formatToolOutputBounded, formatTraceTextBounded, summarizeToolInput, toSafeCount, type AdapterLineResult, type HarnessStreamAdapter, type PartialTraceEvent } from "./shared.ts";

export class OmpStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private pendingTools = new Map<string, { name: string; category: RunToolCategory; summary: string; startedAt: number; files: string[]; wbCommand?: string }>();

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

    if (typeof evt.type !== "string") {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: null,
      };
    }

    const type = String(evt.type ?? "");
    const sessionId =
      typeof evt.sessionId === "string"
        ? evt.sessionId
        : type === "session" || type === "session_start"
          ? typeof evt.id === "string"
            ? evt.id
            : undefined
          : undefined;

    if (type === "turn_start") {
      this.turnIndex++;
      return {
        events: [{ type: "turn.start", turnIndex: this.turnIndex }],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "tool_execution_start" || type === "tool_call") {
      const turn = Math.max(1, this.turnIndex || 1);
      const toolName = String(evt.toolName ?? evt.tool ?? "tool");
      const callId = String(evt.toolCallId ?? evt.callId ?? `omp-${turn}-${Date.now()}`);
      const rawIn = evt.args ?? evt.arguments ?? evt.input;
      const summary = summarizeToolInput(rawIn);
      const category = classifyToolName(toolName, rawIn);
      const files = extractTouchedFiles(toolName, rawIn).all;
      const wbCommand = extractWbCommand(toolName, rawIn);
      const inp = formatToolInputBounded(rawIn);
      this.pendingTools.set(callId, { name: toolName, category, summary, startedAt: Date.now(), files, wbCommand });
      return {
        events: [
          {
            type: "tool.start",
            turnIndex: turn,
            callId,
            toolName,
            category,
            summary,
            ...(inp.text !== undefined ? { inputText: inp.text } : {}),
            ...(inp.truncated ? { inputTruncated: true } : {}),
            ...(files.length > 0 ? { filesTouched: files } : {}),
            ...(wbCommand ? { wbCommand } : {}),
          },
        ],
        displayText: `🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}\n`,
        replyText: null,
        sessionId,
      };
    }

    if (type === "tool_execution_end" || type === "tool_result") {
      const turn = Math.max(1, this.turnIndex || 1);
      const callId = String(evt.toolCallId ?? evt.callId ?? `omp-${turn}`);
      const pending = this.pendingTools.get(callId);
      if (pending) this.pendingTools.delete(callId);
      const durationMs = pending ? Math.max(0, Date.now() - pending.startedAt) : undefined;
      const boundedOut = formatToolOutputBounded(evt.result ?? evt.output);
      const isError = evt.isError === true || evt.success === false;
      return {
        events: [
          {
            type: "tool.end",
            turnIndex: turn,
            callId,
            toolName: pending?.name ?? String(evt.toolName ?? evt.tool ?? "tool"),
            category: pending?.category ?? "other",
            summary: pending?.summary ?? "",
            ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
            ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
            ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
            ...(isError ? { isError: true } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(pending?.files && pending.files.length > 0 ? { filesTouched: pending.files } : {}),
            ...(pending?.wbCommand ? { wbCommand: pending.wbCommand } : {}),
          },
        ],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "message_update" && evt.assistantMessageEvent && typeof evt.assistantMessageEvent === "object") {
      const ame = evt.assistantMessageEvent as Record<string, unknown>;
      if (ame.type === "text_delta" && typeof ame.delta === "string" && ame.delta) {
        return { events: [], displayText: "", replyText: null, textDelta: ame.delta, sessionId };
      }
      if (ame.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta) {
        return { events: [], displayText: "", replyText: null, thinkingDelta: ame.delta, sessionId };
      }
      return { events: [], displayText: "", replyText: null, sessionId };
    }

    if (type === "message_end" && evt.message && typeof evt.message === "object") {
      const msg = evt.message as Record<string, unknown>;
      if (msg.role === "assistant") {
        const turn = Math.max(1, this.turnIndex || 1);
        const events: PartialTraceEvent[] = [];
        const displayParts: string[] = [];
        const replyParts: string[] = [];
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const rawBlock of content) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const b = rawBlock as Record<string, unknown>;
          if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
            const clean = b.thinking.trim();
            const bounded = formatTraceTextBounded(clean);
            events.push({ type: "thinking", turnIndex: turn, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
            displayParts.push(`💭 ${clean}`);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            const clean = b.text.trim();
            const bounded = formatTraceTextBounded(clean);
            events.push({ type: "assistant.message", turnIndex: turn, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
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
      const reclaimedTokens =
        beforeTokens !== undefined && afterTokens !== undefined
          ? Math.max(0, beforeTokens - afterTokens)
          : undefined;
      return {
        events: [
          {
            type: "context.compaction",
            turnIndex: Math.max(1, this.turnIndex || 1),
            mode: "explicit",
            beforeTokens,
            afterTokens,
            reclaimedTokens,
          },
        ],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "error") {
      const msg = typeof evt.message === "string" ? evt.message : trimmed;
      return {
        events: [{ type: "run.error", message: sanitizeOutput(msg, 2000).text }],
        displayText: `❌ ${msg}\n`,
        replyText: null,
        sessionId,
      };
    }

    return { events: [], displayText: "", replyText: null, sessionId };
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
