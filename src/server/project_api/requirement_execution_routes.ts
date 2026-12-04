import * as fs from "node:fs";
import * as path from "node:path";
import {
  approveDesign,
  getAgentRunContext,
  getAgentRunDetail,
  getAgentRunTrace,
  getProjectStatus,
  getRequirement,
  listRequirementAgentRuns,
} from "../../core/engine.ts";
import { resolveSafePath } from "../../core/fs.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { resolveCodeRoot } from "../../core/sandbox.ts";
import { AGENT_ACTIONS, WORKBENCH_DIR, type AgentAction } from "../../core/types.ts";
import {
  applySandboxToMain,
  createOrReuseWorktree,
  discardSandboxWorktree,
  inspectSandboxDrift,
  mergeSandboxToMain,
  prepareSandboxConflictResolution,
  retryOrIgnoreSandboxSetup,
  syncSandboxBase,
} from "../../core/worktree.ts";
import { enrichAgentRunRecord } from "../../hub/pricing.ts";
import { readHubConfig } from "../../hub/registry.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../hub/types.ts";
import { ProjectApiContext, type ProjectApiDeps, jsonResponse, readBody, rebuildWebBundleSilently } from "./shared.ts";

function isLocalPreviewClient(req: Request, deps: ProjectApiDeps): boolean {
  if (deps.isLocalClient) return deps.isLocalClient(req);
  const hostHeader = req.headers.get("host");
  if (!hostHeader) return true;
  try {
    const parsedHost = new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return parsedHost === "localhost" || parsedHost === "127.0.0.1" || parsedHost === "::1";
  } catch {
    return false;
  }
}

export async function handleRequirementExecutionRoutes(req: Request, url: URL, method: string, sub: string, id: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps } = ctx;
  if (method === "POST" && sub === "run") {
    const body = await readBody(req);
    const action = typeof body.action === "string" && (AGENT_ACTIONS as readonly string[]).includes(body.action)
      ? (body.action as AgentAction)
      : "design";
    const started = await deps.executor.startRun({
      root: base,
      requirementId: id,
      action,
      harness: typeof body.harness === "string" ? body.harness : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      reasoningEffort:
        typeof body.reasoningEffort === "string" && (REASONING_EFFORTS as readonly string[]).includes(body.reasoningEffort)
          ? (body.reasoningEffort as ReasoningEffort)
          : undefined,
      message: typeof body.message === "string" ? body.message : undefined,
      anchor: typeof body.anchor === "string" ? body.anchor : undefined,
      anchorIds: Array.isArray(body.anchorIds) ? body.anchorIds.filter((x): x is string => typeof x === "string") : undefined,
      adoptDiscussionId:
        typeof body.adoptDiscussionId === "string" && body.adoptDiscussionId.trim()
          ? body.adoptDiscussionId.trim()
          : undefined,
      mode: body.mode === "refine" ? "refine" : body.mode === "ask" ? "ask" : undefined,
      useFallback: body.useFallback === true,
      forceFreshSession: body.forceFreshSession === true,
      resolveConflict: body.resolveConflict === true,
      timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
      idleTimeoutMs: typeof body.idleTimeoutMs === "number" ? body.idleTimeoutMs : undefined,
    });
    return jsonResponse(started, 202);
  }

  if (method === "POST" && sub === "sandbox") {
    const body = await readBody(req);
    const sandbox = await createOrReuseWorktree(base, id, {
      branchPrefix: body.branchPrefix === "fix" ? "fix" : "feat",
      ...(typeof body.branchName === "string" && body.branchName.trim() ? { branchName: body.branchName.trim() } : {}),
      ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
        ? { stackedOnReqId: body.stackedOnReqId.trim() }
        : {}),
      ...(body.ignoreSetupFailure === true ? { ignoreSetupFailure: true } : {}),
    });
    const snapshot = await observeGitSnapshot(sandbox.worktreePath);
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    const sandboxDrift = await inspectSandboxDrift(base, id).catch(() => null);
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.created", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.created", root: base, id, at: Date.now() });
    return jsonResponse({ sandbox, detail, sandboxDrift }, 201);
  }

  if (method === "POST" && sub === "sandbox/setup") {
    const body = await readBody(req);
    const mode = body.action === "ignore" ? "ignore" : "retry";
    const sandbox = await retryOrIgnoreSandboxSetup(base, id, mode);
    const snapshot = await observeGitSnapshot(sandbox.worktreePath);
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.setup", root: base, id, at: Date.now() });
    return jsonResponse({ sandbox, detail });
  }

  if (method === "GET" && sub === "preview") {
    getRequirement(base, id);
    const localOnly = !isLocalPreviewClient(req, ctx.deps);
    const previewCommand = getProjectStatus(base).project?.worktree?.previewCommand?.trim() || null;
    const rawPreview = deps.previewManager
      ? deps.previewManager.getPreview(base, id, previewCommand ?? "")
      : {
          projectRoot: base,
          requirementId: id,
          codeRoot: "",
          command: previewCommand ?? "",
          state: "idle" as const,
          port: null,
          url: null,
          pid: null,
          startedAt: null,
          lastAccessAt: null,
          idleTimeoutMs: 15 * 60 * 1000,
        };
    const preview = localOnly ? { ...rawPreview, url: null } : rawPreview;
    return jsonResponse({ configured: Boolean(previewCommand), previewCommand, localOnly, preview });
  }

  if (method === "POST" && sub === "preview/start") {
    if (!deps.previewManager) {
      throw new WorkbenchError("capability_unsupported", "当前运行环境不支持沙箱预览管理");
    }
    if (!isLocalPreviewClient(req, ctx.deps)) {
      throw new WorkbenchError(
        "capability_unsupported",
        "一键沙箱预览仅支持本机浏览器访问（LAN 浏览器无法直连宿主机 127.0.0.1 端口）",
        { messageKey: "preview.errLocalOnly" },
      );
    }
    getRequirement(base, id);
    const previewCommand = getProjectStatus(base).project?.worktree?.previewCommand?.trim() || "";
    if (!previewCommand) {
      throw new WorkbenchError("invalid_input", "项目尚未配置沙箱预览命令（worktree.previewCommand）", {
        messageKey: "preview.errCommandNotConfigured",
      });
    }
    const codeRoot = resolveCodeRoot(base, id);
    const preview = await deps.previewManager.startPreview({
      projectRoot: base,
      requirementId: id,
      codeRoot,
      command: previewCommand,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "preview.updated", root: base, id, at: Date.now() });
    return jsonResponse({ configured: true, previewCommand, localOnly: false, preview });
  }

  if (method === "POST" && sub === "preview/touch") {
    getRequirement(base, id);
    const localOnly = !isLocalPreviewClient(req, ctx.deps);
    if (localOnly) {
      throw new WorkbenchError(
        "capability_unsupported",
        "一键沙箱预览仅支持本机浏览器访问（LAN 浏览器无法直连宿主机 127.0.0.1 端口）",
        { messageKey: "preview.errLocalOnly" },
      );
    }
    const previewCommand = getProjectStatus(base).project?.worktree?.previewCommand?.trim() || null;
    const touchedRes = deps.previewManager
      ? deps.previewManager.touchPreview(base, id)
      : {
          touched: false,
          preview: {
            projectRoot: base,
            requirementId: id,
            codeRoot: "",
            command: previewCommand ?? "",
            state: "idle" as const,
            port: null,
            url: null,
            pid: null,
            startedAt: null,
            lastAccessAt: null,
            idleTimeoutMs: 15 * 60 * 1000,
          },
        };
    deps.broadcastUi({ type: "workbench.updated", reason: "preview.updated", root: base, id, at: Date.now() });
    return jsonResponse({ configured: Boolean(previewCommand), previewCommand, localOnly: false, ...touchedRes });
  }

  if (method === "POST" && sub === "preview/stop") {
    getRequirement(base, id);
    const localOnly = !isLocalPreviewClient(req, ctx.deps);
    const previewCommand = getProjectStatus(base).project?.worktree?.previewCommand?.trim() || null;
    const stoppedRes = deps.previewManager
      ? deps.previewManager.stopPreview(base, id, "manual")
      : {
          stopped: false,
          preview: {
            projectRoot: base,
            requirementId: id,
            codeRoot: "",
            command: previewCommand ?? "",
            state: "idle" as const,
            port: null,
            url: null,
            pid: null,
            startedAt: null,
            lastAccessAt: null,
            idleTimeoutMs: 15 * 60 * 1000,
          },
        };
    const preview = localOnly ? { ...stoppedRes.preview, url: null } : stoppedRes.preview;
    deps.broadcastUi({ type: "workbench.updated", reason: "preview.updated", root: base, id, at: Date.now() });
    return jsonResponse({ configured: Boolean(previewCommand), previewCommand, localOnly, stopped: stoppedRes.stopped, preview });
  }

  if (method === "DELETE" && sub === "sandbox") {
    if (deps.executor.getActiveRuns(base).some((r) => r.requirementId === id)) {
      throw new WorkbenchError("revision_conflict", `需求 ${id} 当前有正在运行的 Agent 任务，禁止丢弃沙箱`);
    }
    const preDetail = getRequirement(base, id);
    if (preDetail.state.stage === "coding") {
      throw new WorkbenchError(
        "invalid_transition",
        `需求 ${id} 处于 coding 阶段，请先取消需求或退回方案后再丢弃沙箱`,
      );
    }
    deps.previewManager?.stopPreview(base, id, "cleanup");
    const discarded = discardSandboxWorktree(base, id);
    const snapshot = await observeGitSnapshot(base);
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.discarded", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.discarded", root: base, id, at: Date.now() });
    return jsonResponse({ ...discarded, detail });
  }

  if (method === "POST" && sub === "merge-local") {
    const body = await readBody(req);
    const merged = await mergeSandboxToMain(base, id, {
      commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      onBeforeCleanup: () => deps.previewManager?.stopPreview(base, id, "cleanup"),
    });
    const webState = await rebuildWebBundleSilently(deps, merged.touchesWeb);
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.merged_local", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "delivered", root: base, id, at: Date.now() });
    return jsonResponse({
      ...merged,
      ...webState,
      restartRecommended: merged.touchesBackend,
    });
  }

  if (method === "POST" && sub === "sync-base") {
    const body = await readBody(req);
    const res = await syncSandboxBase(base, id, {
      fetchRemote: body.fetchRemote !== false,
    });
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.base_synced", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.base_synced", root: base, id, at: Date.now() });
    return jsonResponse(res);
  }

  if (method === "POST" && sub === "apply-sandbox") {
    const applied = await applySandboxToMain(base, id);
    const webState = await rebuildWebBundleSilently(deps, applied.touchesWeb);
    deps.broadcastUi({ type: "hub.updated", reason: "sandbox.applied", root: base, id, at: Date.now() });
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.applied", root: base, id, at: Date.now() });
    return jsonResponse({
      ...applied,
      ...webState,
      restartRecommended: applied.touchesBackend,
    });
  }

  if (method === "POST" && sub === "sync-resolve") {
    const body = await readBody(req);
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    let detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    if (detail.state.stage === "planning" && body.approveFirst === true) {
      detail = await approveDesign(base, id, {
        expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : detail.state.revision,
        baseline: snapshot,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
    } else if (detail.state.stage === "done") {
      detail = await prepareSandboxConflictResolution(base, id);
    } else if (detail.state.stage !== "coding") {
      throw new WorkbenchError(
        "approval_required",
        `${id} 当前阶段（${detail.state.stage}）需要先批准方案后才能同步主干并解决冲突`,
      );
    }

    const started = await deps.executor.startRun({
      root: base,
      requirementId: id,
      action: "fix",
      resolveConflict: true,
      harness: typeof body.harness === "string" ? body.harness : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      reasoningEffort:
        typeof body.reasoningEffort === "string" &&
        (REASONING_EFFORTS as readonly string[]).includes(body.reasoningEffort)
          ? (body.reasoningEffort as ReasoningEffort)
          : undefined,
      message: typeof body.message === "string" ? body.message : undefined,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.sync_resolve", root: base, id, at: Date.now() });
    return jsonResponse({ detail: started.detail, run: started.run, target: started.target }, 202);
  }

  if (method === "GET" && sub === "runs") {
    const obs = readHubConfig().observability;
    const readLogSafe = (runId: string): string | undefined => {
      const live = deps.executor.getLiveLog(runId);
      if (live !== null) return live;
      try {
        const p = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs/run-${path.basename(runId)}.log`);
        if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
      } catch {
        // ignore missing or unsafe log path
      }
      return undefined;
    };
    const diskRuns = listRequirementAgentRuns(base, id);
    const activeMap = new Map(
      deps.executor
        .getActiveRuns(base)
        .filter((r) => r.requirementId === id)
        .map((r) => [r.id, r]),
    );
    const merged = diskRuns.map((r) => {
      const candidate = activeMap.get(r.id) ?? r;
      return enrichAgentRunRecord(candidate, candidate.usage ? undefined : readLogSafe(candidate.id), {
        observability: obs,
      });
    });
    for (const active of activeMap.values()) {
      if (!merged.some((r) => r.id === active.id)) {
        merged.push(
          enrichAgentRunRecord(active, active.usage ? undefined : readLogSafe(active.id), {
            observability: obs,
          }),
        );
      }
    }
    merged.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return jsonResponse({ runs: merged });
  }

  const runSteerMatch = /^runs\/([^/]+)\/steer$/.exec(sub);
  if (method === "POST" && runSteerMatch) {
    const runId = decodeURIComponent(runSteerMatch[1]!);
    const body = await readBody(req);
    const text = typeof body.text === "string" ? body.text : "";
    const result = await deps.executor.steerRun({
      root: base,
      requirementId: id,
      runId,
      text,
    });
    return jsonResponse(result);
  }

  const runCancelMatch = /^runs\/([^/]+)\/cancel$/.exec(sub);
  if (method === "POST" && runCancelMatch) {
    const runId = decodeURIComponent(runCancelMatch[1]!);
    const cancelled = deps.executor.cancelRun(runId);
    return jsonResponse({ cancelled, runId });
  }

  const runTraceMatch = /^runs\/([^/]+)\/trace$/.exec(sub);
  if (method === "GET" && runTraceMatch) {
    const runId = decodeURIComponent(runTraceMatch[1]!);
    const obs = readHubConfig().observability;
    const readLogSafe = (): string | undefined => {
      const live = deps.executor.getLiveLog(runId);
      if (live !== null) return live;
      try {
        const p = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs/run-${path.basename(runId)}.log`);
        if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
      } catch {
        // ignore missing or unsafe log path
      }
      return undefined;
    };
    const afterSeqRaw = Number(url.searchParams.get("afterSeq") ?? "0");
    const limitRaw = Number(url.searchParams.get("limit") ?? "2000");
    const afterSeq = Number.isFinite(afterSeqRaw) ? Math.max(0, Math.floor(afterSeqRaw)) : 0;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(5000, Math.floor(limitRaw)) : 2000;
    const liveTrace = deps.executor.getLiveTrace(runId, afterSeq, limit);
    if (liveTrace) {
      const active = deps.executor.getActiveRuns(base).find((r) => r.id === runId);
      if (active) {
        return jsonResponse({
          runId,
          live: true,
          hasTrace: true,
          record: enrichAgentRunRecord(active, active.usage ? undefined : readLogSafe(), { observability: obs }),
          ...liveTrace,
        });
      }
    }
    const diskTrace = getAgentRunTrace(base, id, runId, { afterSeq, limit });
    return jsonResponse({
      runId,
      live: false,
      hasTrace: diskTrace.traceAvailable,
      record: diskTrace.record
        ? enrichAgentRunRecord(diskTrace.record, diskTrace.record.usage ? undefined : readLogSafe(), {
            observability: obs,
          })
        : null,
      events: diskTrace.events,
      nextSeq: diskTrace.nextSeq,
      totalEvents: diskTrace.totalEvents,
      hasMore: diskTrace.hasMore,
    });
  }

  const runContextMatch = /^runs\/([^/]+)\/context$/.exec(sub);
  if (method === "GET" && runContextMatch) {
    const runId = decodeURIComponent(runContextMatch[1]!);
    const context = getAgentRunContext(base, id, runId);
    return jsonResponse({ runId, hasContext: Boolean(context), context });
  }

  const runDetailMatch = /^runs\/([^/]+)$/.exec(sub);
  if (method === "GET" && runDetailMatch) {
    const runId = decodeURIComponent(runDetailMatch[1]!);
    const obs = readHubConfig().observability;
    const liveLog = deps.executor.getLiveLog(runId);
    if (liveLog !== null) {
      const active = deps.executor.getActiveRuns(base).find((r) => r.id === runId);
      if (active) {
        return jsonResponse({
          record: enrichAgentRunRecord(active, active.usage ? undefined : liveLog, { observability: obs }),
          log: liveLog,
        });
      }
    }
    const detail = getAgentRunDetail(base, id, runId);
    return jsonResponse({
      record: enrichAgentRunRecord(detail.record, detail.record.usage ? undefined : detail.log, {
        observability: obs,
      }),
      log: detail.log,
    });
  }

  return null;
}
