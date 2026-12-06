import { WorkbenchError } from "../../core/errors.ts";
import type { ApprovalDecision } from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

const APPROVAL_POST_RE = /^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/;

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

  return null;
}
