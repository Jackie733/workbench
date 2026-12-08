import { WorkbenchError } from "../../core/errors.ts";
import type { ApprovalDecision, ElicitationResponsePayload } from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

const VALID_DECISIONS = new Set<ApprovalDecision>(["allow_once", "allow_for_run", "allow_all_for_run", "deny"]);

export async function handleRunApprovalRoutes(
  req: Request,
  _url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  const approvalMatch = /^\/api\/runs\/([A-Za-z0-9._-]+)\/approvals\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (method === "POST" && approvalMatch) {
    const runId = approvalMatch[1]!;
    const approvalId = approvalMatch[2]!;
    const body = await readBody<{ decision?: string; reason?: string }>(req);
    if (!body.decision || !VALID_DECISIONS.has(body.decision as ApprovalDecision)) {
      throw new WorkbenchError("invalid_input", `无效的审批决策: ${String(body.decision)}`);
    }
    const payload = ctx.executor.resolveApproval({
      runId,
      approvalId,
      decision: body.decision as ApprovalDecision,
      reason: body.reason,
      root: base,
    });
    return jsonResponse(payload);
  }

  const elicitMatch = /^\/api\/runs\/([A-Za-z0-9._-]+)\/elicitations\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (method === "POST" && elicitMatch) {
    const runId = elicitMatch[1]!;
    const elicitationId = elicitMatch[2]!;
    const body = await readBody<ElicitationResponsePayload>(req);
    if (body.action !== "accept" && body.action !== "decline" && body.action !== "cancel") {
      throw new WorkbenchError("invalid_input", `无效的提问响应动作: ${String(body.action)}`);
    }
    const payload = ctx.executor.resolveElicitation(runId, elicitationId, body);
    return jsonResponse(payload);
  }

  return null;
}
