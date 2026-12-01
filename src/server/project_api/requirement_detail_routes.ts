import * as fs from "node:fs";
import * as path from "node:path";
import {
  addDiscussion,
  addRequirementAttachments,
  deleteDiscussion,
  getDesignHistoryVersion,
  getRequirement,
  getRequirementDiff,
  getVerificationEvidence,
  removeRequirementAttachment,
  resolveDiscussions,
  setRequirementTier,
  spawnSubRequirements,
  updateDesign,
  updateSpec,
  type SpawnSubRequirementItem,
} from "../../core/engine.ts";
import { resolveSafePath } from "../../core/fs.ts";
import { normalizeAttachments, readAttachmentForServe, requirementAttachmentsDir } from "../../core/attachments.ts";
import { WorkbenchError } from "../../core/errors.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { getSandboxForRequirement, resolveCodeRoot } from "../../core/sandbox.ts";
import { attachRequirementScreenshots, captureRequirementScreenshots } from "../../core/screenshots.ts";
import { readRequirementScreenshot } from "../../core/store.ts";
import {
  REQUIREMENT_TIERS,
  WORKBENCH_DIR,
  type AgentRunRecord,
  type CriterionInput,
  type RequirementTier,
  type Track,
} from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import { inspectSandboxDrift, reconcileSandboxBaseline } from "../../core/worktree.ts";
import { synthesizeHandoffPacket } from "../../hub/handoff.ts";
import { enrichAgentRunRecord } from "../../hub/pricing.ts";
import { readHubConfig } from "../../hub/registry.ts";
import { ProjectApiContext, jsonResponse, readBody, readScenarioScreenshotShots, readStringArray } from "./shared.ts";

export async function handleRequirementDetailRoutes(req: Request, url: URL, method: string, sub: string, id: string, base: string, ctx: ProjectApiContext): Promise<Response | null> {
  const { deps } = ctx;
  if (method === "GET" && sub === "") {
    const codeRoot = resolveCodeRoot(base, id);
    const snapshot = await observeGitSnapshot(codeRoot);
    let detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    let sandbox = getSandboxForRequirement(base, id);
    if (sandbox && detail.state.stage !== "done" && detail.state.stage !== "cancelled") {
      const reconciled = await reconcileSandboxBaseline(base, id).catch(() => null);
      if (reconciled) {
        detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
        sandbox = getSandboxForRequirement(base, id);
      }
    }
    const sandboxDrift = sandbox ? await inspectSandboxDrift(base, id).catch(() => null) : null;
    const obs = readHubConfig().observability;
    const activeById = new Map(
      deps.executor
        .getActiveRuns(base)
        .filter((r) => r.requirementId === id)
        .map((r) => [r.id, r]),
    );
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
    const mergedRuns = (detail.state.agentRuns ?? []).map((r) => {
      const active = activeById.get(r.id);
      const candidate: AgentRunRecord = active ? { ...r, ...active } : r;
      return enrichAgentRunRecord(candidate, candidate.usage ? undefined : readLogSafe(candidate.id), {
        observability: obs,
      });
    });
    for (const active of activeById.values()) {
      if (!mergedRuns.some((r) => r.id === active.id)) {
        mergedRuns.push(
          enrichAgentRunRecord(active, active.usage ? undefined : readLogSafe(active.id), {
            observability: obs,
          }),
        );
      }
    }
    detail = {
      ...detail,
      state: {
        ...detail.state,
        agentRuns: mergedRuns,
      },
    };
    return jsonResponse({
      detail,
      codeSnapshotHash: snapshot?.fingerprint ?? null,
      sandbox,
      ...(sandboxDrift ? { sandboxDrift } : {}),
    });
  }

  if (method === "POST" && sub === "spawn") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const items: SpawnSubRequirementItem[] | undefined = Array.isArray(body.items)
      ? body.items
          .filter((x): x is Record<string, unknown> => isRecord(x) && typeof x.title === "string")
          .map((x) => ({
            title: String(x.title),
            ...(typeof x.goal === "string" ? { goal: x.goal } : {}),
            ...(x.track === "fast_track" || x.track === "plan_first" ? { track: x.track } : {}),
          }))
      : undefined;
    const track: Track | undefined =
      body.track === "fast_track" || body.track === "plan_first" ? body.track : undefined;
    const out = await spawnSubRequirements(base, id, {
      items,
      track,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "requirement.spawned", root: base, id, at: Date.now() });
    return jsonResponse(out, 201);
  }

  if (method === "GET" && sub === "diff") {
    const live = url.searchParams.get("live") === "1";
    const diffView = await getRequirementDiff(base, id, { live });
    return jsonResponse({ ...diffView, changes: diffView.observation });
  }

  const histMatch = /^history\/(\d+)$/.exec(sub);
  if (method === "GET" && histMatch) {
    const version = Number(histMatch[1]);
    const markdown = getDesignHistoryVersion(base, id, version);
    return jsonResponse({ version, markdown });
  }

  const attMatch = /^attachments\/([^/]+)$/.exec(sub);
  if (method === "GET" && attMatch) {
    const attId = decodeURIComponent(attMatch[1]!);
    const state = getRequirement(base, id).state;
    const metas = normalizeAttachments(state.attachments) ?? [];
    const served = readAttachmentForServe(requirementAttachmentsDir(base, id), attId, metas);
    return new Response(Uint8Array.from(served.bytes), { headers: served.headers });
  }

  if (method === "DELETE" && attMatch) {
    const attId = decodeURIComponent(attMatch[1]!);
    const detail = await removeRequirementAttachment(base, id, attId);
    deps.broadcastUi({ type: "workbench.updated", reason: "attachment.removed", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "attachments") {
    const body = await readBody(req);
    const attachmentIds = readStringArray(body.attachmentIds) ?? [];
    const detail = await addRequirementAttachments(base, id, attachmentIds, {
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "attachment.added", root: base, id, at: Date.now() });
    return jsonResponse({ detail }, 201);
  }

  const evMatch = /^evidence\/([^/]+)$/.exec(sub);
  if (method === "GET" && evMatch) {
    const evidence = getVerificationEvidence(base, id, decodeURIComponent(evMatch[1]!));
    return jsonResponse(evidence);
  }

  const shotMatch = /^screenshots\/([^/]+)$/.exec(sub);
  if (method === "GET" && shotMatch) {
    const screenshot = readRequirementScreenshot(base, id, decodeURIComponent(shotMatch[1]!));
    return new Response(new Uint8Array(screenshot.bytes), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(screenshot.bytes.length),
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  }

  if (method === "POST" && sub === "screenshots/attach") {
    const shots = await readScenarioScreenshotShots(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const capture = await attachRequirementScreenshots(base, id, {
      shots,
      trigger: "agent_attach",
      actor: "human",
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    deps.broadcastUi({ type: "workbench.updated", reason: "screenshots.attached", root: base, id, at: Date.now() });
    return jsonResponse({ detail, screenshotCapture: capture }, 201);
  }

  if (method === "POST" && sub === "screenshots/capture") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const capture = await captureRequirementScreenshots(base, id, {
      trigger: "manual",
      actor: "human",
      ...(typeof body.label === "string" && body.label.trim() ? { label: body.label.trim() } : {}),
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    deps.broadcastUi({ type: "workbench.updated", reason: "screenshots.captured", root: base, id, at: Date.now() });
    return jsonResponse({ detail, screenshotCapture: capture });
  }

  if (method === "PATCH" && sub === "spec") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await updateSpec(base, id, {
      title: typeof body.title === "string" ? body.title : undefined,
      specMarkdown: typeof body.specMarkdown === "string" ? body.specMarkdown : undefined,
      criteria: Array.isArray(body.criteria) ? (body.criteria as CriterionInput[]) : undefined,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "spec.updated", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "PATCH" && sub === "design") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await updateDesign(base, id, {
      designMarkdown: typeof body.designMarkdown === "string" ? body.designMarkdown : "",
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      actor: "human",
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "design.updated", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "PATCH" && sub === "tier") {
    const body = await readBody(req);
    const tier = typeof body.tier === "string" && (REQUIREMENT_TIERS as readonly string[]).includes(body.tier)
      ? (body.tier as RequirementTier)
      : null;
    if (!tier) {
      throw new WorkbenchError("invalid_input", `无效的执行档位: ${String(body.tier)}（可选 standard | sota）`);
    }
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await setRequirementTier(base, id, tier, {
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "tier.updated", root: base, id, at: Date.now() });
    if (body.dispatchFix === true && tier === "sota" && detail.state.stage === "coding") {
      const started = await deps.executor.startRun({
        root: base,
        requirementId: id,
        action: "fix",
        dispatchReasonOverride: "sota_escalate",
        message: typeof body.message === "string" ? body.message : undefined,
      });
      return jsonResponse({ detail: started.detail, run: started.run, target: started.target }, 202);
    }
    return jsonResponse({ detail });
  }

  if (method === "GET" && sub === "handoff") {
    const synthesized = await synthesizeHandoffPacket(base, id, {
      action: "implement",
      hubOutputLanguage: deps.getHubOutputLanguage(),
    });
    return jsonResponse({ markdown: synthesized.markdown, detail: synthesized.detail });
  }

  if (method === "POST" && sub === "discussions") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const kind =
      body.kind === "annotation" || body.kind === "chat" || body.kind === "refine_summary"
        ? body.kind
        : body.mode === "refine"
          ? "annotation"
          : "chat";
    const res = await addDiscussion(base, id, {
      actor: "human",
      mode: body.mode === "refine" ? "refine" : "ask",
      kind,
      anchor: typeof body.anchor === "string" ? body.anchor : undefined,
      message: typeof body.message === "string" ? body.message : "",
      resolved: typeof body.resolved === "boolean" ? body.resolved : undefined,
      expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "discussion.added", root: base, id, at: Date.now() });
    return jsonResponse(res, 201);
  }

  if (method === "POST" && sub === "discussions/resolve") {
    const body = await readBody(req);
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await resolveDiscussions(base, id, {
      ids: Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : undefined,
      ...(typeof body.resolved === "boolean" ? { resolved: body.resolved } : {}),
      ...(typeof body.adopted === "boolean" ? { adopted: body.adopted } : {}),
      currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
    });
    deps.broadcastUi({ type: "workbench.updated", reason: "discussion.resolved", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  if (method === "DELETE" && sub.startsWith("discussions/")) {
    let discId = "";
    try {
      discId = decodeURIComponent(sub.slice("discussions/".length));
    } catch {
      throw new WorkbenchError("invalid_input", "批注或讨论 ID 编码无效");
    }
    const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
    const detail = await deleteDiscussion(base, id, discId, snapshot?.fingerprint ?? null);
    deps.broadcastUi({ type: "workbench.updated", reason: "discussion.deleted", root: base, id, at: Date.now() });
    return jsonResponse({ detail });
  }

  return null;
}
