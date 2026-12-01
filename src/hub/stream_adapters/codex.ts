import { sanitizeOutput } from "../../core/validate.ts";
import { CLI_NOISE_RE, extractTouchedFiles, extractWbCommand, formatToolInputBounded, formatToolOutputBounded, formatTraceTextBounded, normalizeUsageOpenAi, summarizeToolInput, type AdapterLineResult, type HarnessStreamAdapter, type PartialTraceEvent } from "./shared.ts";

export class CodexStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private itemStarts = new Map<string, number>();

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

    const type = evt.type;
    if (type === "thread.started") {
      const sessionId = typeof evt.thread_id === "string" ? evt.thread_id : undefined;
      return {
        events: [],
        displayText: sessionId ? `session id: ${sessionId}\n` : "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "turn.started") {
      this.turnIndex++;
      return {
        events: [{ type: "turn.start", turnIndex: this.turnIndex }],
        displayText: "",
        replyText: null,
      };
    }

    if (type === "item.started" && evt.item && typeof evt.item === "object") {
      const item = evt.item as Record<string, unknown>;
      const callId = typeof item.id === "string" ? item.id : `item-${this.turnIndex}-${Date.now()}`;
      this.itemStarts.set(callId, Date.now());
      const itemType = String(item.type ?? "");
      if (itemType === "command_execution") {
        const command = typeof item.command === "string" ? item.command : "";
        const wbCommand = extractWbCommand("bash", { command });
        const cat = wbCommand ? "wb_cli" : "bash";
        const inp = formatToolInputBounded({ command });
        return {
          events: [
            {
              type: "tool.start",
              turnIndex: Math.max(1, this.turnIndex),
              callId,
              toolName: "exec",
              category: cat,
              summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
              ...(inp.text !== undefined ? { inputText: inp.text } : {}),
              ...(inp.truncated ? { inputTruncated: true } : {}),
              ...(wbCommand ? { wbCommand } : {}),
            },
          ],
          displayText: "",
          replyText: null,
        };
      }
      if (itemType === "mcp_tool_call") {
        const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "mcp_tool";
        const inp = formatToolInputBounded(item.arguments ?? item.input);
        const wbCommand = extractWbCommand(toolName, item.arguments ?? item.input);
        const files = extractTouchedFiles(toolName, item.arguments ?? item.input).all;
        return {
          events: [
            {
              type: "tool.start",
              turnIndex: Math.max(1, this.turnIndex),
              callId,
              toolName,
              category: wbCommand ? "wb_cli" : "mcp",
              summary: summarizeToolInput(item.arguments ?? item.input),
              ...(inp.text !== undefined ? { inputText: inp.text } : {}),
              ...(inp.truncated ? { inputTruncated: true } : {}),
              ...(files.length > 0 ? { filesTouched: files } : {}),
              ...(wbCommand ? { wbCommand } : {}),
            },
          ],
          displayText: "",
          replyText: null,
        };
      }
      return { events: [], displayText: "", replyText: null };
    }

    if (type === "item.completed" && evt.item && typeof evt.item === "object") {
      const item = evt.item as Record<string, unknown>;
      const callId = typeof item.id === "string" ? item.id : `item-${this.turnIndex}`;
      const startedAt = this.itemStarts.get(callId);
      if (startedAt !== undefined) this.itemStarts.delete(callId);
      const reportedDurationMs =
        typeof item.duration_ms === "number" && Number.isFinite(item.duration_ms) && item.duration_ms >= 0
          ? Math.round(item.duration_ms)
          : typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
            ? Math.round(item.durationMs)
            : undefined;
      const durationMs = reportedDurationMs ?? (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
      const itemType = String(item.type ?? "");
      const turn = Math.max(1, this.turnIndex);

      if (itemType === "reasoning" && typeof item.text === "string" && item.text.trim()) {
        const clean = item.text.trim();
        const bounded = formatTraceTextBounded(clean);
        return {
          events: [
            {
              type: "thinking",
              turnIndex: turn,
              text: bounded.text,
              ...(bounded.truncated ? { truncated: true } : {}),
            },
          ],
          displayText: `thinking\n${clean}\n`,
          replyText: null,
        };
      }

      if (itemType === "command_execution") {
        const command = typeof item.command === "string" ? item.command : "";
        const rawOut = typeof item.aggregated_output === "string" ? item.aggregated_output : typeof item.output === "string" ? item.output : "";
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const wbCommand = extractWbCommand("bash", { command });
        const cat = wbCommand ? "wb_cli" : "bash";
        const boundedOut = formatToolOutputBounded(rawOut);
        const events: PartialTraceEvent[] = [];
        if (startedAt === undefined) {
          const inp = formatToolInputBounded({ command });
          events.push({
            type: "tool.start",
            turnIndex: turn,
            callId,
            toolName: "exec",
            category: cat,
            summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
            ...(inp.text !== undefined ? { inputText: inp.text } : {}),
            ...(inp.truncated ? { inputTruncated: true } : {}),
            ...(wbCommand ? { wbCommand } : {}),
          });
        }
        events.push({
          type: "tool.end",
          turnIndex: turn,
          callId,
          toolName: "exec",
          category: cat,
          summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
          ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
          ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
          ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
          ...(exitCode !== null && exitCode !== 0 ? { isError: true } : {}),
          exitCode,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(wbCommand ? { wbCommand } : {}),
        });
        const statusTxt = exitCode === 0 || exitCode === null ? "succeeded" : `exited ${exitCode}`;
        const durTxt = durationMs !== undefined ? ` in ${durationMs}ms` : "";
        return {
          events,
          displayText: `exec\n${command} ${statusTxt}${durTxt}:\n${rawOut ? `${rawOut.slice(0, 2000)}\n` : ""}`,
          replyText: null,
        };
      }

      if (itemType === "file_change") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const files = changes
          .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
          .filter(Boolean);
        const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
        const inp = formatToolInputBounded({ changes });
        return {
          events: [
            {
              type: "tool.start",
              turnIndex: turn,
              callId,
              toolName: "file_change",
              category: "write",
              summary,
              ...(inp.text !== undefined ? { inputText: inp.text } : {}),
              ...(files.length > 0 ? { filesTouched: files } : {}),
            },
            {
              type: "tool.end",
              turnIndex: turn,
              callId,
              toolName: "file_change",
              category: "write",
              summary,
              output: summary,
              ...(files.length > 0 ? { filesTouched: files } : {}),
            },
          ],
          displayText: summary ? `🔧 file_change (${summary})\n` : "",
          replyText: null,
        };
      }

      if (itemType === "mcp_tool_call") {
        const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "mcp_tool";
        const wbCommand = extractWbCommand(toolName, item.arguments ?? item.input);
        const files = extractTouchedFiles(toolName, item.arguments ?? item.input).all;
        const boundedOut = formatToolOutputBounded(item.result ?? item.output ?? item.error);
        const isError = Boolean(item.error) || item.status === "failed";
        return {
          events: [
            {
              type: "tool.end",
              turnIndex: turn,
              callId,
              toolName,
              category: wbCommand ? "wb_cli" : "mcp",
              summary: summarizeToolInput(item.arguments ?? item.input),
              ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
              ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
              ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
              ...(isError ? { isError: true } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(files.length > 0 ? { filesTouched: files } : {}),
              ...(wbCommand ? { wbCommand } : {}),
            },
          ],
          displayText: `🔧 调用工具: ${toolName}\n`,
          replyText: null,
        };
      }

      if (itemType === "web_search") {
        const query = typeof item.query === "string" ? item.query : "";
        return {
          events: [
            {
              type: "tool.start",
              turnIndex: turn,
              callId,
              toolName: "web_search",
              category: "web",
              summary: query.slice(0, 90),
            },
            {
              type: "tool.end",
              turnIndex: turn,
              callId,
              toolName: "web_search",
              category: "web",
              summary: query.slice(0, 90),
            },
          ],
          displayText: `🔧 web_search (${query.slice(0, 90)})\n`,
          replyText: null,
        };
      }

      if (itemType === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        const clean = item.text.trim();
        const bounded = formatTraceTextBounded(clean);
        return {
          events: [
            {
              type: "assistant.message",
              turnIndex: turn,
              text: bounded.text,
              ...(bounded.truncated ? { truncated: true } : {}),
            },
          ],
          displayText: `codex\n${clean}\n`,
          replyText: clean,
        };
      }
    }

    if (
      (type === "item.updated" ||
        type === "agent_message.delta" ||
        type === "response.output_text.delta" ||
        type === "reasoning.delta") &&
      typeof (evt.delta ?? (evt.item as Record<string, unknown> | undefined)?.delta) === "string"
    ) {
      const itemObj = evt.item && typeof evt.item === "object" ? (evt.item as Record<string, unknown>) : undefined;
      const delta = String(evt.delta ?? itemObj?.delta ?? "");
      if (delta) {
        const isReasoning = type === "reasoning.delta" || itemObj?.type === "reasoning";
        if (isReasoning) {
          return { events: [], displayText: "", replyText: null, thinkingDelta: delta };
        }
        return { events: [], displayText: "", replyText: null, textDelta: delta };
      }
    }

    if (type === "turn.completed") {
      const turn = Math.max(1, this.turnIndex);
      const usage =
        evt.usage && typeof evt.usage === "object"
          ? normalizeUsageOpenAi(evt.usage as Record<string, unknown>)
          : undefined;
      return {
        events: [
          {
            type: "turn.end",
            turnIndex: turn,
            // turn.completed usage is cumulative across requests, not a context-window sample.
            usage,
          },
        ],
        displayText: usage ? `tokens used\n${usage.totalTokens}\n` : "",
        replyText: null,
      };
    }

    if (type === "turn.failed" || type === "error") {
      const errMsg =
        typeof evt.message === "string"
          ? evt.message
          : evt.error && typeof evt.error === "object" && typeof (evt.error as { message?: unknown }).message === "string"
            ? (evt.error as { message: string }).message
            : trimmed;
      return {
        events: [{ type: "run.error", message: sanitizeOutput(errMsg, 2000).text }],
        displayText: `❌ ${errMsg}\n`,
        replyText: null,
      };
    }

    return {
      events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 4096).text }],
      displayText: "",
      replyText: null,
    };
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
