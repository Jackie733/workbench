import { WorkbenchError } from "../../core/errors.ts";
import type { ApprovalDecision, ElicitationAction } from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

const APPROVAL_POST_RE = /^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/;
const ELICITATION_POST_RE = /^\/api\/runs\/([^/]+)\/elicitations\/([^/]+)$/;

function isValidElicitationValue(val: unknown): val is string | number | boolean | string[] {
  if (typeof val === "string" || typeof val === "boolean") return true;
  if (typeof val === "number") return Number.isFinite(val);
  if (Array.isArray(val)) return val.every((item) => typeof item === "string");
  return false;
}

export async function handleRunApprovalRoutes(
  req: Request,
  url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  if (method === "GET" && pathname === "/api/runs/approvals") {
    const runId = url.searchParams.get("runId")?.trim() || undefined;
    const approvals = ctx.deps.executor.listPendingApprovals({
      root: base,
      ...(runId ? { runId } : {}),
    });
    return jsonResponse({ approvals });
  }

  const resolveMatch = APPROVAL_POST_RE.exec(pathname);
  if (method === "POST" && resolveMatch) {
    const runId = decodeURIComponent(resolveMatch[1]!);
    const approvalId = decodeURIComponent(resolveMatch[2]!);
    const body = await readBody(req);
    const decision = body.decision;
    if (decision !== "allow_once" && decision !== "allow_for_run" && decision !== "allow_all_for_run" && decision !== "deny") {
      throw new WorkbenchError("invalid_input", "decision 必须是 allow_once、allow_for_run、allow_all_for_run 或 deny");
    }
    if (body.reason !== undefined && typeof body.reason !== "string") {
      throw new WorkbenchError("invalid_input", "reason 必须是字符串");
    }
    const resolved = ctx.deps.executor.resolveRunApproval({
      runId,
      approvalId,
      decision: decision as ApprovalDecision,
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      root: base,
    });
    return jsonResponse({ ok: true, ...resolved });
  }

  if (method === "GET" && pathname === "/api/runs/elicitations") {
    const runId = url.searchParams.get("runId")?.trim() || undefined;
    const elicitations = ctx.deps.executor.listPendingElicitations({
      root: base,
      ...(runId ? { runId } : {}),
    });
    return jsonResponse({ elicitations });
  }

  const elicitMatch = ELICITATION_POST_RE.exec(pathname);
  if (method === "POST" && elicitMatch) {
    const runId = decodeURIComponent(elicitMatch[1]!);
    const elicitationId = decodeURIComponent(elicitMatch[2]!);
    const body = await readBody(req);
    const action = body.action;
    if (action !== "accept" && action !== "decline" && action !== "cancel") {
      throw new WorkbenchError("invalid_input", "action 必须是 accept、decline 或 cancel");
    }
    let content: Record<string, string | number | boolean | string[]> | undefined;
    if (body.content !== undefined) {
      if (!body.content || typeof body.content !== "object" || Array.isArray(body.content)) {
        throw new WorkbenchError("invalid_input", "content 必须是键值对对象");
      }
      const nextContent: Record<string, string | number | boolean | string[]> = {};
      for (const [key, val] of Object.entries(body.content as Record<string, unknown>)) {
        if (val === undefined) continue;
        if (!isValidElicitationValue(val)) {
          throw new WorkbenchError("invalid_input", `字段 ${key} 的值类型不合法`);
        }
        nextContent[key] = val;
      }
      content = nextContent;
    }
    const resolved = ctx.deps.executor.resolveRunElicitation({
      runId,
      elicitationId,
      response: {
        action: action as ElicitationAction,
        ...(content ? { content } : {}),
      },
      root: base,
    });
    return jsonResponse({ ok: true, ...resolved });
  }

  return null;
}
