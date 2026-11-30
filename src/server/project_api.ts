import * as fs from "node:fs";
import * as path from "node:path";
import {
  acceptRequirement,
  addDiscussion,
  addRequirementAttachments,
  appendBugRegressionCriteria,
  appendProjectPlaybookLesson,
  applyDecisionSelectionsToItems,
  approveDesign,
  authorizeFastTrack,
  cancelRequirement,
  createRequirement,
  deleteDiscussion,
  deliverRequirement,
  getAgentRunContext,
  getAgentRunDetail,
  getAgentRunTrace,
  getDesignHistoryVersion,
  getProjectStatus,
  getRequirement,
  getRequirementDeliveryPreview,
  getRequirementDiff,
  getVerificationEvidence,
  initProject,
  linkRequirementGitHubIssue,
  listRequirementAgentRuns,
  listRequirements,
  pruneProjectTraces,
  readProjectPlaybook,
  reconcileRequirementDelivery,
  recordRequirementGitHubSync,
  removeRequirementAttachment,
  reopenRequirement,
  requestChanges,
  resolveDiscussions,
  revisePlan,
  saveDecisionSelections,
  setManualCriterionCheck,
  setRequirementNeedsHuman,
  setRequirementTier,
  spawnSubRequirements,
  submitDecisionsAndRevise,
  updateDesign,
  updateProjectConfig,
  updateSpec,
  type CorruptRequirementEntry,
  type DecisionSelectionInput,
  type PlaybookLessonSource,
  type SpawnSubRequirementItem,
} from "../core/engine.ts";
import { discoverProjectContext } from "../core/context.ts";
import { resolveSafePath } from "../core/fs.ts";
import {
  normalizeAttachments,
  readAttachmentForServe,
  requirementAttachmentsDir,
} from "../core/attachments.ts";
import { extractMessageRef, WorkbenchError, type StructuredMessageRef, type WorkbenchErrorCode } from "../core/errors.ts";
import { canDirectApproveWithDecisions } from "../core/validity.ts";
import { getGitRemoteUrl, observeGitSnapshot, resolveProjectRequirementSnapshots } from "../core/git.ts";
import {
  detectGitRemoteProvider,
  extractGiteeOwner,
  inspectGiteeEnvironment,
  listGiteeMyIssues,
  parseGiteeRepoFromRemoteUrl,
  viewGiteeIssue,
  type GiteeApiDeps,
  type GiteeIssueFilter,
  type GiteeIssueItem,
} from "../core/gitee.ts";
import {
  buildGitHubReasonMessageDetails,
  buildRequirementIssueBody,
  commentOnGitHubIssue,
  createGitHubIssue,
  inspectGitHubEnvironment,
  parseGitHubRepoFromRemoteUrl,
  setGitHubIssueState,
  viewGitHubIssue,
  type GitHubCommandDeps,
} from "../core/github.ts";
import { normalizeOutputLanguage, resolveEffectiveOutputLanguage } from "../core/language.ts";
import { runAllVerifications, runVerification } from "../core/runner.ts";
import { getSandboxForRequirement, listProjectSandboxes, resolveCodeRoot } from "../core/sandbox.ts";
import { attachRequirementScreenshots, captureRequirementScreenshots, type ScreenshotAttachShotInput } from "../core/screenshots.ts";
import { isProjectInitialized, readRequirementScreenshot } from "../core/store.ts";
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
  updateProjectThread,
  type BatchApplyThreadActionItem,
} from "../core/threads.ts";
import {
  AGENT_ACTIONS,
  REQUIREMENT_TIERS,
  WORKBENCH_DIR,
  type AgentAction,
  type AgentRunRecord,
  type CriterionInput,
  type OutputLanguage,
  type ProjectGiteeConfig,
  type ProjectGitHubConfig,
  type ProjectVerificationConfig,
  type ProjectWorktreeConfig,
  type RequirementDetail,
  type RequirementKind,
  type RequirementTier,
  type Stage,
  type Track,
} from "../core/types.ts";
import { assertThreadId, isRecord, sanitizeOutput, validateGiteeIssueIdent } from "../core/validate.ts";
import {
  applySandboxToMain,
  cleanupSandboxOnCancel,
  createOrReuseWorktree,
  discardSandboxWorktree,
  inspectSandboxDrift,
  mergeSandboxToMain,
  prepareSandboxConflictResolution,
  recommendSandboxMergeOrder,
  reconcileSandboxBaseline,
  resetSandboxToBaseHead,
  retryOrIgnoreSandboxSetup,
  syncRequirementMirrorToSandbox,
  syncSandboxBase,
  syncSandboxPrAndCleanup,
} from "../core/worktree.ts";
import type { HubExecutor } from "../hub/executor.ts";
import { synthesizeHandoffPacket } from "../hub/handoff.ts";
import { enrichAgentRunRecord } from "../hub/pricing.ts";
import { readHubConfig } from "../hub/registry.ts";
import { buildInitialProjectRouting, normalizeRoutingConfig } from "../hub/routing.ts";
import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type RoutingConfig,
} from "../hub/types.ts";

export interface LocalProjectSnapshot {
  initialized: boolean;
  isGitRepo: boolean;
  activeCount: number;
  decisionCount: number;
  runningCount: number;
  routing?: RoutingConfig;
}

export function httpStatusForError(code: WorkbenchErrorCode): number {
  switch (code) {
    case "not_initialized":
    case "invalid_input":
    case "invalid_path":
    case "symlink_not_allowed":
      return 400;
    case "payload_too_large":
      return 413;
    case "not_found":
      return 404;
    case "already_initialized":
    case "revision_conflict":
    case "invalid_transition":
    case "approval_required":
    case "acceptance_gate_failed":
    case "lock_timeout":
      return 409;
    case "corrupt_record":
    case "unsupported_schema":
    case "execution_failed":
      return 500;
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function readStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === "string");
}

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  let text = "";
  try {
    text = await req.text();
  } catch {
    throw new WorkbenchError("invalid_input", "无法读取请求体");
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorkbenchError("invalid_input", "请求体必须是合法 JSON");
  }
  if (!isRecord(parsed)) {
    throw new WorkbenchError("invalid_input", "请求体必须是 JSON 对象");
  }
  return parsed;
}

function normalizeShotRecords(raw: unknown, label: string): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new WorkbenchError("invalid_input", `${label} 必须是非空截图数组`);
  }
  return raw.map((item, index) => {
    if (!isRecord(item)) {
      throw new WorkbenchError("invalid_input", `${label}[${index}] 必须是对象`);
    }
    return item;
  });
}

/**
 * Accepts scenario screenshots as JSON base64 or multipart/form-data. Multipart `shots` metadata
 * aligns with `files` entries by index; without metadata each file becomes one labelled shot.
 */
async function readScenarioScreenshotShots(req: Request): Promise<ScreenshotAttachShotInput[]> {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new WorkbenchError("invalid_input", "无法解析截图上传内容");
    }
    const rawMeta = form.get("shots") ?? form.get("manifest");
    const files = form.getAll("files").filter((value): value is File => typeof value !== "string");
    const metadata =
      typeof rawMeta === "string" && rawMeta.trim()
        ? (() => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawMeta);
            } catch {
              throw new WorkbenchError("invalid_input", "shots 元数据必须是合法 JSON");
            }
            const list = Array.isArray(parsed)
              ? parsed
              : isRecord(parsed) && Array.isArray(parsed.shots)
                ? parsed.shots
                : null;
            return normalizeShotRecords(list, "shots");
          })()
        : [];
    if (metadata.length === 0 && files.length === 0) {
      throw new WorkbenchError("invalid_input", "请选择至少一张 PNG 场景截图");
    }
    if (metadata.length > 0) {
      if (files.length > 0 && files.length < metadata.length) {
        throw new WorkbenchError("invalid_input", "截图文件数量少于元数据条目");
      }
      return await Promise.all(
        metadata.map(async (item, index) => {
          const file = files[index];
          const bytes = file ? Buffer.from(await file.arrayBuffer()) : undefined;
          const payload = { ...item };
          delete payload.file;
          return {
            ...payload,
            ...(bytes ? { bytes } : {}),
            label:
              typeof item.label === "string" && item.label.trim()
                ? item.label
                : file?.name?.replace(/\.png$/i, "") ?? `screenshot-${index + 1}`,
          } as ScreenshotAttachShotInput;
        }),
      );
    }
    return await Promise.all(
      files.map(async (file) => ({
        label: file.name.replace(/\.png$/i, "") || "screenshot",
        bytes: Buffer.from(await file.arrayBuffer()),
      })),
    );
  }

  const body = await readBody(req);
  return normalizeShotRecords(body.shots, "shots").map((item, index) => {
    const encoded =
      typeof item.dataBase64 === "string"
        ? item.dataBase64
        : typeof item.base64 === "string"
          ? item.base64
          : null;
    if (!encoded) {
      throw new WorkbenchError(
        "invalid_input",
        `shots[${index}] 通过 HTTP 提交时必须提供 dataBase64（或 base64）；文件路径仅适用于 CLI/MCP`,
      );
    }
    const payload: Record<string, unknown> = { ...item, dataBase64: encoded };
    delete payload.file;
    return payload as unknown as ScreenshotAttachShotInput;
  });
}

/** Collects active/decision/running counts for a single local project root. */
export async function buildLocalProjectSnapshot(
  projectRoot: string,
  executor: HubExecutor,
): Promise<LocalProjectSnapshot> {
  const status = getProjectStatus(projectRoot);
  const isGitRepo = fs.existsSync(path.join(projectRoot, ".git"));
  const activeRuns = executor.getActiveRuns(projectRoot);
  let activeCount = 0;
  let decisionCount = 0;
  if (status.initialized) {
    try {
      const { baseSnapshot: snap, byReqId } = await resolveProjectRequirementSnapshots(projectRoot);
      const items = listRequirements(projectRoot, {
        scope: "active",
        currentCodeSnapshotHash: snap?.fingerprint ?? null,
        codeSnapshotsById: byReqId,
        onCorrupt: (corrupt) => {
          console.warn(`[workbench] 跳过损坏需求 ${projectRoot}/${corrupt.id}: ${corrupt.message}`);
        },
      });
      activeCount = items.length;
      const processingIds = new Set(
        activeRuns
          .filter((run) => run.status === "running" && run.action !== "ask")
          .map((run) => run.requirementId),
      );
      decisionCount = items.filter((i) => i.needsDecision && !processingIds.has(i.id)).length;
    } catch (error) {
      console.warn(
        `[workbench] 读取项目快照失败 ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const runningCount = activeRuns.length;
  const routing = status.initialized && status.project?.routing ? normalizeRoutingConfig(status.project.routing) : undefined;
  return {
    initialized: status.initialized,
    isGitRepo,
    activeCount,
    decisionCount,
    runningCount,
    ...(routing ? { routing } : {}),
  };
}

export interface ProjectApiDeps {
  executor: HubExecutor;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  reloadWebBundle: (opts?: { manual?: boolean }) => Promise<{ reloaded: boolean }>;
  getHubOutputLanguage: () => OutputLanguage | undefined;
  getGiteeAccessToken?: () => string | null;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
}

/**
 * Creates a reusable handler for all project-scoped Workbench API routes.
 * Shared identically by the Hub server (local projects) and `wb node` (remote projects).
 */
export function createProjectApiHandler(deps: ProjectApiDeps) {

  const tryCreateAndLinkIssue = async (
    projectRoot: string,
    detail: RequirementDetail,
    snapHash: string | null,
    labels?: string[],
  ): Promise<{ detail: RequirementDetail; warning?: string; warningRef?: StructuredMessageRef }> => {
    try {
      const projectMeta = getProjectStatus(projectRoot).project;
      const ghEnv = await inspectGitHubEnvironment(projectRoot, projectMeta?.github, deps.githubDeps);
      if (!ghEnv.ready || !ghEnv.repo) {
        const msgDetails = buildGitHubReasonMessageDetails(ghEnv);
        return {
          detail,
          warning: ghEnv.reason ?? "GitHub 环境未就绪，已跳过同步创建 Issue",
          warningRef: { key: msgDetails.messageKey },
        };
      }
      const issue = await createGitHubIssue(
        {
          root: projectRoot,
          repo: ghEnv.repo,
          title: `[${detail.state.id}] ${detail.state.title}`,
          body: buildRequirementIssueBody(detail),
          labels,
        },
        deps.githubDeps,
      );
      const updated = await linkRequirementGitHubIssue(projectRoot, detail.state.id, {
        repo: ghEnv.repo,
        issue,
        currentCodeSnapshotHash: snapHash,
      });
      return { detail: updated };
    } catch (err) {
      const warningRef = extractMessageRef(err) ?? undefined;
      return {
        detail,
        warning: err instanceof Error ? err.message : String(err),
        ...(warningRef ? { warningRef } : {}),
      };
    }
  };

  const resolveGiteeToken = (): string | null => {
    const raw = deps.getGiteeAccessToken?.() ?? deps.giteeDeps?.token ?? process.env.GITEE_ACCESS_TOKEN ?? "";
    const trimmed = raw.trim();
    return trimmed || null;
  };

  const resolveRemoteUrl = async (projectRoot: string): Promise<string | null> => {
    if (deps.giteeDeps?.getRemoteUrl) return deps.giteeDeps.getRemoteUrl(projectRoot);
    if (deps.githubDeps?.getRemoteUrl) return deps.githubDeps.getRemoteUrl(projectRoot);
    return getGitRemoteUrl(projectRoot);
  };

  const trySyncIssueMilestone = async (
    projectRoot: string,
    detail: RequirementDetail,
    comment: string,
    opts?: { state?: "open" | "closed"; snapHash?: string | null },
  ): Promise<{ detail: RequirementDetail; warning?: string; warningRef?: StructuredMessageRef }> => {
    if (detail.state.github?.provider === "gitee") return { detail };
    const linked = detail.state.github?.issue;
    const repo = detail.state.github?.repo;
    if (!linked || !repo || typeof linked.number !== "number") return { detail };
    try {
      if (opts?.state && opts.state !== linked.state) {
        await setGitHubIssueState(
          { root: projectRoot, repo, issueNumber: linked.number, state: opts.state, comment },
          deps.githubDeps,
        );
      } else {
        await commentOnGitHubIssue(
          { root: projectRoot, repo, issueNumber: linked.number, body: comment },
          deps.githubDeps,
        );
      }
      const updated = await recordRequirementGitHubSync(projectRoot, detail.state.id, {
        issuePatch: {
          ...(opts?.state ? { state: opts.state } : {}),
          lastSyncedStage: detail.state.stage,
        },
        eventKind: "github_issue_synced",
        summary: `已同步阶段 [${detail.state.stage}] 至 GitHub Issue #${linked.number}`,
        currentCodeSnapshotHash: opts?.snapHash ?? null,
      });
      return { detail: updated };
    } catch (err) {
      const warningRef = extractMessageRef(err) ?? undefined;
      return {
        detail,
        warning: err instanceof Error ? err.message : String(err),
        ...(warningRef ? { warningRef } : {}),
      };
    }
  };

  const resolveProjectRouting = (projectRoot: string): RoutingConfig | null => {
    const status = getProjectStatus(projectRoot);
    if (status.initialized && status.project?.routing) {
      return normalizeRoutingConfig(status.project.routing);
    }
    return null;
  };

  return async function handleProjectApi(req: Request, url: URL, base: string): Promise<Response | null> {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/project") {
      const status = getProjectStatus(base);
      const git = await observeGitSnapshot(base);
      const remoteUrl = git ? await resolveRemoteUrl(base) : null;
      const remoteProvider =
        status.project?.gitee?.repo || status.project?.gitee?.enterprise
          ? "gitee"
          : status.project?.github?.repo
            ? "github"
            : detectGitRemoteProvider(remoteUrl) ?? (status.project?.gitee ? "gitee" : null);
      const remoteRepo =
        remoteProvider === "gitee"
          ? (status.project?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl))
          : remoteProvider === "github"
            ? (status.project?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl))
            : null;
      const effectiveOutputLanguage = resolveEffectiveOutputLanguage({
        projectLanguage: status.project?.outputLanguage,
        hubLanguage: deps.getHubOutputLanguage(),
      });
      const projectRouting = resolveProjectRouting(base);
      return jsonResponse({
        ...status,
        project: status.project,
        routing: projectRouting,
        root: base,
        effectiveOutputLanguage,
        remoteProvider,
        remoteRepo,
        context: discoverProjectContext(base, status.project),
        git: git ? { isGitRepo: true, head: git.head, dirty: git.dirty, fingerprint: git.fingerprint } : { isGitRepo: false },
      });
    }

    if (method === "GET" && pathname === "/api/project/routing") {
      return jsonResponse({ routing: resolveProjectRouting(base) });
    }

    if (method === "PUT" && pathname === "/api/project/routing") {
      if (!isProjectInitialized(base)) {
        throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，无法保存项目路由");
      }
      const body = await readBody(req);
      const routing = normalizeRoutingConfig(body);
      await updateProjectConfig(base, { routing });
      deps.broadcastUi({ type: "workbench.updated", reason: "project.routing", root: base, at: Date.now() });
      return jsonResponse({ routing });
    }

    if (method === "PATCH" && pathname === "/api/project/settings") {
      const body = await readBody(req);
      let outputLanguagePatch: OutputLanguage | null | undefined = undefined;
      if (body.outputLanguage === null || body.outputLanguage === "inherit") {
        outputLanguagePatch = null;
      } else if (body.outputLanguage !== undefined) {
        const valid = normalizeOutputLanguage(body.outputLanguage);
        if (!valid) {
          throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
        }
        outputLanguagePatch = valid;
      }
      let routingPatch: RoutingConfig | null | undefined = undefined;
      if (body.routing === null) {
        routingPatch = null;
      } else if (isRecord(body.routing)) {
        routingPatch = normalizeRoutingConfig(body.routing);
      }
      let githubPatch: ProjectGitHubConfig | null | undefined = undefined;
      if (body.github === null) {
        githubPatch = null;
      } else if (isRecord(body.github)) {
        githubPatch = {
          ...(typeof body.github.repo === "string" ? { repo: body.github.repo } : {}),
          ...(typeof body.github.defaultBaseBranch === "string"
            ? { defaultBaseBranch: body.github.defaultBaseBranch }
            : {}),
          ...(typeof body.github.autoCreateIssue === "boolean"
            ? { autoCreateIssue: body.github.autoCreateIssue }
            : {}),
          ...(typeof body.github.autoSyncIssue === "boolean"
            ? { autoSyncIssue: body.github.autoSyncIssue }
            : {}),
        };
      }
      let giteePatch: ProjectGiteeConfig | null | undefined = undefined;
      if (body.gitee === null) {
        giteePatch = null;
      } else if (isRecord(body.gitee)) {
        giteePatch = {
          ...(typeof body.gitee.repo === "string" ? { repo: body.gitee.repo } : {}),
          ...(typeof body.gitee.enterprise === "string" ? { enterprise: body.gitee.enterprise } : {}),
          ...(typeof body.gitee.defaultBaseBranch === "string"
            ? { defaultBaseBranch: body.gitee.defaultBaseBranch }
            : {}),
        };
      }
      let verificationPatch: ProjectVerificationConfig | null | undefined = undefined;
      if (body.verification === null) {
        verificationPatch = null;
      } else if (isRecord(body.verification)) {
        verificationPatch = {
          ...(typeof body.verification.fastCommand === "string" ? { fastCommand: body.verification.fastCommand } : {}),
          ...(typeof body.verification.fullCommand === "string" ? { fullCommand: body.verification.fullCommand } : {}),
          ...(typeof body.verification.autoScreenshots === "boolean"
            ? { autoScreenshots: body.verification.autoScreenshots }
            : {}),
        };
      }
      let worktreePatch: ProjectWorktreeConfig | null | undefined = undefined;
      if (body.worktree === null) {
        worktreePatch = null;
      } else if (isRecord(body.worktree)) {
        worktreePatch = {
          ...(typeof body.worktree.enabled === "boolean" ? { enabled: body.worktree.enabled } : {}),
          ...(Array.isArray(body.worktree.copyFiles)
            ? { copyFiles: body.worktree.copyFiles.filter((f): f is string => typeof f === "string") }
            : {}),
          ...(typeof body.worktree.setupScript === "string" ? { setupScript: body.worktree.setupScript } : {}),
        };
      }
      const project = await updateProjectConfig(base, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(outputLanguagePatch !== undefined ? { outputLanguage: outputLanguagePatch } : {}),
        ...(routingPatch !== undefined ? { routing: routingPatch } : {}),
        ...(githubPatch !== undefined ? { github: githubPatch } : {}),
        ...(giteePatch !== undefined ? { gitee: giteePatch } : {}),
        ...(verificationPatch !== undefined ? { verification: verificationPatch } : {}),
        ...(worktreePatch !== undefined ? { worktree: worktreePatch } : {}),
      });
      deps.broadcastUi({ type: "workbench.updated", reason: "project.settings", root: base, at: Date.now() });
      return jsonResponse({ project });
    }

    if (method === "GET" && pathname === "/api/project/playbook") {
      if (!isProjectInitialized(base)) {
        return jsonResponse({ markdown: "", lessons: [], path: `${WORKBENCH_DIR}/playbook.md` });
      }
      return jsonResponse(readProjectPlaybook(base));
    }

    if (method === "POST" && pathname === "/api/project/playbook/lessons") {
      const body = await readBody(req);
      const lesson = typeof body.lesson === "string" ? body.lesson : "";
      const source =
        body.source === "reject" || body.source === "accept" || body.source === "review_block" || body.source === "manual"
          ? (body.source as PlaybookLessonSource)
          : "manual";
      const requirementId = typeof body.requirementId === "string" ? body.requirementId.trim() : undefined;
      const result = await appendProjectPlaybookLesson(base, {
        lesson,
        source,
        ...(requirementId ? { requirementId } : {}),
      });
      deps.broadcastUi({ type: "workbench.updated", reason: "playbook.updated", root: base, at: Date.now() });
      return jsonResponse(result, result.added ? 201 : 200);
    }

    if (method === "GET" && pathname === "/api/project/sandboxes") {
      if (!isProjectInitialized(base)) {
        return jsonResponse({ sandboxes: [], mergeOrder: null });
      }
      const fetchRemote = url.searchParams.get("fetch") === "1";
      const mergeOrder = await recommendSandboxMergeOrder(base, { fetchRemote }).catch(() => null);
      const sandboxes = await Promise.all(
        listProjectSandboxes(base, { includeMissing: true }).map(async (sb) => {
          const drift = await inspectSandboxDrift(base, sb.requirementId, {
            includeSiblings: true,
            fetchRemote: false,
          }).catch(() => null);
          let detail: RequirementDetail | null = null;
          try {
            detail = getRequirement(base, sb.requirementId);
          } catch {
            detail = null;
          }
          return {
            ...sb,
            stage: detail?.state.stage ?? null,
            title: detail?.state.title ?? sb.requirementId,
            canApply: Boolean(detail && detail.state.stage === "done" && detail.state.acceptance !== null &&
              getSandboxForRequirement(base, sb.requirementId)),
            github: detail?.state.github ?? null,
            ...(drift ? { drift } : {}),
          };
        }),
      );
      return jsonResponse({ sandboxes, mergeOrder });
    }

    if (method === "POST" && pathname === "/api/project/runs/prune") {
      if (!isProjectInitialized(base)) {
        return jsonResponse({ result: { deletedFiles: 0, freedBytes: 0, scannedRuns: 0 } });
      }
      const body = await readBody(req);
      const retentionDays =
        typeof body.retentionDays === "number" && Number.isFinite(body.retentionDays)
          ? Math.max(0, Math.floor(body.retentionDays))
          : 30;
      const activeRunIds = new Set(deps.executor.getActiveRuns(base).map((r) => r.id));
      const result = pruneProjectTraces(base, retentionDays, activeRunIds);
      deps.broadcastUi({ type: "workbench.updated", reason: "runs.pruned", root: base, at: Date.now() });
      return jsonResponse({ result });
    }

    if (method === "GET" && pathname === "/api/project/threads") {
      if (!isProjectInitialized(base)) {
        return jsonResponse({ threads: [] });
      }
      const includeArchived = url.searchParams.get("includeArchived") === "1";
      return jsonResponse({ threads: listProjectThreads(base, { includeArchived }) });
    }

    if (method === "POST" && pathname === "/api/project/threads") {
      const body = await readBody(req);
      const title = typeof body.title === "string" ? body.title : undefined;
      const thread = await createProjectThread(base, { title });
      deps.broadcastUi({ type: "workbench.updated", reason: "thread.created", root: base, threadId: thread.id, at: Date.now() });
      return jsonResponse({ thread }, 201);
    }

    const threadMatch = /^\/api\/project\/threads\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1]!);
      const sub = threadMatch[2] ?? "";

      const readThreadLogSafe = (runId: string): string | undefined => {
        const live = deps.executor.getLiveLog(runId);
        if (live !== null) return live;
        try {
          return getThreadRunDetail(base, threadId, runId).log;
        } catch {
          return undefined;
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
          return enrichAgentRunRecord(candidate, candidate.usage ? undefined : readThreadLogSafe(candidate.id), {
            observability: obs,
          });
        });
        for (const active of activeById.values()) {
          if (!mergedRuns.some((r) => r.id === active.id)) {
            mergedRuns.push(
              enrichAgentRunRecord(active, active.usage ? undefined : readThreadLogSafe(active.id), {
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
        const result = await deps.executor.startThreadRun({
          root: base,
          threadId,
          message,
          focusedReqId,
          anchor,
          harness,
          model,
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
              record: enrichAgentRunRecord(active, active.usage ? undefined : readThreadLogSafe(runId), {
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
            ? enrichAgentRunRecord(diskTrace.record, diskTrace.record.usage ? undefined : readThreadLogSafe(runId), {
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

    if (method === "GET" && pathname === "/api/github/status") {
      const status = getProjectStatus(base);
      const envStatus = await inspectGitHubEnvironment(base, status.project?.github, deps.githubDeps);
      return jsonResponse(envStatus);
    }

    if (method === "GET" && pathname === "/api/gitee/status") {
      const status = getProjectStatus(base);
      const envStatus = await inspectGiteeEnvironment(base, status.project?.gitee, resolveGiteeToken(), deps.giteeDeps);
      return jsonResponse(envStatus);
    }

    if (method === "GET" && pathname === "/api/gitee/issues") {
      const token = resolveGiteeToken();
      if (!token) {
        throw new WorkbenchError("invalid_input", "尚未配置 Gitee 私人令牌 (Access Token)，请先在「工作台设置 -> 全局设置」中填写", {
          messageKey: "gitee.reasonTokenMissing",
        });
      }
      const status = getProjectStatus(base);
      const remoteRepo = status.project?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(await resolveRemoteUrl(base));
      const enterprise =
        url.searchParams.get("enterprise")?.trim() ||
        status.project?.gitee?.enterprise ||
        extractGiteeOwner(remoteRepo);
      const rawFilter = url.searchParams.get("filter");
      const filter: GiteeIssueFilter =
        rawFilter === "assigned" || rawFilter === "created" || rawFilter === "all" ? rawFilter : "all";
      const rawState = url.searchParams.get("state");
      const state =
        rawState === "open" || rawState === "progressing" || rawState === "closed" || rawState === "all"
          ? rawState
          : "active";
      const search = url.searchParams.get("q") ?? undefined;
      const result = await listGiteeMyIssues(
        { token, enterprise, filter, state, search },
        deps.giteeDeps,
      );
      const existingReqs = isProjectInitialized(base)
        ? listRequirements(base, { scope: "all" })
        : [];
      const importedByIdent = new Map<string, string>();
      for (const reqItem of existingReqs) {
        const num = reqItem.github?.issue?.number;
        if (typeof num === "string" && num.trim()) {
          importedByIdent.set(num.trim().toUpperCase(), reqItem.id);
        }
      }
      return jsonResponse({
        account: result.account,
        enterprise: result.enterprise,
        items: result.items.map((item) => ({
          ...item,
          importedRequirementId: importedByIdent.get(item.ident.toUpperCase()) ?? null,
        })),
      });
    }

    if (method === "POST" && pathname === "/api/project/init") {
      const body = await readBody(req);
      let outputLanguage: OutputLanguage | undefined;
      if (body.outputLanguage !== undefined && body.outputLanguage !== "inherit") {
        outputLanguage = normalizeOutputLanguage(body.outputLanguage);
        if (!outputLanguage) {
          throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
        }
      }
      const routing = isRecord(body.routing)
        ? normalizeRoutingConfig(body.routing)
        : buildInitialProjectRouting(await deps.executor.getHarnesses(false));
      const project = await initProject(base, {
        name: typeof body.name === "string" ? body.name : undefined,
        privacyMode: body.privacyMode === "tracked" ? "tracked" : "local",
        ...(outputLanguage ? { outputLanguage } : {}),
        routing,
      });
      deps.ensureWatcherFor(base);
      deps.broadcastUi({ type: "workbench.updated", reason: "project.init", root: base, at: Date.now() });
      return jsonResponse({ initialized: true, project }, 201);
    }

    if (method === "GET" && pathname === "/api/requirements") {
      const scope = (url.searchParams.get("scope") ?? "active") as "active" | "done" | "cancelled" | "all";
      const stageParam = url.searchParams.get("stage");
      const { baseSnapshot: snapshot, byReqId } = await resolveProjectRequirementSnapshots(base);
      const corruptItems: CorruptRequirementEntry[] = [];
      const items = listRequirements(base, {
        scope,
        stage: stageParam ? (stageParam as Stage) : undefined,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        codeSnapshotsById: byReqId,
        onCorrupt: (corrupt) => {
          console.warn(`[workbench] 跳过损坏需求 ${base}/${corrupt.id}: ${corrupt.message}`);
          corruptItems.push(corrupt);
        },
      });
      return jsonResponse({
        items,
        ...(corruptItems.length > 0 ? { corruptItems } : {}),
        codeSnapshotHash: snapshot?.fingerprint ?? null,
      });
    }

    if (method === "POST" && pathname === "/api/requirements/import-issue") {
      const body = await readBody(req);
      const projectMeta = getProjectStatus(base).project;
      const remoteUrl = await resolveRemoteUrl(base);
      const detectedProvider =
        projectMeta?.gitee?.repo || projectMeta?.gitee?.enterprise
          ? "gitee"
          : projectMeta?.github?.repo
            ? "github"
            : detectGitRemoteProvider(remoteUrl);
      const rawIssueRef =
        typeof body.issueRef === "string" || typeof body.issueRef === "number" ? String(body.issueRef).trim() : "";
      const provider =
        body.provider === "gitee"
          ? "gitee"
          : body.provider === "github"
            ? "github"
            : /gitee\.com/i.test(rawIssueRef)
              ? "gitee"
              : (detectedProvider ?? "github");

      if (provider === "gitee") {
        const token = resolveGiteeToken();
        const remoteRepo = projectMeta?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl);
        const enterprise =
          (typeof body.enterprise === "string" && body.enterprise.trim()) ||
          projectMeta?.gitee?.enterprise ||
          extractGiteeOwner(remoteRepo);

        let giteeIssue: GiteeIssueItem;
        if (isRecord(body.giteeIssue) && typeof body.giteeIssue.ident === "string") {
          const ident = validateGiteeIssueIdent(body.giteeIssue.ident);
          const title = sanitizeOutput(String(body.giteeIssue.title ?? `工作项 #${ident}`), 360).text.trim();
          const urlStr =
            typeof body.giteeIssue.url === "string" && /^https?:\/\//i.test(body.giteeIssue.url)
              ? body.giteeIssue.url
              : enterprise
                ? `https://e.gitee.com/${enterprise}/issues/list?issue=${encodeURIComponent(ident)}`
                : "https://gitee.com";
          const rawState = String(body.giteeIssue.state ?? "open").toLowerCase();
          const state: GiteeIssueItem["state"] =
            rawState === "progressing"
              ? "progressing"
              : rawState === "closed"
                ? "closed"
                : rawState === "rejected"
                  ? "rejected"
                  : "open";
          giteeIssue = {
            ident,
            url: urlStr,
            title: title || `工作项 #${ident}`,
            body: sanitizeOutput(String(body.giteeIssue.body ?? ""), 64 * 1024).text.trim(),
            state,
            ...(typeof body.giteeIssue.stateName === "string" && body.giteeIssue.stateName.trim()
              ? { stateName: sanitizeOutput(body.giteeIssue.stateName, 60).text }
              : {}),
            ...(typeof body.giteeIssue.issueType === "string" && body.giteeIssue.issueType.trim()
              ? { issueType: sanitizeOutput(body.giteeIssue.issueType, 60).text }
              : {}),
            labels: Array.isArray(body.giteeIssue.labels)
              ? body.giteeIssue.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
              : [],
            repository: typeof body.giteeIssue.repository === "string" ? body.giteeIssue.repository : null,
            enterprise: typeof body.giteeIssue.enterprise === "string" ? body.giteeIssue.enterprise : enterprise,
            programName: typeof body.giteeIssue.programName === "string" ? body.giteeIssue.programName : null,
            updatedAt: typeof body.giteeIssue.updatedAt === "string" ? body.giteeIssue.updatedAt : new Date().toISOString(),
          };
        } else {
          if (!rawIssueRef) {
            throw new WorkbenchError("invalid_input", "请提供 Gitee 工作项编号或 URL", {
              messageKey: "gitee.errIssueRefRequired",
            });
          }
          if (!token) {
            throw new WorkbenchError(
              "invalid_input",
              "尚未配置 Gitee 私人令牌 (Access Token)，请先在「工作台设置 -> 全局设置」中填写",
              { messageKey: "gitee.reasonTokenMissing" },
            );
          }
          giteeIssue = await viewGiteeIssue(
            { token, issueRef: rawIssueRef, enterprise, repo: remoteRepo },
            deps.giteeDeps,
          );
        }

        const snapshot = await observeGitSnapshot(base);
        const existingList = listRequirements(base, {
          scope: "all",
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        const existingMatch = existingList.find(
          (item) =>
            typeof item.github?.issue?.number === "string" &&
            item.github.issue.number.toUpperCase() === giteeIssue.ident.toUpperCase(),
        );
        if (existingMatch) {
          const existingDetail = getRequirement(base, existingMatch.id, {
            currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
          });
          return jsonResponse(
            { detail: existingDetail, alreadyExisted: true, issue: giteeIssue, provider: "gitee" },
            200,
          );
        }

        const metaParts = [
          giteeIssue.issueType ? `类型：${giteeIssue.issueType}` : "",
          giteeIssue.stateName ? `状态：${giteeIssue.stateName}` : `状态：${giteeIssue.state}`,
          giteeIssue.programName ? `所属项目：${giteeIssue.programName}` : "",
          giteeIssue.repository ? `关联仓库：${giteeIssue.repository}` : "未绑定仓库",
        ].filter(Boolean);
        const goal = [
          `# ${giteeIssue.title}`,
          "",
          `> 导入自 Gitee 工作项: [#${giteeIssue.ident}](${giteeIssue.url})`,
          metaParts.length > 0 ? `> ${metaParts.join(" · ")}` : "",
          giteeIssue.labels.length > 0 ? `> 标签：${giteeIssue.labels.join(", ")}` : "",
          "",
          giteeIssue.body || giteeIssue.title,
        ]
          .filter(Boolean)
          .join("\n");

        let detail = await createRequirement(base, {
          goal,
          title: giteeIssue.title,
          track: body.track === "fast_track" ? "fast_track" : "plan_first",
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        const targetRepo = remoteRepo ?? giteeIssue.repository ?? "";
        const targetEnterprise = giteeIssue.enterprise ?? enterprise ?? extractGiteeOwner(targetRepo) ?? undefined;
        detail = await linkRequirementGitHubIssue(base, detail.state.id, {
          provider: "gitee",
          repo: targetRepo,
          enterprise: targetEnterprise,
          issue: {
            number: giteeIssue.ident,
            url: giteeIssue.url,
            title: giteeIssue.title,
            state: giteeIssue.state,
            ...(giteeIssue.issueType ? { issueType: giteeIssue.issueType } : {}),
            ...(giteeIssue.programName ? { programName: giteeIssue.programName } : {}),
            lastSyncedAt: Date.now(),
          },
          summary: `从 Gitee 工作项 #${giteeIssue.ident} 导入`,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });

        deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
        return jsonResponse({ detail, alreadyExisted: false, issue: giteeIssue, provider: "gitee" }, 201);
      }

      const issueRef =
        typeof body.issueRef === "string" || typeof body.issueRef === "number" ? body.issueRef : "";
      if (!String(issueRef).trim()) {
        throw new WorkbenchError("invalid_input", "请提供 GitHub Issue 编号或 URL", {
          messageKey: "github.errIssueRefRequired",
        });
      }
      const remoteRepo = projectMeta?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl);
      const issue = await viewGitHubIssue({ root: base, repo: remoteRepo, issueRef }, deps.githubDeps);
      const snapshot = await observeGitSnapshot(base);

      // Avoid importing the exact same GitHub Issue twice if an active/existing requirement already tracks it.
      const existingList = listRequirements(base, {
        scope: "all",
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      const existingMatch = existingList.find(
        (item) => item.github?.repo === issue.repo && item.github?.issue?.number === issue.number,
      );
      if (existingMatch) {
        const existingDetail = getRequirement(base, existingMatch.id, {
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        return jsonResponse({ detail: existingDetail, alreadyExisted: true, issue, provider: "github" }, 200);
      }

      const goal = [
        `# ${issue.title}`,
        "",
        `> 导入自 GitHub Issue: ${issue.url}`,
        issue.labels.length > 0 ? `> 标签：${issue.labels.join(", ")}` : "",
        "",
        issue.body || issue.title,
      ]
        .filter(Boolean)
        .join("\n");

      let detail = await createRequirement(base, {
        goal,
        title: issue.title,
        track: body.track === "fast_track" ? "fast_track" : "plan_first",
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });
      detail = await linkRequirementGitHubIssue(base, detail.state.id, {
        provider: "github",
        repo: issue.repo,
        issue: {
          number: issue.number,
          url: issue.url,
          title: issue.title,
          state: issue.state,
          lastSyncedAt: Date.now(),
        },
        summary: `从 GitHub Issue #${issue.number} 导入`,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
      });

      deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
      return jsonResponse({ detail, alreadyExisted: false, issue, provider: "github" }, 201);
    }

    if (method === "POST" && pathname === "/api/requirements") {
      const body = await readBody(req);
      const goal = typeof body.goal === "string" ? body.goal : "";
      const title = typeof body.title === "string" ? body.title : undefined;
      const track: Track = body.track === "fast_track" ? "fast_track" : "plan_first";
      const kind: RequirementKind = body.kind === "bug" ? "bug" : "feature";
      const tier: RequirementTier = body.tier === "sota" ? "sota" : "standard";
      const startImmediately = body.startImmediately === true;
      const snapshot = await observeGitSnapshot(base);
      const attachmentIds = readStringArray(body.attachmentIds);
      let detail = await createRequirement(base, {
        goal,
        title,
        ...(typeof body.parentId === "string" && body.parentId.trim() ? { parentId: body.parentId.trim() } : {}),
        criteria: Array.isArray(body.criteria) ? (body.criteria as CriterionInput[]) : undefined,
        track,
        kind,
        tier,
        currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
      });

      const projectMeta = getProjectStatus(base).project;
      const shouldCreateIssue =
        body.createGitHubIssue === true ||
        (body.createGitHubIssue !== false && projectMeta?.github?.autoCreateIssue === true);
      let githubWarning: string | undefined;
      let githubWarningRef: StructuredMessageRef | undefined;
      if (shouldCreateIssue) {
        const linked = await tryCreateAndLinkIssue(base, detail, snapshot?.fingerprint ?? null);
        detail = linked.detail;
        githubWarning = linked.warning;
        githubWarningRef = linked.warningRef;
      }

      let sandbox = null;
      const wantsSandbox =
        body.createSandbox === true ||
        (startImmediately &&
          body.createSandbox !== false &&
          projectMeta?.worktree?.enabled !== false &&
          Boolean(snapshot?.head));
      if (wantsSandbox && snapshot?.head) {
        sandbox = await createOrReuseWorktree(base, detail.state.id, {
          branchPrefix: kind === "bug" ? "fix" : "feat",
          ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
            ? { stackedOnReqId: body.stackedOnReqId.trim() }
            : {}),
        });
      }
      if (startImmediately) {
        const codeSnap = await observeGitSnapshot(resolveCodeRoot(base, detail.state.id));
        detail = await authorizeFastTrack(base, detail.state.id, {
          baseline: codeSnap,
          currentCodeSnapshotHash: codeSnap?.fingerprint ?? null,
        });
        if (sandbox) syncRequirementMirrorToSandbox(base, detail.state.id, sandbox.worktreePath);
      }

      deps.broadcastUi({ type: "workbench.updated", reason: "requirement.created", root: base, id: detail.state.id, at: Date.now() });
      return jsonResponse(
        {
          detail,
          ...(sandbox ? { sandbox } : {}),
          ...(githubWarning ? { githubWarning } : {}),
          ...(githubWarningRef ? { githubWarningRef } : {}),
        },
        201,
      );
    }

    // Routes matching /api/requirements/:id[/...]
    const reqMatch = /^\/api\/requirements\/(REQ-\d{3,})(?:\/(.*))?$/.exec(pathname);
    if (reqMatch) {
      const id = reqMatch[1]!;
      const sub = reqMatch[2] ?? "";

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
        });
        const reloadRes = merged.touchesWeb ? await deps.reloadWebBundle() : { reloaded: false };
        deps.broadcastUi({ type: "hub.updated", reason: "sandbox.merged_local", root: base, id, at: Date.now() });
        deps.broadcastUi({ type: "workbench.updated", reason: "delivered", root: base, id, at: Date.now() });
        return jsonResponse({
          ...merged,
          webReloaded: reloadRes.reloaded,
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
        const reloadRes = applied.touchesWeb ? await deps.reloadWebBundle() : { reloaded: false };
        deps.broadcastUi({ type: "hub.updated", reason: "sandbox.applied", root: base, id, at: Date.now() });
        deps.broadcastUi({ type: "workbench.updated", reason: "sandbox.applied", root: base, id, at: Date.now() });
        return jsonResponse({
          ...applied,
          webReloaded: reloadRes.reloaded,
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

      if (method === "POST" && sub === "manual-check") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const detail = await setManualCriterionCheck(base, id, {
          criterionId: typeof body.criterionId === "string" ? body.criterionId : "",
          checked: body.checked !== false,
          note: typeof body.note === "string" ? body.note : undefined,
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
        deps.broadcastUi({ type: "workbench.updated", reason: "manual.checked", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "PATCH" && sub === "decisions") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const selections: DecisionSelectionInput[] = Array.isArray(body.selections)
          ? body.selections
              .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
              .map((s) => ({
                id: String(s.id),
                ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
                  ? { selectedOptionId: s.selectedOptionId }
                  : {}),
                ...(typeof s.customAnswer === "string" || s.customAnswer === null
                  ? { customAnswer: s.customAnswer }
                  : {}),
              }))
          : [];
        const detail = await saveDecisionSelections(base, id, {
          selections,
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
        deps.broadcastUi({ type: "workbench.updated", reason: "decisions.updated", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "decisions/revise") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const selections: DecisionSelectionInput[] | undefined = Array.isArray(body.selections)
          ? body.selections
              .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
              .map((s) => ({
                id: String(s.id),
                ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
                  ? { selectedOptionId: s.selectedOptionId }
                  : {}),
                ...(typeof s.customAnswer === "string" || s.customAnswer === null
                  ? { customAnswer: s.customAnswer }
                  : {}),
              }))
          : undefined;
        const out = await submitDecisionsAndRevise(base, id, {
          selections,
          note: typeof body.note === "string" ? body.note : undefined,
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
        deps.broadcastUi({ type: "workbench.updated", reason: "decisions.revised", root: base, id, at: Date.now() });
        if (body.dispatchAgent === true) {
          const started = await deps.executor.startRun({
            root: base,
            requirementId: id,
            action: "design",
            message: out.feedback,
            anchorIds: out.unresolvedAnnotationIds,
            mode: "refine",
          });
          return jsonResponse({ ...out, detail: started.detail, run: started.run, target: started.target }, 202);
        }
        return jsonResponse(out);
      }

      if (method === "POST" && sub === "revise-plan") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const detail = await revisePlan(base, id, {
          reason: typeof body.reason === "string" ? body.reason : "",
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
        deps.broadcastUi({ type: "workbench.updated", reason: "plan.revised", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "approve") {
        const body = await readBody(req);
        const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
        const decisionSelections: DecisionSelectionInput[] | undefined = Array.isArray(body.decisionSelections)
          ? body.decisionSelections
              .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.id === "string")
              .map((s) => ({
                id: String(s.id),
                ...(typeof s.selectedOptionId === "string" || s.selectedOptionId === null
                  ? { selectedOptionId: s.selectedOptionId }
                  : {}),
                ...(typeof s.customAnswer === "string" || s.customAnswer === null
                  ? { customAnswer: s.customAnswer }
                  : {}),
              }))
          : undefined;

        // Pre-validate stage, CAS revision, design presence, and decision/criteria gates BEFORE creating/resetting sandbox!
        const preDetail = getRequirement(base, id);
        if (preDetail.state.stage !== "planning") {
          throw new WorkbenchError("invalid_transition", `当前阶段（${preDetail.state.stage}）无法执行方案批准`);
        }
        if (expectedRevision !== undefined && preDetail.state.revision !== expectedRevision) {
          throw new WorkbenchError(
            "revision_conflict",
            `版本冲突：期望 revision=${expectedRevision}，实际 revision=${preDetail.state.revision}`,
            { requirementId: id, expectedRevision, currentRevision: preDetail.state.revision },
          );
        }
        if (!preDetail.designMarkdown.trim() || preDetail.state.designHash === "" || preDetail.state.designVersion < 1) {
          throw new WorkbenchError("approval_required", "尚未提交可批准的技术方案正文（design.md）");
        }
        const previewPending =
          preDetail.state.pendingDecisions && preDetail.state.pendingDecisions.length > 0 && decisionSelections
            ? applyDecisionSelectionsToItems(preDetail.state.pendingDecisions, decisionSelections, Date.now())
            : (preDetail.state.pendingDecisions ?? []);
        const previewDirectCheck = canDirectApproveWithDecisions({
          ...preDetail.state,
          ...(previewPending.length > 0 ? { pendingDecisions: previewPending } : {}),
        });
        if (!previewDirectCheck.allowed) {
          const code = preDetail.state.criteria.some((c) => c.required) ? "invalid_input" : "approval_required";
          throw new WorkbenchError(code, previewDirectCheck.reason ?? "当前不满足直接批准条件，请先修订方案", {
            ...(previewDirectCheck.reasonKey ? { messageKey: previewDirectCheck.reasonKey } : {}),
          });
        }

        const projectMeta = getProjectStatus(base).project;
        const baseSnap = await observeGitSnapshot(base);
        const wantsSandbox =
          body.createSandbox === true ||
          (body.createSandbox !== false && projectMeta?.worktree?.enabled !== false && Boolean(baseSnap?.head));
        let sandbox = getSandboxForRequirement(base, id);
        if (wantsSandbox) {
          sandbox = await createOrReuseWorktree(base, id, {
            branchPrefix: preDetail.state.kind === "bug" ? "fix" : "feat",
            ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
              ? { stackedOnReqId: body.stackedOnReqId.trim() }
              : {}),
            ...(body.ignoreSetupFailure === true ? { ignoreSetupFailure: true } : {}),
          });
        }
        if (body.resetSandbox === true && sandbox) {
          await resetSandboxToBaseHead(base, id);
        }
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = await approveDesign(base, id, {
          expectedRevision,
          baseline: snapshot,
          note: typeof body.note === "string" ? body.note : undefined,
          ...(decisionSelections ? { decisionSelections } : {}),
          resetSandbox: body.resetSandbox === true,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (sandbox) syncRequirementMirrorToSandbox(base, id, sandbox.worktreePath);
        deps.broadcastUi({ type: "workbench.updated", reason: "approved", root: base, id, at: Date.now() });
        return jsonResponse({ detail, ...(sandbox ? { sandbox } : {}) });
      }

      if (method === "POST" && sub === "fast-track") {
        const body = await readBody(req);
        const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
        const preDetail = getRequirement(base, id);
        if (preDetail.state.stage !== "planning") {
          throw new WorkbenchError("invalid_transition", `当前阶段（${preDetail.state.stage}）不能启用快速通道`);
        }
        if (expectedRevision !== undefined && preDetail.state.revision !== expectedRevision) {
          throw new WorkbenchError(
            "revision_conflict",
            `版本冲突：期望 revision=${expectedRevision}，实际 revision=${preDetail.state.revision}`,
            { requirementId: id, expectedRevision, currentRevision: preDetail.state.revision },
          );
        }

        const projectMeta = getProjectStatus(base).project;
        const baseSnap = await observeGitSnapshot(base);
        const wantsSandbox =
          body.createSandbox === true ||
          (body.createSandbox !== false && projectMeta?.worktree?.enabled !== false && Boolean(baseSnap?.head));
        let sandbox = getSandboxForRequirement(base, id);
        if (wantsSandbox) {
          sandbox = await createOrReuseWorktree(base, id, {
            branchPrefix: preDetail.state.kind === "bug" ? "fix" : "feat",
            ...(typeof body.stackedOnReqId === "string" && body.stackedOnReqId.trim()
              ? { stackedOnReqId: body.stackedOnReqId.trim() }
              : {}),
            ...(body.ignoreSetupFailure === true ? { ignoreSetupFailure: true } : {}),
          });
        }
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = await authorizeFastTrack(base, id, {
          expectedRevision,
          baseline: snapshot,
          note: typeof body.note === "string" ? body.note : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (sandbox) syncRequirementMirrorToSandbox(base, id, sandbox.worktreePath);
        deps.broadcastUi({ type: "workbench.updated", reason: "fast_tracked", root: base, id, at: Date.now() });
        return jsonResponse({ detail, ...(sandbox ? { sandbox } : {}) });
      }

      if (method === "POST" && sub === "bug-criteria") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const detail = await appendBugRegressionCriteria(base, id, {
          criteria: Array.isArray(body.criteria) ? (body.criteria as CriterionInput[]) : [],
          actor: body.actor === "agent" ? "agent" : "human",
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        if (codeRoot !== base) syncRequirementMirrorToSandbox(base, id, codeRoot);
        deps.broadcastUi({ type: "workbench.updated", reason: "bug.criteria_appended", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "bug-pause") {
        const body = await readBody(req);
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (!reason) {
          throw new WorkbenchError("invalid_input", "请提供 Bug 暂停上报原因");
        }
        const preDetail = getRequirement(base, id);
        if (preDetail.state.kind !== "bug" || preDetail.state.stage !== "coding") {
          throw new WorkbenchError(
            "invalid_transition",
            `仅处于 coding 阶段的 Bug 需求允许执行暂停上报（当前：${preDetail.state.kind ?? "feature"} / ${preDetail.state.stage}）`,
          );
        }
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const detail = await setRequirementNeedsHuman(
          base,
          id,
          { source: "bug_pause", reason: reason.slice(0, 1000), at: Date.now() },
          snapshot?.fingerprint ?? null,
        );
        deps.broadcastUi({ type: "workbench.updated", reason: "bug.paused", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "design-review") {
        const body = await readBody(req);
        const current = getRequirement(base, id);
        if (current.state.stage !== "planning" || !current.state.designHash) {
          throw new WorkbenchError("invalid_transition", "仅在方案阶段且已存在技术方案正文时可发起异构方案评审");
        }
        const started = await deps.executor.startRun({
          root: base,
          requirementId: id,
          action: "review",
          ...(typeof body.harness === "string" && body.harness.trim() ? { harness: body.harness.trim() } : {}),
          ...(typeof body.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
          dispatchReasonOverride: "design_review",
        });
        deps.broadcastUi({ type: "workbench.updated", reason: "design_review.started", root: base, id, at: Date.now() });
        return jsonResponse(started, 202);
      }

      if (method === "POST" && sub === "request-changes") {
        const body = await readBody(req);
        const codeRoot = resolveCodeRoot(base, id);
        const snapshot = await observeGitSnapshot(codeRoot);
        const detail = await requestChanges(base, id, {
          feedback: typeof body.feedback === "string" ? body.feedback : "",
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
          rememberLesson: body.rememberLesson === true,
          lessonText: typeof body.lessonText === "string" ? body.lessonText : undefined,
        });
        if (codeRoot !== base) {
          syncRequirementMirrorToSandbox(base, id, codeRoot);
        }
        deps.broadcastUi({ type: "workbench.updated", reason: "changes_requested", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "verify") {
        const body = await readBody(req);
        const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
        deps.broadcastUi({ type: "verify.started", root: base, id, at: Date.now() });
        try {
          if (body.all === true || typeof body.command !== "string") {
            const force = body.force !== false;
            const res = await runAllVerifications(base, id, { timeoutMs, force });
            deps.broadcastUi({ type: "workbench.updated", reason: "verified", root: base, id, at: Date.now() });
            return jsonResponse({ detail: res.detail, runs: res.runs.map((r) => r.record) });
          }
          const criterionIds = Array.isArray(body.criterionIds)
            ? body.criterionIds.filter((c): c is string => typeof c === "string")
            : [];
          const res = await runVerification(base, id, {
            command: body.command,
            criterionIds,
            timeoutMs,
          });
          deps.broadcastUi({ type: "workbench.updated", reason: "verified", root: base, id, at: Date.now() });
          return jsonResponse({ detail: res.detail, runs: [res.record] });
        } finally {
          deps.broadcastUi({ type: "verify.finished", root: base, id, at: Date.now() });
        }
      }

      if (method === "POST" && sub === "accept") {
        const body = await readBody(req);
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        let detail = await acceptRequirement(base, id, {
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          note: typeof body.note === "string" ? body.note : undefined,
          overrideReason: typeof body.overrideReason === "string" ? body.overrideReason : undefined,
          acceptedRisks: readStringArray(body.acceptedRisks),
          rememberLesson: body.rememberLesson === true,
          lessonText: typeof body.lessonText === "string" ? body.lessonText : undefined,
        });
        const projectMeta = getProjectStatus(base).project;
        let githubSyncWarning: string | undefined;
        let githubSyncWarningRef: StructuredMessageRef | undefined;
        if (
          detail.state.github?.provider !== "gitee" &&
          detail.state.github?.issue &&
          projectMeta?.github?.autoSyncIssue !== false
        ) {
          const synced = await trySyncIssueMilestone(
            base,
            detail,
            `需求 \`${id}\` 已通过人类最终验收（必需验收条件 ${detail.validity.coverage.requiredPassed}/${detail.validity.coverage.requiredTotal}${detail.state.acceptance?.snapshot ? ` · 快照 \`${detail.state.acceptance.snapshot.id}\`` : ""}）。`,
            { snapHash: snapshot?.fingerprint ?? null },
          );
          detail = synced.detail;
          githubSyncWarning = synced.warning;
          githubSyncWarningRef = synced.warningRef;
        }
        deps.broadcastUi({ type: "workbench.updated", reason: "accepted", root: base, id, at: Date.now() });
        return jsonResponse({
          detail,
          ...(githubSyncWarning ? { githubSyncWarning } : {}),
          ...(githubSyncWarningRef ? { githubSyncWarningRef } : {}),
        });
      }

      if (method === "GET" && sub === "delivery") {
        const preview = await getRequirementDeliveryPreview(base, id, {
          ...deps.githubDeps,
          giteeDeps: deps.giteeDeps,
          giteeToken: resolveGiteeToken(),
        });
        const sandboxDrift = preview.sandboxActive
          ? await inspectSandboxDrift(base, id, { includeSiblings: true, fetchRemote: false }).catch(() => null)
          : null;
        return jsonResponse({ ...preview, ...(sandboxDrift ? { sandboxDrift } : {}) });
      }

      if (method === "POST" && sub === "deliver") {
        const body = await readBody(req);
        const files = Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : [];
        const commitMessage = typeof body.commitMessage === "string" ? body.commitMessage : "";
        const res = await deliverRequirement(
          base,
          id,
          {
            files,
            commitMessage,
            expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
            note: typeof body.note === "string" ? body.note : undefined,
            createPr: body.createPr === true,
            branchName: typeof body.branchName === "string" ? body.branchName : undefined,
            baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
            prTitle: typeof body.prTitle === "string" ? body.prTitle : undefined,
            prBody: typeof body.prBody === "string" ? body.prBody : undefined,
            forceWithLease: body.forceWithLease === true,
          },
          {
            ...deps.githubDeps,
            giteeDeps: deps.giteeDeps,
            giteeToken: resolveGiteeToken(),
          },
        );
        const reloadRes = !body.createPr && res.touchesWeb ? await deps.reloadWebBundle() : { reloaded: false };
        deps.broadcastUi({ type: "workbench.updated", reason: "delivered", root: base, id, at: Date.now() });
        if (res.pr) {
          deps.broadcastUi({ type: "hub.updated", reason: "github.pr_created", root: base, id, at: Date.now() });
        }
        return jsonResponse({
          detail: res.detail,
          delivery: res.delivery,
          ...(res.pr ? { pr: res.pr } : {}),
          ...(res.githubSyncWarning ? { githubSyncWarning: res.githubSyncWarning } : {}),
          ...(res.githubSyncWarningRef ? { githubSyncWarningRef: res.githubSyncWarningRef } : {}),
          webReloaded: reloadRes.reloaded,
          restartRecommended: !body.createPr && res.touchesBackend,
        });
      }

      if (method === "POST" && sub === "github/issue") {
        const body = await readBody(req);
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
        const projectMeta = getProjectStatus(base).project;
        if (typeof body.issueRef === "string" || typeof body.issueRef === "number") {
          const remoteUrl = await resolveRemoteUrl(base);
          const isGitee =
            body.provider === "gitee" ||
            projectMeta?.gitee?.repo ||
            projectMeta?.gitee?.enterprise ||
            detectGitRemoteProvider(remoteUrl) === "gitee";
          if (isGitee && body.provider !== "github") {
            const token = resolveGiteeToken();
            if (!token) {
              throw new WorkbenchError("invalid_input", "尚未配置 Gitee 私人令牌 (Access Token)", {
                messageKey: "gitee.errTokenMissing",
              });
            }
            const remoteRepo = projectMeta?.gitee?.repo ?? parseGiteeRepoFromRemoteUrl(remoteUrl);
            const enterprise = projectMeta?.gitee?.enterprise ?? extractGiteeOwner(remoteRepo);
            const issue = await viewGiteeIssue(
              { token, issueRef: String(body.issueRef), enterprise, repo: remoteRepo },
              deps.giteeDeps,
            );
            const targetRepo = remoteRepo ?? issue.repository ?? "";
            const updated = await linkRequirementGitHubIssue(base, id, {
              provider: "gitee",
              repo: targetRepo,
              enterprise: issue.enterprise ?? enterprise ?? extractGiteeOwner(targetRepo),
              issue: {
                number: issue.ident,
                url: issue.url,
                title: issue.title,
                state: issue.state,
                ...(issue.issueType ? { issueType: issue.issueType } : {}),
                ...(issue.programName ? { programName: issue.programName } : {}),
                lastSyncedAt: Date.now(),
              },
              summary: `关联已有 Gitee 工作项 #${issue.ident}`,
              currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
            });
            deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
            return jsonResponse({ detail: updated });
          }
          const remoteRepo = projectMeta?.github?.repo ?? parseGitHubRepoFromRemoteUrl(remoteUrl);
          const issue = await viewGitHubIssue({ root: base, repo: remoteRepo, issueRef: body.issueRef }, deps.githubDeps);
          const updated = await linkRequirementGitHubIssue(base, id, {
            provider: "github",
            repo: issue.repo,
            issue: {
              number: issue.number,
              url: issue.url,
              title: issue.title,
              state: issue.state,
              lastSyncedAt: Date.now(),
            },
            summary: `关联已有 GitHub Issue #${issue.number}`,
            currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
          });
          deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
          return jsonResponse({ detail: updated });
        }
        const ghEnv = await inspectGitHubEnvironment(base, projectMeta?.github, deps.githubDeps);
        if (!ghEnv.ready || !ghEnv.repo) {
          const reasonMessageKey =
            ghEnv.reasonCode === "gh_missing"
              ? "github.reasonGhMissing"
              : ghEnv.reasonCode === "gh_unauthenticated"
                ? "github.reasonGhUnauthenticated"
                : "github.reasonRepoMissing";
          throw new WorkbenchError("execution_failed", ghEnv.reason ?? "GitHub 环境未就绪，无法创建 Issue", {
            messageKey: reasonMessageKey,
          });
        }
        const issue = await createGitHubIssue(
          {
            root: base,
            repo: ghEnv.repo,
            title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : `[${id}] ${detail.state.title}`,
            body: typeof body.body === "string" && body.body.trim() ? body.body.trim() : buildRequirementIssueBody(detail),
          },
          deps.githubDeps,
        );
        const updated = await linkRequirementGitHubIssue(base, id, {
          repo: ghEnv.repo,
          issue,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_linked", root: base, id, at: Date.now() });
        return jsonResponse({ detail: updated }, 201);
      }

      if (method === "POST" && sub === "github/sync-issue") {
        const body = await readBody(req);
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = getRequirement(base, id, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
        if (!detail.state.github?.issue || !detail.state.github?.repo) {
          throw new WorkbenchError("not_found", `需求 ${id} 尚未绑定 GitHub Issue`, {
            messageKey: "github.errIssueNotLinked",
            messageParams: { id },
          });
        }
        const targetState =
          body.state === "closed" || body.state === "open"
            ? (body.state as "open" | "closed")
            : detail.state.stage === "cancelled"
              ? "closed"
              : undefined;
        const comment =
          typeof body.comment === "string" && body.comment.trim()
            ? body.comment.trim()
            : `Workbench 状态同步：需求 \`${id}\` 当前处于阶段 \`${detail.state.stage}\`（必需条件通过 ${detail.validity.coverage.requiredPassed}/${detail.validity.coverage.requiredTotal}${detail.state.github.pr ? ` · PR: ${detail.state.github.pr.url}` : ""}）。`;
        const synced = await trySyncIssueMilestone(base, detail, comment, {
          state: targetState,
          snapHash: snapshot?.fingerprint ?? null,
        });
        if (synced.warning) {
          throw new WorkbenchError(
            "execution_failed",
            synced.warning,
            synced.warningRef
              ? {
                  messageKey: synced.warningRef.key,
                  ...(synced.warningRef.params ? { messageParams: synced.warningRef.params } : {}),
                }
              : undefined,
          );
        }
        deps.broadcastUi({ type: "workbench.updated", reason: "github.issue_synced", root: base, id, at: Date.now() });
        return jsonResponse({ detail: synced.detail });
      }

      if (method === "POST" && sub === "github/pr-sync") {
        const body = await readBody(req);
        const synced = await syncSandboxPrAndCleanup(
          base, id, { forceCleanup: body.forceCleanup === true },
          { ...deps.githubDeps, giteeDeps: deps.giteeDeps, giteeToken: resolveGiteeToken() },
        );
        const reloadRes = (synced.mainUpdated || synced.cleanedSandbox) && synced.touchesWeb
          ? await deps.reloadWebBundle() : { reloaded: false };
        deps.broadcastUi({ type: "hub.updated", reason: "sandbox.pr_synced", root: base, id, at: Date.now() });
        deps.broadcastUi({ type: "workbench.updated", reason: "github.pr_synced", root: base, id, at: Date.now() });
        return jsonResponse({
          ...synced, webReloaded: reloadRes.reloaded,
          restartRecommended: (synced.mainUpdated || synced.cleanedSandbox) && synced.touchesBackend,
        });
      }

      if (method === "POST" && sub === "delivery/reconcile") {
        const body = await readBody(req);
        if (getSandboxForRequirement(base, id)) {
          throw new WorkbenchError("invalid_transition", "需求仍有活跃沙箱，请使用合入主干操作确认交付并重试收尾");
        }
        const detail = await reconcileRequirementDelivery(base, id, {
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
        });
        deps.broadcastUi({ type: "workbench.updated", reason: "delivery.reconciled", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }

      if (method === "POST" && sub === "cancel") {
        const body = await readBody(req);
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = await cancelRequirement(base, id, {
          reason: typeof body.reason === "string" ? body.reason : "",
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        const sandboxCleanup = cleanupSandboxOnCancel(base, id, { discard: body.discardSandbox === true });
        deps.broadcastUi({ type: "hub.updated", reason: "cancelled", root: base, id, at: Date.now() });
        deps.broadcastUi({ type: "workbench.updated", reason: "cancelled", root: base, id, at: Date.now() });
        return jsonResponse({ detail, sandboxCleanup });
      }

      if (method === "POST" && sub === "reopen") {
        const body = await readBody(req);
        const snapshot = await observeGitSnapshot(resolveCodeRoot(base, id));
        const detail = await reopenRequirement(base, id, {
          reason: typeof body.reason === "string" ? body.reason : "",
          preserveApproval: body.preserveApproval === true,
          expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
          currentCodeSnapshotHash: snapshot?.fingerprint ?? null,
        });
        deps.broadcastUi({ type: "workbench.updated", reason: "reopened", root: base, id, at: Date.now() });
        return jsonResponse({ detail });
      }
    }

    return null;
  };
}
