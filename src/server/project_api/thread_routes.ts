import { WorkbenchError } from "../../core/errors.ts";
import { isProjectInitialized } from "../../core/store.ts";
import {
  applyThreadAction,
  applyThreadActionsBatch,
  createProjectThread,
  deleteProjectThread,
  dismissThreadAction,
  getProjectThread,
  getThreadRunDetail,
  getThreadRunTrace,
  listProjectThreads,
  readThreadMessageAttachment,
  updateProjectThread,
  type BatchApplyThreadActionItem,
} from "../../core/threads.ts";
import { type AgentRunRecord } from "../../core/types.ts";
import { assertThreadId, isRecord } from "../../core/validate.ts";
import { enrichAgentRunRecord } from "../../hub/pricing.ts";
import { readHubConfig } from "../../hub/registry.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../hub/types.ts";
import * as path from "node:path";
import { resolveSafePath } from "../../core/fs.ts";
import { WORKBENCH_DIR } from "../../core/types.ts";
import { ProjectApiContext, enrichRunRecordCached, jsonResponse, readBody } from "./shared.ts";

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new WorkbenchError("invalid_input", "非法的 URL 编码参数");
  }
}

export async function handleThreadRoutes(req: Request, url: URL, method: string, pathname: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps } = ctx;
  if (method === "GET" && pathname === "/api/project/threads") {
    if (!isProjectInitialized(base)) {
      return jsonResponse({ threads: [] });
    }
    const includeArchived = url.searchParams.get("includeArchived") === "1";
    const scopeParam = url.searchParams.get("scope")?.trim();
    const reqParam = url.searchParams.get("requirementId")?.trim();
    const requirementIdFilter =
      reqParam ? reqParam : scopeParam === "project" ? null : undefined;
    return jsonResponse({
      threads: listProjectThreads(base, {
        includeArchived,
        ...(requirementIdFilter !== undefined ? { requirementId: requirementIdFilter } : {}),
      }),
    });
  }

  if (method === "POST" && pathname === "/api/project/threads") {
    const body = await readBody(req);
    const title = typeof body.title === "string" ? body.title : undefined;
    const requirementId =
      typeof body.requirementId === "string" && body.requirementId.trim()
        ? body.requirementId.trim()
        : undefined;
    const thread = await createProjectThread(base, { title, ...(requirementId ? { requirementId } : {}) });
    deps.broadcastUi({
      type: "workbench.updated",
      reason: "thread.created",
      root: base,
      threadId: thread.id,
      ...(thread.requirementId ? { requirementId: thread.requirementId } : {}),
      at: Date.now(),
    });
    return jsonResponse({ thread }, 201);
  }

  const threadMatch = /^\/api\/project\/threads\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1]!);
    const sub = threadMatch[2] ?? "";

    const resolveThreadDiskLogPath = (runId: string): string | null => {
      try {
        return resolveSafePath(base, `${WORKBENCH_DIR}/threads/${threadId}/runs/run-${path.basename(runId)}.log`);
      } catch {
        return null;
      }
    };

    if (method === "GET" && sub === "") {
      const thread = getProjectThread(base, threadId);
      const obs = readHubConfig().observability;
      const activeById = new Map(
        deps.executor
          .getActiveRuns(base)
          .filter((r) => r.threadId === threadId)
          .map((r) => [r.id, r]),
      );
      const mergedRuns = thread.agentRuns.map((r) => {
        const active = activeById.get(r.id);
        const candidate: AgentRunRecord = active ? { ...r, ...active } : r;
        return enrichRunRecordCached(candidate, {
          liveLog: deps.executor.getLiveLog(candidate.id),
          resolveDiskLogPath: () => resolveThreadDiskLogPath(candidate.id),
          observability: obs,
        });
      });
      for (const active of activeById.values()) {
        if (!mergedRuns.some((r) => r.id === active.id)) {
          mergedRuns.push(
            enrichRunRecordCached(active, {
              liveLog: deps.executor.getLiveLog(active.id),
              resolveDiskLogPath: () => resolveThreadDiskLogPath(active.id),
              observability: obs,
            }),
          );
        }
      }
      return jsonResponse({
        thread: {
          ...thread,
          agentRuns: mergedRuns,
        },
      });
    }

    const msgAttMatch = /^messages\/([^/]+)\/attachments\/([^/]+)$/.exec(sub);
    if (method === "GET" && msgAttMatch) {
      const messageId = safeDecodeURIComponent(msgAttMatch[1]!);
      const attId = safeDecodeURIComponent(msgAttMatch[2]!);
      const served = readThreadMessageAttachment(base, threadId, messageId, attId);
      return new Response(Uint8Array.from(served.bytes), { headers: served.headers });
    }

    if (method === "PATCH" && sub === "") {
      const body = await readBody(req);
      const updated = await updateProjectThread(base, threadId, {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
        ...(typeof body.expectedRevision === "number" ? { expectedRevision: body.expectedRevision } : {}),
      });
      deps.broadcastUi({ type: "workbench.updated", reason: "thread.updated", root: base, threadId, at: Date.now() });
      return jsonResponse({ thread: updated });
    }

    if (method === "DELETE" && sub === "") {
      if (deps.executor.getActiveRuns(base).some((r) => r.threadId === threadId)) {
        throw new WorkbenchError("revision_conflict", `话题 ${threadId} 当前正在生成回复，请先停止后再删除`);
      }
      await deleteProjectThread(base, threadId);
      deps.broadcastUi({ type: "workbench.updated", reason: "thread.deleted", root: base, threadId, at: Date.now() });
      return jsonResponse({ ok: true, threadId });
    }

    if (method === "POST" && sub === "messages") {
      const body = await readBody(req);
      const message = typeof body.message === "string" ? body.message : "";
      const focusedReqId = typeof body.focusedReqId === "string" && body.focusedReqId.trim() ? body.focusedReqId.trim() : undefined;
      const anchor = typeof body.anchor === "string" && body.anchor.trim() ? body.anchor.trim() : undefined;
      const harness = typeof body.harness === "string" && body.harness.trim() ? body.harness.trim() : undefined;
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
      const rawEffort = typeof body.reasoningEffort === "string" ? body.reasoningEffort.trim() : "";
      if (rawEffort && !(REASONING_EFFORTS as readonly string[]).includes(rawEffort)) {
        throw new WorkbenchError("invalid_input", `无效的推理深度: ${rawEffort}`);
      }
      let attachmentIds: string[] | undefined;
      if (body.attachmentIds !== undefined) {
        if (
          !Array.isArray(body.attachmentIds) ||
          body.attachmentIds.some((id) => typeof id !== "string" || !id.trim())
        ) {
          throw new WorkbenchError("invalid_input", "attachmentIds 必须是字符串数组");
        }
        attachmentIds = body.attachmentIds.map((id) => id.trim());
      }
      let referencedReqIds: string[] | undefined;
      if (body.referencedReqIds !== undefined) {
        if (
          !Array.isArray(body.referencedReqIds) ||
          body.referencedReqIds.some((id) => typeof id !== "string" || !id.trim())
        ) {
          throw new WorkbenchError("invalid_input", "referencedReqIds 必须是字符串数组");
        }
        referencedReqIds = body.referencedReqIds.map((id) => id.trim());
      }
      const result = await deps.executor.startThreadRun({
        root: base,
        threadId,
        message,
        focusedReqId,
        ...(referencedReqIds !== undefined ? { referencedReqIds } : {}),
        anchor,
        harness,
        model,
        ...(attachmentIds !== undefined ? { attachmentIds } : {}),
        ...(rawEffort ? { reasoningEffort: rawEffort as ReasoningEffort } : {}),
        forceFreshSession: body.forceFreshSession === true,
      });
      return jsonResponse(result, 201);
    }

    if (method === "POST" && sub === "actions/apply-batch") {
      const body = await readBody(req);
      const messageId = typeof body.messageId === "string" ? body.messageId : "";
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const validRawItems = rawItems.filter(
        (item): item is Record<string, unknown> => isRecord(item) && typeof item.actionId === "string",
      );
      const items: BatchApplyThreadActionItem[] = validRawItems.map((item) => ({
        actionId: String(item.actionId),
        ...(item.payload !== undefined ? { payload: item.payload } : {}),
        ...(item.confirmInvalidateApproval === true ? { confirmInvalidateApproval: true } : {}),
      }));
      const batchRes = await applyThreadActionsBatch(base, threadId, { messageId, items });

      const enrichedResults = await Promise.all(
        batchRes.results.map(async (resItem, idx) => {
          const reqDesign = validRawItems[idx]?.startDesign === true;
          const createdReqId =
            resItem.ok && resItem.action?.kind === "create_requirement" ? resItem.action.result?.requirementId : undefined;
          if (!reqDesign || !createdReqId) return resItem;
          try {
            const runOut = await deps.executor.startRun({
              root: base,
              requirementId: createdReqId,
              action: "design",
            });
            return { ...resItem, designRun: runOut.run };
          } catch (err) {
            return {
              ...resItem,
              designStartError: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      const anyMutated = batchRes.results.some((r) => r.ok);
      if (anyMutated) {
        deps.broadcastUi({
          type: "workbench.updated",
          reason: "thread.action_applied",
          root: base,
          threadId,
          at: Date.now(),
        });
        if (batchRes.results.some((r) => r.ok && r.action?.kind === "create_requirement")) {
          deps.broadcastUi({ type: "hub.updated", reason: "thread.action_applied", root: base, at: Date.now() });
        }
      }
      return jsonResponse({ thread: batchRes.thread, results: enrichedResults });
    }

    const actionOpMatch = /^actions\/([^/]+)\/(apply|dismiss)$/.exec(sub);
    if (method === "POST" && actionOpMatch) {
      const actionId = decodeURIComponent(actionOpMatch[1]!);
      const op = actionOpMatch[2]!;
      const body = await readBody(req);
      const messageId = typeof body.messageId === "string" ? body.messageId : "";

      if (op === "dismiss") {
        const thread = await dismissThreadAction(base, threadId, { messageId, actionId });
        deps.broadcastUi({ type: "workbench.updated", reason: "thread.updated", root: base, threadId, at: Date.now() });
        return jsonResponse({ thread });
      }

      const out = await applyThreadAction(base, threadId, {
        messageId,
        actionId,
        ...(body.payload !== undefined ? { payload: body.payload } : {}),
        confirmInvalidateApproval: body.confirmInvalidateApproval === true,
      });

      let designRun: AgentRunRecord | undefined;
      let designStartError: string | undefined;
      if (
        body.startDesign === true &&
        out.action.kind === "create_requirement" &&
        out.action.result?.requirementId
      ) {
        try {
          const runOut = await deps.executor.startRun({
            root: base,
            requirementId: out.action.result.requirementId,
            action: "design",
          });
          designRun = runOut.run;
        } catch (err) {
          designStartError = err instanceof Error ? err.message : String(err);
        }
      }

      deps.broadcastUi({
        type: "workbench.updated",
        reason: "thread.action_applied",
        root: base,
        threadId,
        ...(out.action.result?.requirementId ? { requirementId: out.action.result.requirementId } : {}),
        at: Date.now(),
      });
      if (out.action.kind === "create_requirement") {
        deps.broadcastUi({ type: "hub.updated", reason: "thread.action_applied", root: base, at: Date.now() });
      }

      return jsonResponse({
        ...out,
        ...(designRun ? { designRun } : {}),
        ...(designStartError ? { designStartError } : {}),
      });
    }

    const threadRunSteerMatch = /^runs\/([^/]+)\/steer$/.exec(sub);
    if (method === "POST" && threadRunSteerMatch) {
      assertThreadId(threadId);
      const runId = decodeURIComponent(threadRunSteerMatch[1]!);
      const body = await readBody(req);
      const text = typeof body.text === "string" ? body.text : "";
      const result = await deps.executor.steerRun({
        root: base,
        threadId,
        runId,
        text,
      });
      return jsonResponse(result);
    }

    const threadRunCancelMatch = /^runs\/([^/]+)\/cancel$/.exec(sub);
    if (method === "POST" && threadRunCancelMatch) {
      assertThreadId(threadId);
      const runId = decodeURIComponent(threadRunCancelMatch[1]!);
      const ownsRun = deps.executor.getActiveRuns(base).some((r) => r.id === runId && r.threadId === threadId);
      const cancelled = ownsRun ? deps.executor.cancelRun(runId) : false;
      return jsonResponse({ cancelled, runId });
    }

    const threadRunTraceMatch = /^runs\/([^/]+)\/trace$/.exec(sub);
    if (method === "GET" && threadRunTraceMatch) {
      const runId = decodeURIComponent(threadRunTraceMatch[1]!);
      const obs = readHubConfig().observability;
      const afterSeqRaw = Number(url.searchParams.get("afterSeq") ?? "0");
      const limitRaw = Number(url.searchParams.get("limit") ?? "2000");
      const afterSeq = Number.isFinite(afterSeqRaw) ? Math.max(0, Math.floor(afterSeqRaw)) : 0;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(5000, Math.floor(limitRaw)) : 2000;

      const liveTrace = deps.executor.getLiveTrace(runId, afterSeq, limit);
      if (liveTrace) {
        const active = deps.executor.getActiveRuns(base).find((r) => r.id === runId && r.threadId === threadId);
        if (active) {
          return jsonResponse({
            runId,
            live: true,
            hasTrace: true,
            record: enrichRunRecordCached(active, {
              liveLog: deps.executor.getLiveLog(runId),
              resolveDiskLogPath: () => resolveThreadDiskLogPath(runId),
              observability: obs,
            }),
            ...liveTrace,
          });
        }
      }
      const diskTrace = getThreadRunTrace(base, threadId, runId, { afterSeq, limit });
      return jsonResponse({
        runId,
        live: false,
        hasTrace: diskTrace.traceAvailable,
        record: diskTrace.record
          ? enrichRunRecordCached(diskTrace.record, {
              liveLog: deps.executor.getLiveLog(runId),
              resolveDiskLogPath: () => resolveThreadDiskLogPath(runId),
              observability: obs,
            })
          : null,
        events: diskTrace.events,
        nextSeq: diskTrace.nextSeq,
        totalEvents: diskTrace.totalEvents,
        hasMore: diskTrace.hasMore,
      });
    }

    return jsonResponse({ error: { code: "not_found", message: `未找到接口: ${pathname}` } }, 404);
  }

  return null;
}
