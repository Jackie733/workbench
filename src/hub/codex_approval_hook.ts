import { createHash, randomUUID } from "node:crypto";
import type { ApprovalEvaluationResult, ApprovalRequestInput } from "./approval_broker.ts";

export interface CodexHookCallMeta {
  callId?: string;
  threadId?: string;
  turnId?: string;
}

/** 每个驱动独占的执行前桥接；凭据和规则均不落盘。 */
export function createCodexApprovalHook(
  evaluate: (req: ApprovalRequestInput, meta?: CodexHookCallMeta) => Promise<ApprovalEvaluationResult>,
) {
  const token = randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== token) return new Response(null, { status: 403 });
      try {
        const input = await request.json() as Record<string, unknown>;
        const toolName = String(input.tool_name ?? "");
        const raw = input.tool_input as Record<string, unknown> | undefined;
        const command = typeof raw?.command === "string" ? raw.command : undefined;
        const patch = toolName === "apply_patch";
        const paths = patch && command
          ? [...command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1]!)
          : undefined;
        const meta: CodexHookCallMeta = {
          ...(typeof input.tool_use_id === "string" && input.tool_use_id.trim()
            ? { callId: input.tool_use_id.trim() }
            : {}),
          ...(typeof input.session_id === "string" && input.session_id.trim()
            ? { threadId: input.session_id.trim() }
            : {}),
          ...(typeof input.turn_id === "string" && input.turn_id.trim()
            ? { turnId: input.turn_id.trim() }
            : {}),
        };
        const result = await evaluate({
          protocol: "codex",
          kind: patch ? "file_write" : toolName === "Bash" ? "command" : "other",
          toolName,
          ...(command ? { command } : {}),
          ...(paths ? { paths } : {}),
          ...(typeof (raw?.workdir ?? raw?.cwd ?? input.cwd) === "string"
            ? { cwd: String(raw?.workdir ?? raw?.cwd ?? input.cwd) } : {}),
          rawInput: raw,
        }, meta);
        return Response.json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            ...(result.allowed ? {} : {
              permissionDecision: "deny",
              permissionDecisionReason: result.reason || "工作台拒绝了该操作",
            }),
          },
        });
      } catch {
        return Response.json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "审批仲裁失败，操作已阻止",
          },
        });
      }
    },
  });
  const source = `try {
    const body = await Bun.stdin.text();
    const response = await fetch(${JSON.stringify(server.url.href)}, {
      method: "POST", headers: { authorization: ${JSON.stringify(token)} }, body, proxy: ""
    });
    if (!response.ok) throw new Error("审批服务不可用");
    process.stdout.write(await response.text());
  } catch { process.stderr.write("审批服务不可用，操作已阻止"); process.exit(2); }`;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const handler = {
    type: "command", command: `${quote(process.execPath)} -e ${quote(source)}`,
    timeout: 86400, async: false, onFailure: "block",
  };
  // Codex 0.172 的规范化钩子身份；启动时再次对照 hooks/list，版本不匹配即停止。
  const identity = {
    event_name: "pre_tool_use",
    hooks: [{
      async: false, command: handler.command, timeout: 86400, type: "command",
    }],
    matcher: ".*",
  };
  const hash = "sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return {
    command: handler.command,
    hash,
    config: {
      "features.hooks": true,
      hooks: {
        PreToolUse: [{ matcher: ".*", hooks: [handler] }],
        state: { "/<session-flags>/config.toml:pre_tool_use:0:0": { enabled: true, trusted_hash: hash } },
      },
    },
    stop: () => server.stop(true),
  };
}
