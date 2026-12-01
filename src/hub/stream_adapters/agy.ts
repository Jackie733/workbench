import { type RunToolCategory } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { CLI_NOISE_RE, classifyToolName, extractTouchedFiles, extractWbCommand, formatToolInputBounded, formatToolOutputBounded, formatTraceTextBounded, normalizeUsageAgy, normalizeUsageAnthropic, summarizeToolInput, type AdapterLineResult, type HarnessStreamAdapter, type PartialTraceEvent } from "./shared.ts";

export class AgyStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private hasReply = false;
  private pendingTools = new Map<
    string,
    { name: string; category: RunToolCategory; summary: string; startedAt: number; files: string[]; wbCommand?: string; turnIndex: number }
  >();
  private pendingResponseByStep = new Map<number, string>();
  private pendingThinkingByStep = new Map<number, string>();
  private stepTurnMap = new Map<number, number>();
  private completedAgentSteps = new Set<number>();
  private completedToolSteps = new Set<string>();
  private lastErrorMessage = "";

  constructor(private readonly requestedModel: string) {}

  private ensureStepTurn(stepIndex: number, events: PartialTraceEvent[]): number {
    const existing = this.stepTurnMap.get(stepIndex);
    if (existing !== undefined) return existing;
    this.turnIndex += 1;
    const turn = this.turnIndex;
    this.stepTurnMap.set(stepIndex, turn);
    events.push({ type: "turn.start", turnIndex: turn });
    return turn;
  }

  private formatAgyToolError(errObj: unknown): string {
    if (typeof errObj === "string") return errObj;
    if (errObj && typeof errObj === "object") {
      const rec = errObj as Record<string, unknown>;
      const msg = typeof rec.message === "string" ? rec.message : "";
      const errType = typeof rec.type === "string" ? rec.type : "";
      if (errType && msg) return `${errType}: ${msg}`;
      if (msg) return msg;
    }
    return formatToolOutputBounded(errObj).output ?? "Tool execution failed";
  }

  private handleAgyEventEnvelope(evt: Record<string, unknown>): AdapterLineResult {
    const eventName = String(evt.event);
    const sessionId =
      typeof evt.conversation_id === "string"
        ? evt.conversation_id
        : typeof evt.session_id === "string"
          ? evt.session_id
          : undefined;

    if (eventName === "init") {
      const initObj = (evt.init && typeof evt.init === "object" ? evt.init : {}) as Record<string, unknown>;
      const convId =
        sessionId ?? (typeof initObj.conversation_id === "string" ? initObj.conversation_id : undefined);
      const actual =
        typeof initObj.model === "string" && initObj.model.trim() ? initObj.model.trim() : this.requestedModel;
      return {
        events: [],
        displayText: `⚡ AGY 引擎已就绪 (model: ${actual})\n`,
        replyText: null,
        sessionId: convId,
        ...(typeof initObj.model === "string" && initObj.model.trim() ? { effectiveModel: initObj.model.trim() } : {}),
      };
    }

    if (eventName === "step_update") {
      const su = (evt.step_update && typeof evt.step_update === "object" ? evt.step_update : {}) as Record<
        string,
        unknown
      >;
      const stepConvId = typeof su.conversation_id === "string" ? su.conversation_id : sessionId;
      const stepIndex = typeof su.step_index === "number" && Number.isFinite(su.step_index) ? su.step_index : 0;
      const state = typeof su.state === "string" ? su.state.toUpperCase() : "";
      const stepType = typeof su.step_type === "string" ? su.step_type : "";
      const events: PartialTraceEvent[] = [];
      const displayParts: string[] = [];
      const replyParts: string[] = [];

      if (stepType === "user_input" || stepType === "system_message" || stepType === "error_message") {
        return { events: [], displayText: "", replyText: null, sessionId: stepConvId };
      }

      if (stepType === "agent_response") {
        const thinkChunk =
          typeof su.thinking_delta === "string"
            ? su.thinking_delta
            : typeof su.thinking === "string"
              ? su.thinking
              : typeof su.thought === "string"
                ? su.thought
                : "";
        if (thinkChunk) {
          this.pendingThinkingByStep.set(stepIndex, (this.pendingThinkingByStep.get(stepIndex) ?? "") + thinkChunk);
        }
        const delta =
          typeof su.text_delta === "string"
            ? su.text_delta
            : typeof su.text === "string"
              ? su.text
              : "";
        if (delta) {
          this.pendingResponseByStep.set(stepIndex, (this.pendingResponseByStep.get(stepIndex) ?? "") + delta);
        }

        if (state !== "DONE" && state !== "ERROR") {
          return {
            events: [],
            displayText: "",
            replyText: null,
            ...(delta ? { textDelta: delta } : {}),
            ...(thinkChunk ? { thinkingDelta: thinkChunk } : {}),
            sessionId: stepConvId,
          };
        }

        if (state === "DONE" || state === "ERROR") {
          const turn = this.ensureStepTurn(stepIndex, events);
          const fullThink = (this.pendingThinkingByStep.get(stepIndex) ?? "").trim();
          this.pendingThinkingByStep.delete(stepIndex);
          if (fullThink) {
            const boundedThink = formatTraceTextBounded(fullThink);
            events.push({
              type: "thinking",
              turnIndex: turn,
              text: boundedThink.text,
              ...(boundedThink.truncated ? { truncated: true } : {}),
            });
            displayParts.push(`💭 ${fullThink}`);
          }

          const fullText = (this.pendingResponseByStep.get(stepIndex) ?? "").trim();
          this.pendingResponseByStep.delete(stepIndex);
          if (fullText) {
            const boundedText = formatTraceTextBounded(fullText);
            events.push({
              type: "assistant.message",
              turnIndex: turn,
              text: boundedText.text,
              ...(boundedText.truncated ? { truncated: true } : {}),
            });
            displayParts.push(fullText);
            replyParts.push(fullText);
            this.hasReply = true;
          }

          const durationMs =
            typeof su.duration_seconds === "number" && Number.isFinite(su.duration_seconds) && su.duration_seconds >= 0
              ? Math.round(su.duration_seconds * 1000)
              : undefined;
          const usage =
            su.usage && typeof su.usage === "object"
              ? normalizeUsageAgy(su.usage as Record<string, unknown>)
              : undefined;
          if (!this.completedAgentSteps.has(stepIndex)) {
            this.completedAgentSteps.add(stepIndex);
            events.push({
              type: "turn.end",
              turnIndex: turn,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(usage && usage.inputTokens > 0 ? { contextTokens: usage.inputTokens } : {}),
              ...(usage ? { usage } : {}),
            });
          }
        }

        return {
          events,
          displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
          replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
          sessionId: stepConvId,
        };
      }

      if (stepType === "tool") {
        const callId = `agy-step-${stepIndex}`;
        const toolInfo = (su.tool_info && typeof su.tool_info === "object" ? su.tool_info : {}) as Record<
          string,
          unknown
        >;
        const toolName =
          typeof su.tool_name === "string" && su.tool_name.trim()
            ? su.tool_name.trim()
            : typeof toolInfo.name === "string" && toolInfo.name.trim()
              ? toolInfo.name.trim()
              : "tool";
        const rawIn = toolInfo.parameters ?? toolInfo.input ?? toolInfo.arguments;
        const turn = this.turnIndex > 0 ? this.turnIndex : this.ensureStepTurn(stepIndex, events);

        if (state === "ACTIVE") {
          if (!this.pendingTools.has(callId)) {
            const summary = summarizeToolInput(rawIn);
            const category = classifyToolName(toolName, rawIn);
            const files = extractTouchedFiles(toolName, rawIn).all;
            const wbCommand = extractWbCommand(toolName, rawIn);
            const inp = formatToolInputBounded(rawIn);
            this.pendingTools.set(callId, {
              name: toolName,
              category,
              summary,
              startedAt: Date.now(),
              files,
              wbCommand,
              turnIndex: turn,
            });
            events.push({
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
            });
            displayParts.push(`🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}`);
          }
          return {
            events,
            displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
            replyText: null,
            sessionId: stepConvId,
          };
        }

        if (state === "DONE" || state === "ERROR") {
          if (this.completedToolSteps.has(callId)) {
            return { events: [], displayText: "", replyText: null, sessionId: stepConvId };
          }
          this.completedToolSteps.add(callId);
          const pending = this.pendingTools.get(callId);
          if (pending) this.pendingTools.delete(callId);
          const summary = pending?.summary ?? summarizeToolInput(rawIn);
          const category = pending?.category ?? classifyToolName(toolName, rawIn);
          const files = pending?.files ?? extractTouchedFiles(toolName, rawIn).all;
          const wbCommand = pending?.wbCommand ?? extractWbCommand(toolName, rawIn);
          const effectiveTurn = pending?.turnIndex ?? turn;

          if (!pending) {
            const inp = formatToolInputBounded(rawIn);
            events.push({
              type: "tool.start",
              turnIndex: effectiveTurn,
              callId,
              toolName,
              category,
              summary,
              ...(inp.text !== undefined ? { inputText: inp.text } : {}),
              ...(inp.truncated ? { inputTruncated: true } : {}),
              ...(files.length > 0 ? { filesTouched: files } : {}),
              ...(wbCommand ? { wbCommand } : {}),
            });
            displayParts.push(`🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}`);
          }

          const isError = state === "ERROR" || Boolean(toolInfo.error);
          const rawOutput = isError ? this.formatAgyToolError(toolInfo.error ?? toolInfo.output) : toolInfo.output;
          const boundedOut = formatToolOutputBounded(rawOutput);
          const durationMs =
            typeof su.duration_seconds === "number" && Number.isFinite(su.duration_seconds) && su.duration_seconds >= 0
              ? Math.round(su.duration_seconds * 1000)
              : pending
                ? Math.max(0, Date.now() - pending.startedAt)
                : undefined;

          events.push({
            type: "tool.end",
            turnIndex: effectiveTurn,
            callId,
            toolName,
            category,
            summary,
            ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
            ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
            ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
            ...(isError ? { isError: true } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(files.length > 0 ? { filesTouched: files } : {}),
            ...(wbCommand ? { wbCommand } : {}),
          });

          return {
            events,
            displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
            replyText: null,
            sessionId: stepConvId,
          };
        }
      }

      return { events: [], displayText: "", replyText: null, sessionId: stepConvId };
    }

    if (eventName === "result") {
      const resObj = (evt.result && typeof evt.result === "object" ? evt.result : {}) as Record<string, unknown>;
      const resConvId = typeof resObj.conversation_id === "string" ? resObj.conversation_id : sessionId;
      const status = typeof resObj.status === "string" ? resObj.status.toUpperCase() : "";
      const isError = status === "ERROR" || resObj.is_error === true;
      const responseText = typeof resObj.response === "string" && resObj.response.trim() ? resObj.response.trim() : null;
      const errorText = typeof resObj.error === "string" && resObj.error.trim() ? resObj.error.trim() : null;
      const authUsage =
        resObj.usage && typeof resObj.usage === "object"
          ? normalizeUsageAgy(resObj.usage as Record<string, unknown>)
          : undefined;
      const authCost =
        typeof resObj.total_cost_usd === "number" && Number.isFinite(resObj.total_cost_usd)
          ? resObj.total_cost_usd
          : undefined;
      const rawTurns =
        typeof resObj.num_turns === "number" && Number.isFinite(resObj.num_turns) && resObj.num_turns > 0
          ? Math.floor(resObj.num_turns)
          : undefined;
      const authTurns = this.turnIndex > 0 ? Math.max(this.turnIndex, rawTurns ?? 0) : rawTurns;
      const sec =
        typeof resObj.duration_seconds === "number" && Number.isFinite(resObj.duration_seconds)
          ? resObj.duration_seconds.toFixed(1)
          : undefined;

      const events: PartialTraceEvent[] = [];
      if (isError) {
        const errMsg = errorText ?? responseText ?? "AGY 执行失败";
        const cleanErr = sanitizeOutput(errMsg, 2000).text;
        const isDup =
          Boolean(this.lastErrorMessage) &&
          (this.lastErrorMessage === cleanErr || this.lastErrorMessage.includes(cleanErr));
        if (!isDup) {
          this.lastErrorMessage = cleanErr;
          events.push({ type: "run.error", message: cleanErr });
        }
        return {
          events,
          displayText: isDup ? "" : `❌ ${errMsg}\n`,
          replyText: null,
          sessionId: resConvId,
          ...(authUsage ? { authoritativeUsage: authUsage } : {}),
          ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
          ...(authTurns !== undefined ? { authoritativeTurnsCount: authTurns } : {}),
        };
      }

      const reply = !this.hasReply ? responseText : null;
      if (reply) {
        this.hasReply = true;
        const bounded = formatTraceTextBounded(reply);
        events.push({
          type: "assistant.message",
          turnIndex: Math.max(1, this.turnIndex),
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
      }
      const doneLine = sec ? `✓ 执行完成 (耗时 ${sec}s)\n` : "";
      return {
        events,
        displayText: reply ? `${reply}\n${doneLine}` : doneLine,
        replyText: reply,
        sessionId: resConvId,
        ...(authUsage ? { authoritativeUsage: authUsage } : {}),
        ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
        ...(authTurns !== undefined ? { authoritativeTurnsCount: authTurns } : {}),
      };
    }

    return { events: [], displayText: "", replyText: null, sessionId };
  }

  feedLine(rawLine: string): AdapterLineResult {
    const trimmed = rawLine.trim();
    if (!trimmed || CLI_NOISE_RE.test(trimmed)) {
      return { events: [], displayText: "", replyText: null };
    }
    if (trimmed.startsWith("AGY_ERROR:")) {
      const jsonPart = trimmed.slice("AGY_ERROR:".length).trim();
      try {
        const errObj = JSON.parse(jsonPart) as Record<string, unknown>;
        const msg =
          typeof errObj.short_error === "string" && errObj.short_error.trim()
            ? errObj.short_error.trim()
            : typeof errObj.message === "string" && errObj.message.trim()
              ? errObj.message.trim()
              : trimmed;
        const cleanErr = sanitizeOutput(msg, 2000).text;
        this.lastErrorMessage = cleanErr;
        return {
          events: [{ type: "run.error", message: cleanErr }],
          displayText: `❌ ${msg}\n`,
          replyText: null,
        };
      } catch {
        // Fall through to plain line handling
      }
    }
    if (!trimmed.startsWith("{")) {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: trimmed,
      };
    }

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: trimmed,
      };
    }

    if (typeof evt.event === "string") {
      return this.handleAgyEventEnvelope(evt);
    }

    if (typeof evt.type !== "string") {
      return {
        events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 8192).text }],
        displayText: `${trimmed}\n`,
        replyText: null,
      };
    }

    const sessionId =
      typeof evt.conversation_id === "string"
        ? evt.conversation_id
        : typeof evt.session_id === "string"
          ? evt.session_id
          : typeof evt.sessionId === "string"
            ? evt.sessionId
            : undefined;
    const type = String(evt.type ?? "");
    const events: PartialTraceEvent[] = [];
    const displayParts: string[] = [];
    const replyParts: string[] = [];

    if (type === "system" && evt.subtype === "init") {
      const actual = typeof evt.model === "string" && evt.model.trim() ? evt.model.trim() : this.requestedModel;
      return {
        events: [],
        displayText: `⚡ AGY 引擎已就绪 (model: ${actual})\n`,
        replyText: null,
        sessionId,
        ...(typeof evt.model === "string" && evt.model.trim() ? { effectiveModel: evt.model.trim() } : {}),
      };
    }

    if (type === "assistant" || type === "message") {
      const msg = (evt.message && typeof evt.message === "object" ? evt.message : evt) as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : null;
      this.turnIndex++;
      events.push({ type: "turn.start", turnIndex: this.turnIndex });
      if (content) {
        for (const rawBlock of content) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const b = rawBlock as Record<string, unknown>;
          if ((b.type === "thinking" || b.type === "thought") && typeof (b.thinking ?? b.text) === "string") {
            const txt = String(b.thinking ?? b.text).trim();
            if (txt) {
              const bounded = formatTraceTextBounded(txt);
              events.push({ type: "thinking", turnIndex: this.turnIndex, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
              displayParts.push(`💭 ${txt}`);
            }
          } else if ((b.type === "tool_use" || b.type === "tool_call" || b.type === "function_call") && typeof (b.name ?? b.tool) === "string") {
            const toolName = String(b.name ?? b.tool);
            const callId = typeof b.id === "string" ? b.id : `agy-${this.turnIndex}-${events.length}`;
            const rawIn = b.input ?? b.arguments ?? b.args;
            const summary = summarizeToolInput(rawIn);
            const category = classifyToolName(toolName, rawIn);
            const files = extractTouchedFiles(toolName, rawIn).all;
            const wbCommand = extractWbCommand(toolName, rawIn);
            const inp = formatToolInputBounded(rawIn);
            this.pendingTools.set(callId, {
              name: toolName,
              category,
              summary,
              startedAt: Date.now(),
              files,
              wbCommand,
              turnIndex: this.turnIndex,
            });
            events.push({
              type: "tool.start",
              turnIndex: this.turnIndex,
              callId,
              toolName,
              category,
              summary,
              ...(inp.text !== undefined ? { inputText: inp.text } : {}),
              ...(inp.truncated ? { inputTruncated: true } : {}),
              ...(files.length > 0 ? { filesTouched: files } : {}),
              ...(wbCommand ? { wbCommand } : {}),
            });
            displayParts.push(`🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}`);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            const txt = b.text.trim();
            const bounded = formatTraceTextBounded(txt);
            events.push({ type: "assistant.message", turnIndex: this.turnIndex, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
            displayParts.push(txt);
            replyParts.push(txt);
            this.hasReply = true;
          }
        }
      } else if (typeof msg.text === "string" && msg.text.trim()) {
        const txt = msg.text.trim();
        const bounded = formatTraceTextBounded(txt);
        events.push({ type: "assistant.message", turnIndex: this.turnIndex, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
        displayParts.push(txt);
        replyParts.push(txt);
        this.hasReply = true;
      }
      if (msg.usage && typeof msg.usage === "object") {
        const u = normalizeUsageAnthropic(msg.usage as Record<string, unknown>);
        events.push({ type: "turn.end", turnIndex: this.turnIndex, contextTokens: u.inputTokens || undefined, usage: u });
      }
      return {
        events,
        displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
        replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
        sessionId,
      };
    }

    if (type === "user" && evt.message && typeof evt.message === "object") {
      const content = Array.isArray((evt.message as { content?: unknown }).content)
        ? ((evt.message as { content: unknown[] }).content)
        : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const b = rawBlock as Record<string, unknown>;
        if (b.type !== "tool_result" && b.type !== "function_response") continue;
        const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : `agy-${this.turnIndex}`;
        const pending = this.pendingTools.get(callId);
        if (pending) this.pendingTools.delete(callId);
        const boundedOut = formatToolOutputBounded(b.content ?? b.response ?? b.output);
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
          ...(b.is_error === true ? { isError: true } : {}),
          ...(pending ? { durationMs: Math.max(0, Date.now() - pending.startedAt) } : {}),
          ...(pending?.files && pending.files.length > 0 ? { filesTouched: pending.files } : {}),
          ...(pending?.wbCommand ? { wbCommand: pending.wbCommand } : {}),
        });
      }
      return { events, displayText: "", replyText: null, sessionId };
    }

    if (type === "thinking" || type === "thought") {
      const txt = typeof (evt.text ?? evt.thinking) === "string" ? String(evt.text ?? evt.thinking).trim() : "";
      if (!txt) return { events: [], displayText: "", replyText: null, sessionId };
      const bounded = formatTraceTextBounded(txt);
      return {
        events: [{ type: "thinking", turnIndex: Math.max(1, this.turnIndex), text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) }],
        displayText: `💭 ${txt}\n`,
        replyText: null,
        sessionId,
      };
    }

    if (type === "tool_use" || type === "tool_call") {
      const turn = Math.max(1, this.turnIndex || 1);
      const toolName = String(evt.name ?? evt.tool ?? "tool");
      const callId = typeof evt.id === "string" ? evt.id : `agy-${turn}-${Date.now()}`;
      const rawIn = evt.input ?? evt.arguments;
      const summary = summarizeToolInput(rawIn);
      const category = classifyToolName(toolName, rawIn);
      const files = extractTouchedFiles(toolName, rawIn).all;
      const wbCommand = extractWbCommand(toolName, rawIn);
      const inp = formatToolInputBounded(rawIn);
      this.pendingTools.set(callId, {
        name: toolName,
        category,
        summary,
        startedAt: Date.now(),
        files,
        wbCommand,
        turnIndex: turn,
      });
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

    if (type === "tool_result") {
      const turn = Math.max(1, this.turnIndex || 1);
      const callId = typeof (evt.tool_use_id ?? evt.callId ?? evt.id) === "string" ? String(evt.tool_use_id ?? evt.callId ?? evt.id) : `agy-${turn}`;
      const pending = this.pendingTools.get(callId);
      if (pending) this.pendingTools.delete(callId);
      const boundedOut = formatToolOutputBounded(evt.output ?? evt.content ?? evt.result);
      return {
        events: [
          {
            type: "tool.end",
            turnIndex: turn,
            callId,
            toolName: pending?.name ?? String(evt.name ?? evt.tool ?? "tool"),
            category: pending?.category ?? "other",
            summary: pending?.summary ?? "",
            ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
            ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
            ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
            ...(evt.is_error === true ? { isError: true } : {}),
            ...(pending ? { durationMs: Math.max(0, Date.now() - pending.startedAt) } : {}),
            ...(pending?.files && pending.files.length > 0 ? { filesTouched: pending.files } : {}),
            ...(pending?.wbCommand ? { wbCommand: pending.wbCommand } : {}),
          },
        ],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "result") {
      const resultText = typeof evt.result === "string" && evt.result.trim() ? evt.result.trim() : null;
      const authUsage = evt.usage && typeof evt.usage === "object" ? normalizeUsageAnthropic(evt.usage as Record<string, unknown>) : undefined;
      const authCost = typeof evt.total_cost_usd === "number" && Number.isFinite(evt.total_cost_usd) ? evt.total_cost_usd : undefined;
      const reply = !this.hasReply ? resultText : null;
      if (reply) {
        const bounded = formatTraceTextBounded(reply);
        events.push({ type: "assistant.message", turnIndex: Math.max(1, this.turnIndex), text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) });
      }
      if (evt.is_error) {
        events.push({ type: "run.error", message: resultText ? sanitizeOutput(resultText, 2000).text : "AGY 执行失败" });
      }
      return {
        events,
        displayText: evt.is_error ? `❌ ${resultText ?? "执行失败"}\n` : reply ? `${reply}\n` : "",
        replyText: evt.is_error ? null : reply,
        sessionId,
        ...(authUsage ? { authoritativeUsage: authUsage } : {}),
        ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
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

    return {
      events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, 4096).text }],
      displayText: "",
      replyText: null,
      sessionId,
    };
  }

  flush(): AdapterLineResult | null {
    const events: PartialTraceEvent[] = [];
    const displayParts: string[] = [];
    const replyParts: string[] = [];

    for (const [stepIndex, rawThink] of this.pendingThinkingByStep.entries()) {
      const clean = rawThink.trim();
      if (!clean) continue;
      const turn = this.ensureStepTurn(stepIndex, events);
      const bounded = formatTraceTextBounded(clean);
      events.push({
        type: "thinking",
        turnIndex: turn,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      displayParts.push(`💭 ${clean}`);
    }
    this.pendingThinkingByStep.clear();

    for (const [stepIndex, rawResp] of this.pendingResponseByStep.entries()) {
      const clean = rawResp.trim();
      if (!clean) continue;
      const turn = this.ensureStepTurn(stepIndex, events);
      const bounded = formatTraceTextBounded(clean);
      events.push({
        type: "assistant.message",
        turnIndex: turn,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      displayParts.push(clean);
      replyParts.push(clean);
      this.hasReply = true;
    }
    this.pendingResponseByStep.clear();

    if (events.length === 0) return null;
    return {
      events,
      displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
      replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
    };
  }
}
