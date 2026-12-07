import { createCodexApprovalHook } from "./codex_approval_hook.ts";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { RunTokenUsage } from "../core/types.ts";
import { sanitizeOutput } from "../core/validate.ts";
import {
  canonicalizeTargetPath,
  unwrapSingleShellWrapper,
  type ApprovalEvaluationResult,
  type ApprovalRequestInput,
} from "./approval_broker.ts";
import type { RunPermissionPolicy, SteerResult } from "./drivers/types.ts";
import {
  classifyToolName,
  extractTouchedFiles,
  extractWbCommand,
  formatToolInputBounded,
  formatToolOutputBounded,
  formatTraceTextBounded,
  summarizeToolInput,
  toSafeCount,
  type PartialTraceEvent,
} from "./stream_adapters.ts";

export interface CodexAppServerOptions {
  cwd: string;
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  resumedSessionId?: string;
  readOnly?: boolean;
  permissionPolicy?: RunPermissionPolicy;
  onActivity?: () => void;
  onSessionId?: (sessionId: string) => void;
  onDelta?: (channel: "text" | "thinking", delta: string) => void;
  onTraceEvent?: (event: PartialTraceEvent) => void;
  onContextUsage?: (update: { contextTokens?: number; usage?: RunTokenUsage }) => void;
  onUsage?: (usage: RunTokenUsage, turnsCount?: number) => void;
  onReplyText?: (text: string) => void;
  onDisplayText?: (text: string) => void;
  onWarning?: (line: string) => void;
  onApprovalRequest?: (req: ApprovalRequestInput) => Promise<ApprovalEvaluationResult>;
}

export interface CodexAppServerHandle {
  done: Promise<{ exitCode: number; sessionId?: string; errorMessage?: string; handshakeFailed?: boolean }>;
  cancel: () => void;
  steer: (input: { text: string; steerId: string }) => Promise<SteerResult>;
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const COMMAND_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "execCommandApproval",
]);
const FILE_CHANGE_APPROVAL_METHODS = new Set(["item/fileChange/requestApproval", "applyPatchApproval"]);
const SHELL_INTERPRETER_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

interface PreToolApprovalRecord {
  callId: string;
  threadId?: string;
  turnId?: string;
  kind: ApprovalRequestInput["kind"];
  cwd: string;
  command?: string;
  paths: string[];
  result: ApprovalEvaluationResult;
}

function hasExpandedApprovalScope(params: Record<string, unknown>): boolean {
  if (params.networkApprovalContext !== undefined && params.networkApprovalContext !== null) {
    return true;
  }
  if (typeof params.grantRoot === "string" && params.grantRoot.trim().length > 0) {
    return true;
  }
  const hasNonEmptyGrant = (value: unknown): boolean => {
    if (value === true) return true;
    if (typeof value === "string") return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object") {
      return Object.values(value as Record<string, unknown>).some(hasNonEmptyGrant);
    }
    return false;
  };
  return hasNonEmptyGrant(params.additionalPermissions);
}

function unwrapArgvShellWrapper(argv: unknown): string | undefined {
  if (!Array.isArray(argv) || argv.length < 3 || !argv.every((v) => typeof v === "string")) {
    return undefined;
  }
  const tokens = argv as string[];
  const binRaw = tokens[0]!.trim();
  const slashIdx = binRaw.lastIndexOf("/");
  const bin = (slashIdx >= 0 ? binRaw.slice(slashIdx + 1) : binRaw).toLowerCase();
  if (!SHELL_INTERPRETER_NAMES.has(bin)) return undefined;
  for (let i = 1; i < tokens.length - 1; i += 1) {
    const arg = tokens[i]!;
    if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return undefined;
    if (arg === "-c" || arg.includes("c")) {
      return i + 1 === tokens.length - 1 ? tokens[i + 1]!.trim() : undefined;
    }
  }
  return undefined;
}

function extractStage2UnwrappedCommand(
  command: string | undefined,
  params: Record<string, unknown>,
  startedItem?: Record<string, unknown>,
): string | undefined {
  for (const src of [params, startedItem]) {
    if (!src) continue;
    for (const key of ["command", "cmd", "argv", "parsedCmd"]) {
      const fromArray = unwrapArgvShellWrapper(src[key]);
      if (fromArray) return fromArray;
    }
  }
  if (!command) return undefined;
  const unwrapped = unwrapSingleShellWrapper(command);
  return unwrapped !== null ? unwrapped.trim() : undefined;
}

function matchesPreToolApproval(
  cached: PreToolApprovalRecord,
  candidate: {
    callId: string;
    threadId?: string;
    turnId?: string;
    kind: ApprovalRequestInput["kind"];
    cwd: string;
    command?: string;
    unwrappedCommand?: string;
    paths: string[];
    params: Record<string, unknown>;
  },
): boolean {
  if (!cached.result.allowed) return false;
  if (cached.callId !== candidate.callId) return false;
  if (cached.threadId && candidate.threadId && cached.threadId !== candidate.threadId) return false;
  if (cached.turnId && candidate.turnId && cached.turnId !== candidate.turnId) return false;
  if (cached.kind !== candidate.kind) return false;
  if (cached.cwd !== candidate.cwd) return false;
  if (hasExpandedApprovalScope(candidate.params)) return false;

  if (candidate.kind === "command") {
    if (!cached.command || !candidate.command) return false;
    const stage1Cmd = cached.command.trim();
    const stage2Raw = candidate.command.trim();
    const cmdMatched =
      stage1Cmd === stage2Raw ||
      (candidate.unwrappedCommand !== undefined && stage1Cmd === candidate.unwrappedCommand);
    if (!cmdMatched) return false;
    if (candidate.paths.length > 0) {
      const cachedPaths = new Set(cached.paths);
      if (!candidate.paths.every((p) => cachedPaths.has(p))) return false;
    }
    return true;
  }

  if (candidate.kind === "file_write") {
    if (cached.paths.length === 0 || candidate.paths.length === 0) return false;
    const cachedPaths = new Set(cached.paths);
    return candidate.paths.every((p) => cachedPaths.has(p));
  }

  return false;
}

function resolvePermissionPolicy(options: CodexAppServerOptions): RunPermissionPolicy {
  if (options.permissionPolicy) return options.permissionPolicy;
  return options.readOnly ? "read_only" : "write";
}

function extractCodexCommand(
  params: Record<string, unknown>,
  startedItem?: Record<string, unknown>,
): string | undefined {
  for (const src of [params, startedItem]) {
    if (!src) continue;
    for (const key of ["command", "cmd", "argv", "parsedCmd"]) {
      const val = src[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (Array.isArray(val) && val.length > 0 && val.every((v) => typeof v === "string")) {
        const joined = val.join(" ").trim();
        if (joined) return joined;
      }
    }
  }
  return undefined;
}

function extractCodexFilePaths(
  params: Record<string, unknown>,
  startedItem?: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  const pushPath = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };
  const collectChanges = (raw: unknown) => {
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string") pushPath(entry);
        else if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          pushPath(rec.path ?? rec.file ?? rec.filePath ?? rec.target);
        }
      }
    } else if (raw && typeof raw === "object") {
      for (const key of Object.keys(raw as Record<string, unknown>)) {
        pushPath(key);
      }
    }
  };
  for (const src of [params, startedItem]) {
    if (!src) continue;
    pushPath(src.path);
    pushPath(src.filePath);
    pushPath(src.file);
    collectChanges(src.changes);
    collectChanges(src.fileChanges);
    collectChanges(src.files);
    collectChanges(src.paths);
    for (const f of extractTouchedFiles("file_change", src).all) {
      pushPath(f);
    }
  }
  return Array.from(new Set(out));
}

function approvalDecision(
  policy: RunPermissionPolicy,
  isCommand: boolean,
): "accept" | "decline" {
  if (policy === "write") return "accept";
  if (policy === "active_review") return isCommand ? "accept" : "decline";
  return "decline";
}

function normalizeCodexTokenUsage(raw: Record<string, unknown>): RunTokenUsage | undefined {
  const inputTokens = toSafeCount(raw.inputTokens ?? raw.input_tokens);
  const cachedInput = toSafeCount(raw.cachedInputTokens ?? raw.cached_input_tokens);
  const cacheWrite = toSafeCount(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const outputTokens = toSafeCount(raw.outputTokens ?? raw.output_tokens);
  const reasoningTokens = toSafeCount(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens);
  const reportedTotal = toSafeCount(raw.totalTokens ?? raw.total_tokens);
  // OpenAI/Codex inputTokens already includes cachedInputTokens; derive uncached without double-counting.
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInput);
  const totalTokens = Math.max(reportedTotal, inputTokens + outputTokens + reasoningTokens);
  if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens: cachedInput,
    cacheWriteTokens: cacheWrite,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function joinTextSegments(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
          return (item as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Drives `codex app-server --stdio` over newline-delimited JSON-RPC 2.0 (v2 protocol),
 * emitting real-time text/thinking deltas and structured tool/turn trace events.
 */
export function driveCodexAppServerProcess(
  child: ChildProcess,
  options: CodexAppServerOptions,
): CodexAppServerHandle {
  let nextId = 1;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let closed = false;
  let cancelled = false;
  let turnDispatched = false;
  let permissionSetupFailed = false;
  let turnActive = false;
  let turnCompleted = false;
  const policy = resolvePermissionPolicy(options);
  const preToolApprovals = new Map<string, PreToolApprovalRecord>();
  const approvalHook = options.onApprovalRequest
    ? createCodexApprovalHook(async (req, meta) => {
        const result = await options.onApprovalRequest!(req);
        if (result.allowed && meta?.callId) {
          const normCwd = canonicalizeTargetPath(req.cwd ?? options.cwd, options.cwd);
          const normPaths = (req.paths ?? []).map((p) => canonicalizeTargetPath(p, normCwd));
          preToolApprovals.set(meta.callId, {
            callId: meta.callId,
            ...(meta.threadId ? { threadId: meta.threadId } : {}),
            ...(meta.turnId ? { turnId: meta.turnId } : {}),
            kind: req.kind,
            cwd: normCwd,
            ...(req.command?.trim() ? { command: req.command.trim() } : {}),
            paths: normPaths,
            result,
          });
        }
        return result;
      })
    : undefined;
  let turnIndex = 0;
  let lineBuf = "";
  let latestUsage: RunTokenUsage | undefined;
  let latestContextTokens: number | undefined;
  const pending = new Map<number, PendingRpc>();
  const startedToolItems = new Map<string, number>();
  const startedItemsById = new Map<string, Record<string, unknown>>();
  const agentMessageDeltas = new Map<string, string>();
  const reasoningDeltas = new Map<string, string>();
  const completedAgentItems = new Set<string>();
  const completedReasoningItems = new Set<string>();
  const replySegments: string[] = [];
  const postToolReplySegments: string[] = [];

  let resolveTurnCompletion: ((turn: Record<string, unknown>) => void) | null = null;
  let rejectTurnCompletion: ((err: Error) => void) | null = null;
  const turnCompletionPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveTurnCompletion = resolve;
    rejectTurnCompletion = reject;
  });
  // Prevent unhandled rejection if child exits or is cancelled before turnCompletionPromise is awaited.
  turnCompletionPromise.catch(() => {});

  // Ignore async EPIPE/broken-pipe errors when writing to a concurrently exiting child stdin.
  child.stdin?.on("error", () => {});

  const writeJsonLine = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write failures if child exited concurrently.
    }
  };

  const sendRequest = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      // 已关闭的传输必须立即失败，避免在进程退出后继续等待永不返回的响应。
      if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        reject(new Error("codex app-server 传输已关闭"));
        return;
      }
      pending.set(id, {
        method,
        resolve: (res) => resolve(res as T),
        reject,
      });
      writeJsonLine({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handleServerRequest = async (id: unknown, method: string, params: Record<string, unknown>) => {
    if (COMMAND_APPROVAL_METHODS.has(method) || FILE_CHANGE_APPROVAL_METHODS.has(method)) {
      const isCommand = COMMAND_APPROVAL_METHODS.has(method);
      if (options.onApprovalRequest) {
        const itemId =
          typeof params.itemId === "string"
            ? params.itemId
            : typeof params.callId === "string"
              ? params.callId
              : "";
        const startedItem = itemId ? startedItemsById.get(itemId) : undefined;
        const reqCwd =
          typeof params.cwd === "string" && params.cwd.trim()
            ? params.cwd.trim()
            : typeof startedItem?.cwd === "string" && startedItem.cwd.trim()
              ? startedItem.cwd.trim()
              : undefined;
        let reqInput: ApprovalRequestInput;
        if (isCommand) {
          const command = extractCodexCommand(params, startedItem);
          const extraPaths = extractCodexFilePaths(params, startedItem);
          reqInput = {
            protocol: "codex",
            kind: "command",
            toolName: "exec",
            title: command || method,
            ...(command ? { command } : {}),
            ...(extraPaths.length > 0 ? { paths: extraPaths } : {}),
            ...(reqCwd ? { cwd: reqCwd } : {}),
            rawInput: params,
          };
        } else {
          const paths = extractCodexFilePaths(params, startedItem);
          reqInput = {
            protocol: "codex",
            kind: "file_write",
            toolName: "file_change",
            title: paths[0] ? `file_change: ${paths[0]}` : method,
            ...(paths.length > 0 ? { paths } : {}),
            ...(reqCwd ? { cwd: reqCwd } : {}),
            rawInput: params,
          };
        }
        let reusedResult: ApprovalEvaluationResult | undefined;
        if (itemId) {
          const cached = preToolApprovals.get(itemId);
          if (cached) {
            // 严格一次性消费：同调用进入原生审批阶段后立即移除前置缓存，防止重复复用。
            preToolApprovals.delete(itemId);
            const normCwd = canonicalizeTargetPath(reqCwd ?? options.cwd, options.cwd);
            const normPaths = (reqInput.paths ?? []).map((p) => canonicalizeTargetPath(p, normCwd));
            const reqThreadId =
              typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : threadId;
            const reqTurnId =
              typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : turnId;
            const unwrappedCommand = isCommand
              ? extractStage2UnwrappedCommand(reqInput.command, params, startedItem)
              : undefined;
            if (
              matchesPreToolApproval(cached, {
                callId: itemId,
                ...(reqThreadId ? { threadId: reqThreadId } : {}),
                ...(reqTurnId ? { turnId: reqTurnId } : {}),
                kind: reqInput.kind,
                cwd: normCwd,
                ...(reqInput.command ? { command: reqInput.command } : {}),
                ...(unwrappedCommand ? { unwrappedCommand } : {}),
                paths: normPaths,
                params,
              })
            ) {
              reusedResult = cached.result;
            }
          }
        }
        let result: ApprovalEvaluationResult;
        if (reusedResult) {
          result = reusedResult;
        } else {
          try {
            result = await options.onApprovalRequest(reqInput);
          } catch {
            result = {
              allowed: false,
              tier: "L2",
              resolution: "auto_denied",
              ruleKey: "deny:broker_error",
            };
          }
        }
        if (closed || cancelled) return;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          result: { decision: result.allowed ? "accept" : "decline" },
        });
        // 仅人类在 L3 交互审批中拒绝并填写指导理由时才通过 turn/steer 回传，L2 策略自动拒绝不伪造用户引导。
        if (
          !result.allowed &&
          result.tier === "L3" &&
          result.resolution === "denied" &&
          result.reason?.trim() &&
          threadId &&
          turnId
        ) {
          void sendRequest("turn/steer", {
            threadId, expectedTurnId: turnId,
            input: [{ type: "text", text: `审批拒绝理由：${result.reason.trim()}` }],
          }).catch((error) => { options.onWarning?.(`拒绝理由发送失败：${String(error)}`); });
        }
        return;
      }
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: { decision: approvalDecision(policy, isCommand) },
      });
      return;
    }
    writeJsonLine({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    });
  };

  const handleItemStarted = (item: Record<string, unknown>) => {
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turnIndex}-${Date.now()}`;
    if (typeof item.id === "string" && item.id) {
      startedItemsById.set(item.id, item);
    }
    const turn = Math.max(1, turnIndex);

    if (itemType === "commandExecution") {
      postToolReplySegments.length = 0;
      startedToolItems.set(callId, Date.now());
      const command = typeof item.command === "string" ? item.command : "";
      const wbCommand = extractWbCommand("bash", { command });
      const inp = formatToolInputBounded({ command });
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "exec",
        category: wbCommand ? "wb_cli" : "bash",
        summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(wbCommand ? { wbCommand } : {}),
      });
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      postToolReplySegments.length = 0;
      startedToolItems.set(callId, Date.now());
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      const argsObj = item.arguments;
      const wbCommand = extractWbCommand(toolName, argsObj);
      const files = extractTouchedFiles(toolName, argsObj).all;
      const inp = formatToolInputBounded(argsObj);
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName,
        category: wbCommand ? "wb_cli" : "mcp",
        summary: summarizeToolInput(argsObj),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
        ...(wbCommand ? { wbCommand } : {}),
      });
      return;
    }

    if (itemType === "webSearch") {
      postToolReplySegments.length = 0;
      startedToolItems.set(callId, Date.now());
      const query = typeof item.query === "string" ? item.query : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
    }
  };

  const handleItemCompleted = (item: Record<string, unknown>) => {
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turnIndex}`;
    startedItemsById.delete(callId);
    preToolApprovals.delete(callId);
    const turn = Math.max(1, turnIndex);
    const startedAt = startedToolItems.get(callId);
    if (startedAt !== undefined) startedToolItems.delete(callId);
    const reportedDuration =
      typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? Math.round(item.durationMs)
        : undefined;
    const durationMs = reportedDuration ?? (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);

    if (itemType === "agentMessage") {
      completedAgentItems.add(callId);
      const rawText = typeof item.text === "string" ? item.text : agentMessageDeltas.get(callId) ?? "";
      agentMessageDeltas.delete(callId);
      const clean = rawText.trim();
      if (!clean) return;
      const bounded = formatTraceTextBounded(clean);
      options.onTraceEvent?.({
        type: "assistant.message",
        turnIndex: turn,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`${clean}\n`);
      replySegments.push(clean);
      postToolReplySegments.push(clean);
      return;
    }

    if (itemType === "reasoning") {
      completedReasoningItems.add(callId);
      const summaryTxt = joinTextSegments(item.summary).trim();
      const contentTxt = joinTextSegments(item.content).trim();
      const rawThink = contentTxt || summaryTxt || (reasoningDeltas.get(callId) ?? "").trim();
      reasoningDeltas.delete(callId);
      if (!rawThink) return;
      const bounded = formatTraceTextBounded(rawThink);
      options.onTraceEvent?.({
        type: "thinking",
        turnIndex: turn,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`💭 ${rawThink}\n`);
      return;
    }

    if (itemType === "commandExecution") {
      const command = typeof item.command === "string" ? item.command : "";
      const rawOut = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const wbCommand = extractWbCommand("bash", { command });
      const cat = wbCommand ? "wb_cli" : "bash";
      const summary = command.replace(/\s+/g, " ").trim().slice(0, 90);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded({ command });
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "exec",
          category: cat,
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(wbCommand ? { wbCommand } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(rawOut);
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "exec",
        category: cat,
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(exitCode !== null && exitCode !== 0 ? { isError: true } : {}),
        exitCode,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(wbCommand ? { wbCommand } : {}),
      });
      options.onDisplayText?.(`exec: ${summary}\n`);
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      const argsObj = item.arguments;
      const wbCommand = extractWbCommand(toolName, argsObj);
      const files = extractTouchedFiles(toolName, argsObj).all;
      const summary = summarizeToolInput(argsObj);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded(argsObj);
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName,
          category: wbCommand ? "wb_cli" : "mcp",
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(files.length > 0 ? { filesTouched: files } : {}),
          ...(wbCommand ? { wbCommand } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(item.error ?? item.result ?? item.contentItems);
      const isError = Boolean(item.error) || item.status === "failed" || item.success === false;
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName,
        category: wbCommand ? "wb_cli" : "mcp",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(isError ? { isError: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
        ...(wbCommand ? { wbCommand } : {}),
      });
      options.onDisplayText?.(`🔧 调用工具: ${toolName}\n`);
      return;
    }

    if (itemType === "webSearch") {
      const query = typeof item.query === "string" ? item.query : "";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "web_search",
          category: "web",
          summary: query.slice(0, 90),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
      options.onDisplayText?.(`🔧 web_search (${query.slice(0, 90)})\n`);
      return;
    }

    if (itemType === "fileChange") {
      postToolReplySegments.length = 0;
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes
        .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
        .filter(Boolean);
      const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "file_change",
        category: "write",
        summary,
        output: summary,
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      return;
    }

    if (itemType === "contextCompaction") {
      options.onTraceEvent?.({
        type: "context.compaction",
        turnIndex: turn,
        mode: "explicit",
      });
    }
  };

  const handleNotification = (method: string, params: Record<string, unknown>) => {
    if (method === "turn/started") {
      turnIndex += 1;
      const tObj = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      if (tObj && typeof tObj.id === "string") turnId = tObj.id;
      if (!turnCompleted && !cancelled && !closed) {
        turnActive = true;
      }
      options.onTraceEvent?.({ type: "turn.start", turnIndex });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        agentMessageDeltas.set(itemId, (agentMessageDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("text", delta);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        reasoningDeltas.set(itemId, (reasoningDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("thinking", delta);
      return;
    }

    if (method === "item/started" && params.item && typeof params.item === "object") {
      handleItemStarted(params.item as Record<string, unknown>);
      return;
    }

    if (method === "item/completed" && params.item && typeof params.item === "object") {
      handleItemCompleted(params.item as Record<string, unknown>);
      return;
    }

    if (method === "thread/tokenUsage/updated" && params.tokenUsage && typeof params.tokenUsage === "object") {
      const tu = params.tokenUsage as Record<string, unknown>;
      const total = tu.total && typeof tu.total === "object" ? (tu.total as Record<string, unknown>) : null;
      const last = tu.last && typeof tu.last === "object" ? (tu.last as Record<string, unknown>) : null;
      const normalized = total ? normalizeCodexTokenUsage(total) : last ? normalizeCodexTokenUsage(last) : undefined;
      if (normalized) {
        latestUsage = normalized;
        options.onUsage?.(normalized, Math.max(1, turnIndex));
      }
      const lastInput = last ? toSafeCount(last.inputTokens ?? last.input_tokens) : 0;
      if (lastInput > 0) latestContextTokens = lastInput;
      if (lastInput > 0 || normalized) {
        options.onContextUsage?.({
          ...(lastInput > 0 ? { contextTokens: lastInput } : {}),
          ...(normalized ? { usage: normalized } : {}),
        });
      }
      return;
    }

    if (method === "turn/completed") {
      turnCompleted = true;
      turnActive = false;
      preToolApprovals.clear();
      const tObj = (params.turn && typeof params.turn === "object" ? params.turn : {}) as Record<string, unknown>;
      resolveTurnCompletion?.(tObj);
      return;
    }

    if (method === "error") {
      const errObj = params.error && typeof params.error === "object" ? (params.error as Record<string, unknown>) : null;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof params.message === "string"
            ? params.message
            : "";
      if (msg && params.willRetry !== true) {
        options.onWarning?.(`[codex] ${msg}\n`);
      }
    }
  };

  const handleLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    options.onActivity?.();

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    if (hasId && hasMethod) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      void handleServerRequest(msg.id, String(msg.method), params);
      return;
    }

    if (hasId && !hasMethod) {
      const idNum = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const req = pending.get(idNum);
      if (!req) return;
      pending.delete(idNum);
      if (msg.error && typeof msg.error === "object") {
        const errRec = msg.error as Record<string, unknown>;
        const errMsg = typeof errRec.message === "string" ? errRec.message : JSON.stringify(msg.error);
        req.reject(new Error(`${req.method}: ${errMsg}`));
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    if (hasMethod) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      handleNotification(String(msg.method), params);
    }
  };

  const utf8Decoder = new StringDecoder("utf8");
  const onStdoutData = (buf: Buffer) => {
    if (buf.length > 0) options.onActivity?.();
    const chunk = utf8Decoder.write(buf);
    let nlIdx = chunk.indexOf("\n");
    if (nlIdx === -1) {
      lineBuf += chunk;
      return;
    }
    let start = 0;
    let first = true;
    while (nlIdx !== -1) {
      const piece = chunk.slice(start, nlIdx);
      let line = first ? lineBuf + piece : piece;
      if (first) {
        lineBuf = "";
        first = false;
      }
      if (line.endsWith("\r")) line = line.slice(0, -1);
      handleLine(line);
      start = nlIdx + 1;
      nlIdx = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) {
      lineBuf = chunk.slice(start);
    }
  };

  const rejectAllPending = (err: Error) => {
    for (const req of pending.values()) {
      req.reject(err);
    }
    pending.clear();
    rejectTurnCompletion?.(err);
  };

  child.stdout?.on("data", onStdoutData);

  const onExitOrClose = (code: number | null) => {
    closed = true;
    turnActive = false;
    turnCompleted = true;
    rejectAllPending(new Error(`codex app-server exited unexpectedly (code=${code ?? "null"})`));
  };
  const onChildError = (err: Error) => {
    closed = true;
    turnActive = false;
    turnCompleted = true;
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const cleanupChild = () => {
    approvalHook?.stop();
    preToolApprovals.clear();
    closed = true;
    turnActive = false;
    turnCompleted = true;
    for (const req of pending.values()) {
      req.reject(new Error("codex app-server session finished"));
    }
    pending.clear();
    child.stdout?.off("data", onStdoutData);
    child.off("close", onExitOrClose);
    child.off("error", onChildError);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
  };

  const runProtocol = async (): Promise<{
    exitCode: number;
    sessionId?: string;
    errorMessage?: string;
    handshakeFailed?: boolean;
  }> => {
    try {
      await sendRequest("initialize", {
        clientInfo: { name: "workbench", title: "Workbench", version: "5.0.0" },
        capabilities: { experimentalApi: true },
      });
      writeJsonLine({ jsonrpc: "2.0", method: "initialized" });

      const resolvedModel = options.model && options.model !== "default" ? options.model : undefined;
      const sandboxMode = policy === "read_only" ? "read-only" : "workspace-write";
      const approvalPolicy = "on-request";

      let threadResult: Record<string, unknown> | null = null;
      if (options.resumedSessionId) {
        try {
          const resumed = await sendRequest<Record<string, unknown>>("thread/resume", {
            threadId: options.resumedSessionId,
            cwd: options.cwd,
            approvalPolicy,
            sandbox: sandboxMode,
            ...(approvalHook ? { config: approvalHook.config } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
          });
          if (resumed?.thread && typeof (resumed.thread as Record<string, unknown>).id === "string") {
            threadResult = resumed;
          }
        } catch (err) {
          // 仅“会话不存在/过期”可透明新建；传输中断必须向上抛出并标记握手失败。
          if (closed) throw err;
        }
      }

      if (!threadResult) {
        threadResult = await sendRequest<Record<string, unknown>>("thread/start", {
          cwd: options.cwd,
          approvalPolicy,
          sandbox: sandboxMode,
          ...(approvalHook ? { config: approvalHook.config } : {}),
          ...(resolvedModel ? { model: resolvedModel } : {}),
        });
      }

      const threadObj = (threadResult?.thread && typeof threadResult.thread === "object"
        ? threadResult.thread
        : {}) as Record<string, unknown>;
      const resolvedThreadId = typeof threadObj.id === "string" ? threadObj.id : undefined;
      if (!resolvedThreadId) {
        throw new Error("codex app-server thread/start did not return thread.id");
      }
      threadId = resolvedThreadId;
      if (approvalHook) {
        permissionSetupFailed = true;
        const listed = await sendRequest<{ data?: Array<{ hooks?: Array<Record<string, unknown>> }> }>("hooks/list", { threadId });
        const hook = listed.data?.flatMap((entry) => entry.hooks ?? []).find((entry) => entry.command === approvalHook.command);
        if (!hook || hook.enabled !== true || hook.trustStatus !== "trusted" || hook.currentHash !== approvalHook.hash) {
          throw new Error("执行前审批钩子未启用或版本不兼容，已阻止任务启动");
        }
        permissionSetupFailed = false;
      }
      options.onSessionId?.(threadId);

      options.onDisplayText?.(
        `⚡ Codex App-Server 引擎已就绪 (model: ${resolvedModel ?? "default"}, thread: ${threadId})\n`,
      );

      turnDispatched = true;
      const turnRes = await sendRequest<Record<string, unknown>>("turn/start", {
        threadId,
        cwd: options.cwd,
        approvalPolicy,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
        input: [{ type: "text", text: options.prompt }],
      });
      const startedTurnObj = (turnRes?.turn && typeof turnRes.turn === "object"
        ? turnRes.turn
        : {}) as Record<string, unknown>;
      if (typeof startedTurnObj.id === "string") {
        turnId = startedTurnObj.id;
        if (!turnCompleted && !cancelled && !closed) {
          turnActive = true;
        }
      }

      const completedTurn = await turnCompletionPromise;
      if (lineBuf.trim()) {
        handleLine(lineBuf);
        lineBuf = "";
      }

      // Flush any trailing deltas if item/completed was skipped for an item.
      for (const [itemId, text] of agentMessageDeltas.entries()) {
        if (completedAgentItems.has(itemId)) continue;
        const clean = text.trim();
        if (!clean) continue;
        const bounded = formatTraceTextBounded(clean);
        options.onTraceEvent?.({
          type: "assistant.message",
          turnIndex: Math.max(1, turnIndex),
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
        options.onDisplayText?.(`${clean}\n`);
        replySegments.push(clean);
        postToolReplySegments.push(clean);
      }
      agentMessageDeltas.clear();

      for (const [itemId, text] of reasoningDeltas.entries()) {
        if (completedReasoningItems.has(itemId)) continue;
        const clean = text.trim();
        if (!clean) continue;
        const bounded = formatTraceTextBounded(clean);
        options.onTraceEvent?.({
          type: "thinking",
          turnIndex: Math.max(1, turnIndex),
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
      }
      reasoningDeltas.clear();

      const fullReply = (
        postToolReplySegments.join("\n\n").trim() ||
        replySegments[replySegments.length - 1]?.trim() ||
        ""
      ).trim();
      if (fullReply) {
        options.onReplyText?.(fullReply);
      }

      options.onTraceEvent?.({
        type: "turn.end",
        turnIndex: Math.max(1, turnIndex),
        ...(latestContextTokens !== undefined ? { contextTokens: latestContextTokens } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
      });

      const status = typeof completedTurn.status === "string" ? completedTurn.status : "completed";
      cleanupChild();

      if (status === "failed") {
        const errObj =
          completedTurn.error && typeof completedTurn.error === "object"
            ? (completedTurn.error as Record<string, unknown>)
            : null;
        const errMsg = sanitizeOutput(
          typeof errObj?.message === "string" ? errObj.message : "Codex turn failed",
          1500,
        ).text;
        options.onTraceEvent?.({ type: "run.error", message: errMsg });
        options.onDisplayText?.(`❌ ${errMsg}\n`);
        return { exitCode: 1, sessionId: threadId, errorMessage: errMsg };
      }

      if (status === "interrupted") {
        return { exitCode: 130, sessionId: threadId, errorMessage: "Codex turn interrupted" };
      }

      return { exitCode: 0, sessionId: threadId };
    } catch (err) {
      const errMsg = sanitizeOutput(err instanceof Error ? err.message : String(err), 1500).text;
      if (!cancelled) {
        options.onTraceEvent?.({ type: "run.error", message: errMsg });
        options.onDisplayText?.(`❌ ${errMsg}\n`);
      }
      cleanupChild();
      return {
        exitCode: 1,
        sessionId: threadId,
        errorMessage: errMsg,
        handshakeFailed: !turnDispatched && !cancelled && !permissionSetupFailed,
      };
    }
  };

  const steer = async (input: { text: string; steerId: string }): Promise<SteerResult> => {
    if (closed || cancelled) {
      return { accepted: false, mode: "native_mid_turn", reason: "not_running" };
    }
    if (!turnDispatched || ((!threadId || !turnId) && !turnCompleted)) {
      return { accepted: false, mode: "native_mid_turn", reason: "initializing" };
    }
    if (!turnActive || turnCompleted || !threadId || !turnId) {
      return { accepted: false, mode: "native_mid_turn", reason: "turn_completed" };
    }
    try {
      await sendRequest("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        clientUserMessageId: input.steerId,
        input: [{ type: "text", text: input.text }],
      });
      return {
        accepted: true,
        mode: "native_mid_turn",
        turnIndex: Math.max(1, turnIndex),
      };
    } catch (err) {
      return {
        accepted: false,
        mode: "native_mid_turn",
        reason: closed || cancelled ? "not_running" : "turn_completed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    done: runProtocol(),
    steer,
    cancel: () => {
      cancelled = true;
      turnActive = false;
      turnCompleted = true;
      if (threadId && turnId) {
        const id = nextId++;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          method: "turn/interrupt",
          params: { threadId, turnId },
        });
      }
      rejectAllPending(new Error("cancelled"));
    },
  };
}
