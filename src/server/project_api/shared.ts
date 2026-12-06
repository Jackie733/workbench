import { projectRequirementSummary } from "../../core/engine/shared.ts";
import { computeThreadSummary } from "../../core/threads.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  getProjectStatus,
  linkRequirementGitHubIssue,
  listRequirements,
  recordRequirementGitHubSync,
} from "../../core/engine.ts";
import { extractMessageRef, WorkbenchError, type StructuredMessageRef, type WorkbenchErrorCode } from "../../core/errors.ts";
import { getGitRemoteUrl, resolveProjectRequirementSnapshots } from "../../core/git.ts";
import { type GiteeApiDeps } from "../../core/gitee.ts";
import {
  buildGitHubReasonMessageDetails,
  buildRequirementIssueBody,
  commentOnGitHubIssue,
  createGitHubIssue,
  inspectGitHubEnvironment,
  setGitHubIssueState,
  type GitHubCommandDeps,
} from "../../core/github.ts";
import { type ScreenshotAttachShotInput } from "../../core/screenshots.ts";
import { type AgentRunRecord, type OutputLanguage, type ProjectThread, type RequirementDetail } from "../../core/types.ts";
import { isRecord } from "../../core/validate.ts";
import type { HubExecutor } from "../../hub/executor.ts";
import { enrichAgentRunRecord } from "../../hub/pricing.ts";
import type { PreviewManager } from "../../hub/preview.ts";
import { normalizeRoutingConfig } from "../../hub/routing.ts";
import { type HubObservabilityConfig, type RoutingConfig } from "../../hub/types.ts";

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
    case "capability_unsupported":
      return 409;
    case "corrupt_record":
    case "unsupported_schema":
    case "execution_failed":
      return 500;
  }
}

/** 在现有返回结构上补齐投影，多实体结果保持逐项对应。 */
export function withUiSummaries(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(withUiSummaries);
  if (!isRecord(data)) return data;
  const result = { ...data };
  for (const key of ["detail", "requirement", "parent"] as const) {
    const value = data[key];
    if (isRecord(value) && isRecord(value.state) && isRecord(value.validity)) {
      result[key === "detail" ? "summary" : `${key}Summary`] = projectRequirementSummary(value as unknown as RequirementDetail);
    }
  }
  if (Array.isArray(data.created)) {
    result.createdSummaries = (data.created as RequirementDetail[]).map(projectRequirementSummary);
  }
  if (isRecord(data.thread) && Array.isArray(data.thread.messages)) {
    result.threadSummary = computeThreadSummary(data.thread as unknown as ProjectThread);
  }
  if (Array.isArray(data.results)) result.results = data.results.map(withUiSummaries);
  return result;
}

interface CachedRunEnrichment {
  sig: string;
  enriched: AgentRunRecord;
}

const RUN_ENRICH_CACHE_MAX = 512;
const runEnrichCache = new Map<string, CachedRunEnrichment>();

/**
 * Enriches an agent run record while stat-caching disk `.log` inference so terminal runs
 * without parseable usage are never re-read and regex-scanned on repeated GET requests.
 */
export function enrichRunRecordCached(
  candidate: AgentRunRecord,
  options: {
    liveLog: string | null;
    resolveDiskLogPath: () => string | null;
    observability?: HubObservabilityConfig;
  },
): AgentRunRecord {
  if (candidate.usage || options.liveLog !== null) {
    return enrichAgentRunRecord(candidate, candidate.usage ? undefined : (options.liveLog ?? undefined), {
      observability: options.observability,
    });
  }
  const logPath = options.resolveDiskLogPath();
  let logSig = "none";
  if (logPath) {
    try {
      const st = fs.lstatSync(logPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        logSig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
      }
    } catch {
      logSig = "none";
    }
  }
  const obsSig = options.observability ? JSON.stringify(options.observability) : "";
  const cacheKey = `${logPath ?? candidate.id}`;
  const sig = `${candidate.id}|${candidate.status}|${candidate.endedAt ?? ""}|${candidate.durationMs}|${candidate.model}|${candidate.effectiveModel ?? ""}|${candidate.harness}|${logSig}|${obsSig}`;
  const cached = runEnrichCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.enriched;
  }
  let rawLog: string | undefined;
  if (logPath && logSig !== "none") {
    try {
      rawLog = fs.readFileSync(logPath, "utf8");
    } catch {
      rawLog = undefined;
    }
  }
  const enriched = enrichAgentRunRecord(candidate, rawLog, { observability: options.observability });
  if (candidate.status !== "running") {
    runEnrichCache.delete(cacheKey);
    runEnrichCache.set(cacheKey, { sig, enriched });
    if (runEnrichCache.size > RUN_ENRICH_CACHE_MAX) {
      const oldest = runEnrichCache.keys().next().value;
      if (oldest !== undefined) runEnrichCache.delete(oldest);
    }
  }
  return enriched;
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(withUiSummaries(data)), {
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
export async function readScenarioScreenshotShots(req: Request): Promise<ScreenshotAttachShotInput[]> {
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
  previewManager?: PreviewManager;
  isLocalClient?: (req: Request) => boolean;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  reloadWebBundle: (opts?: { manual?: boolean; broadcast?: boolean }) => Promise<{ reloaded: boolean }>;
  getHubOutputLanguage: () => OutputLanguage | undefined;
  onProjectNameUpdated?: (projectRoot: string, name: string) => void;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
}

/**
 * 交付/收尾类路径统一入口：触及前端时静默重建 Bundle，不广播 `workbench.reload_ui`。
 * 构建异常保持默认路径的传播语义，避免把“新前端未构建成功”伪装成成功。
 */
export async function rebuildWebBundleSilently(
  deps: Pick<ProjectApiDeps, "reloadWebBundle">,
  touchesWeb: boolean,
): Promise<{ webReloaded: false; webBundleRebuilt: boolean }> {
  if (!touchesWeb) return { webReloaded: false, webBundleRebuilt: false };
  const res = await deps.reloadWebBundle({ broadcast: false });
  return { webReloaded: false, webBundleRebuilt: res.reloaded };
}

/**
 * Creates a reusable handler for all project-scoped Workbench API routes.
 * Shared by all local projects served by the Hub.
 */

export interface ProjectApiContext {
  deps: ProjectApiDeps;
  tryCreateAndLinkIssue: (
    projectRoot: string,
    detail: RequirementDetail,
    snapHash: string | null,
    labels?: string[],
  ) => Promise<{ detail: RequirementDetail; warning?: string; warningRef?: StructuredMessageRef }>;
  resolveRemoteUrl: (projectRoot: string) => Promise<string | null>;
  trySyncIssueMilestone: (
    projectRoot: string,
    detail: RequirementDetail,
    comment: string,
    opts?: { state?: "open" | "closed"; snapHash?: string | null },
  ) => Promise<{ detail: RequirementDetail; warning?: string; warningRef?: StructuredMessageRef }>;
  resolveProjectRouting: (projectRoot: string) => RoutingConfig | null;
}

export function createProjectApiContext(deps: ProjectApiDeps): ProjectApiContext {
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

  return {
    deps,
    tryCreateAndLinkIssue,
    resolveRemoteUrl,
    trySyncIssueMilestone,
    resolveProjectRouting,
  };
}
