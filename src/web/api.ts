import { ApiClientError } from "./api_error.ts";
import { applyApiMutation, queryRefreshQueue, refreshQueries } from "./queries/updates.ts";
import type {
  AgentAction,
  AgentRunRecord,
  AttachmentMeta,
  CascadeSyncItemResult,
  CriterionInput,
  DeliveryPreview,
  DeliveryRecord,
  DiscussionEntry,
  GitRemoteProvider,
  MergeOrderRecommendation,
  OutputLanguage,
  PrivacyMode,
  ProjectGiteeConfig,
  ProjectGitHubConfig,
  ProjectMetadata,
  ManagementReceipt,
  ProjectThread,
  ProjectVerificationConfig,
  ProjectWorktreeConfig,
  RequirementDetail,
  RequirementDiffView,
  RequirementGitHubLink,
  RequirementGitHubPrLink,
  RequirementKind,
  RequirementScope,
  RequirementSummary,
  RequirementTier,
  RunContextSnapshot,
  RunTraceEvent,
  SandboxDriftInfo,
  ScreenshotCaptureResult,
  ScreenshotPhase,
  Stage,
  ThreadActionPayload,
  ThreadActionProposal,
  ThreadSummary,
  Track,
  VerificationRecord,
} from "../core/types.ts";
import type { ProjectContextSummary } from "../core/context.ts";
import type { StructuredMessageRef } from "../core/errors.ts";
import type { GitObservation } from "../core/git.ts";
import type { GiteeEnvironmentStatus, GiteeIssueFilter, GiteeIssueItem } from "../core/gitee.ts";
import type { GitHubEnvironmentStatus, ImportedGitHubIssue } from "../core/github.ts";
import type { SandboxRecord } from "../core/sandbox.ts";
import type { InsightsQueryFilter, InsightsResponse } from "../hub/ledger.ts";
import type { SandboxPreviewInfo } from "../hub/preview.ts";
import type { ModelStageStats } from "../hub/telemetry.ts";
import type {
  BrowseEntry,
  HarnessInfo,
  HubObservabilityConfig,
  HubProjectEntry,
  ModelTarget,
  ManagementOperation,
  NodeDiagnostics,
  NodeUpdateStatus,
  RemoteNodeInfo,
  RoutingConfig,
} from "../hub/types.ts";

export type { InsightsDiagnostic, InsightsQueryFilter, InsightsResponse, RunLedgerEntry } from "../hub/ledger.ts";
export type { SandboxPreviewInfo, SandboxPreviewState } from "../hub/preview.ts";

export interface SandboxPreviewResponse {
  configured: boolean;
  previewCommand: string | null;
  localOnly?: boolean;
  preview: SandboxPreviewInfo;
}

export interface RunTraceResponse {
  runId: string;
  live: boolean;
  hasTrace: boolean;
  record: AgentRunRecord;
  events: RunTraceEvent[];
  nextSeq: number;
  totalEvents: number;
  hasMore: boolean;
}

export interface RunContextResponse {
  runId: string;
  hasContext: boolean;
  context: RunContextSnapshot | null;
}

export interface HubPricingResponse {
  observability: HubObservabilityConfig;
  quotaPoolLabels: Record<string, string>;
}

export interface PruneTracesResult {
  deletedFiles: number;
  freedBytes: number;
  scannedRuns: number;
  projectsPruned?: number;
  retentionDays?: number;
}

export interface GiteeIssueListItem extends GiteeIssueItem {
  importedRequirementId: string | null;
}

export interface ProjectInfoResponse {
  initialized: boolean;
  project: ProjectMetadata | null;
  routing?: RoutingConfig | null;
  root: string;
  effectiveOutputLanguage?: "zh-CN" | "en";
  remoteProvider?: GitRemoteProvider | null;
  remoteRepo?: string | null;
  context?: ProjectContextSummary;
  git: { isGitRepo: boolean; head?: string; dirty?: boolean; fingerprint?: string | null };
}

export interface HubProjectSummary extends HubProjectEntry {
  nodeOnline?: boolean;
  initialized: boolean;
  isGitRepo: boolean;
  activeCount: number;
  decisionCount: number;
  runningCount: number;
  routing?: RoutingConfig | null;
  /** Counts are not cached yet; the Hub is refreshing them in the background. */
  statsPending?: boolean;
}

export interface HubStateResponse {
  hubMode: boolean;
  activeProjectId: string | null;
  activeNodeId?: string;
  projects: HubProjectSummary[];
  nodes?: RemoteNodeInfo[];
  harnesses: HarnessInfo[];
  routing: RoutingConfig | null;
  outputLanguage?: OutputLanguage;
  giteeTokenConfigured?: boolean;
  giteeTokenMasked?: string | null;
  activeRuns: Array<AgentRunRecord & { requirementId: string; root?: string; projectId?: string }>;
  cooldownCount?: number;
  managementWarnings?: string[];
}

export interface ProjectSandboxItem extends SandboxRecord {
  stage?: Stage | null;
  title?: string;
  canApply?: boolean;
  github?: RequirementGitHubLink | null;
  drift?: SandboxDriftInfo | null;
}

export interface ProjectSandboxesResponse {
  sandboxes: ProjectSandboxItem[];
  mergeOrder: MergeOrderRecommendation | null;
}

export interface TelemetrySummaryResponse {
  entries: ModelStageStats[];
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
}

export interface BrowseResponse {
  currentPath: string;
  parentPath: string | null;
  isGitRepo: boolean;
  workbenchInitialized: boolean;
  entries: BrowseEntry[];
}

export interface ManagementResult {
  operation: ManagementOperation;
  detail?: RequirementDetail;
  receipt?: ManagementReceipt;
}

export interface RequirementArchivePreview {
  nodeId: string;
  projectId: string;
  title: string;
  revision: number;
  stage: Stage;
  archivedAt: number | null;
  acceptedAt: number | null;
  completion: NonNullable<RequirementDetail["completion"]>;
  sandbox: { status: "none" | "registered" | "missing" | "unknown"; branch?: string };
}

export { ApiClientError };

let activeProjectScope: string | null = null;

export function setApiProjectScope(projectId: string | null): void {
  activeProjectScope = projectId;
}

export function withProjectParam(url: string, explicitProjectId?: string | null): string {
  const pid = explicitProjectId !== undefined ? explicitProjectId : activeProjectScope;
  if (!pid || pid === "default") return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}project=${encodeURIComponent(pid)}`;
}

/** Builds the immutable PNG evidence URL used by thumbnail grids and the lightbox. */
export function screenshotUrl(requirementId: string, shotId: string): string {
  return withProjectParam(
    `/api/requirements/${encodeURIComponent(requirementId)}/screenshots/${encodeURIComponent(shotId)}`,
  );
}

export function requirementAttachmentUrl(requirementId: string, attachmentId: string): string {
  return withProjectParam(
    `/api/requirements/${encodeURIComponent(requirementId)}/attachments/${encodeURIComponent(attachmentId)}`,
  );
}

async function requestForm<T>(url: string, form: FormData): Promise<T> {
  return requestJson<T>(url, { method: "POST", body: form });
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const target = new URL(url, "http://workbench.local");
  const explicitProject = target.searchParams.get("project");
  const projectId = explicitProject === "default" ? null : explicitProject ?? activeProjectScope;
  const method = init?.method ?? "GET";
  const mutation = method !== "GET" && !target.pathname.startsWith("/api/auth/");
  const nodeControl = /^\/api\/hub\/(?:nodes\/[^/]+\/(?:update|admission)|management-operations\/[^/]+\/(?:reconcile|retire))$/.test(target.pathname);
  const finish = mutation && !nodeControl ? queryRefreshQueue.begin(projectId) : undefined;
  try {
    const resp = await fetch(url, {
      ...init,
      headers: { ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...(init?.headers ?? {}) },
    });
    const data = (await resp.json()) as Record<string, unknown>;
    if (!resp.ok) {
      const err = data.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined;
      if (resp.status === 401 && err?.code === "unauthorized" && typeof window !== "undefined") window.dispatchEvent(new Event("wb:unauthorized"));
      if (mutation && /\/(deliver|merge-local|apply-sandbox|github\/pr-sync)$/.test(target.pathname)) {
        const reqId = /\/(REQ-\d+)/.exec(target.pathname)?.[1];
        refreshQueries({ projectId, ...(reqId ? { requirementIds: [reqId] } : {}), areas: ["requirement", "requirements", "sandboxes", "diff", "delivery"] });
      }
      if (err?.code === "revision_conflict") {
        const reqId = /\/(REQ-\d+)/.exec(target.pathname)?.[1];
        const threadId = /\/threads\/([^/]+)/.exec(target.pathname)?.[1];
        refreshQueries({ projectId, ...(reqId ? { requirementIds: [reqId] } : {}), ...(threadId ? { threadIds: [threadId] } : {}), areas: threadId ? ["thread", "threads"] : ["requirement", "requirements"] });
      }
      throw new ApiClientError(err?.code ?? "request_failed", err?.message ?? `HTTP ${resp.status}`, err?.details);
    }
    if (mutation || target.pathname.endsWith("/handoff")) await applyApiMutation(target, method, projectId, data);
    return data as T;
  } finally {
    finish?.();
  }
}

export const api = {
  authStatus: () => requestJson<{ required: boolean; authenticated: boolean }>("/api/auth/status"),
  login: (password: string) =>
    requestJson<{ authenticated: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => requestJson<{ authenticated: boolean }>("/api/auth/logout", { method: "POST" }),
  getHubState: (opts?: { signal?: AbortSignal; stats?: boolean }) =>
    requestJson<HubStateResponse>(
      opts?.stats === false ? "/api/hub/state?stats=0" : "/api/hub/state",
      { signal: opts?.signal },
    ),
  updateNode: ({ nodeId, revision }: { nodeId: string; revision: string }) =>
    requestJson<NodeUpdateStatus>(`/api/hub/nodes/${encodeURIComponent(nodeId)}/update`, { method: "POST", body: JSON.stringify({ revision }) }),
  getNodeDiagnostics: (nodeId: string, signal?: AbortSignal) =>
    requestJson<NodeDiagnostics>(`/api/hub/nodes/${encodeURIComponent(nodeId)}/diagnostics`, { signal }),
  setNodeAdmission: (nodeId: string, input: { paused: boolean; expectedRevision: number; operationId: string }) =>
    requestJson<ManagementResult>(`/api/hub/nodes/${encodeURIComponent(nodeId)}/admission`, { method: "POST", body: JSON.stringify(input) }),
  listManagementOperations: (nodeId?: string, signal?: AbortSignal) =>
    requestJson<{ operations: ManagementOperation[] }>(`/api/hub/management-operations${nodeId ? `?node=${encodeURIComponent(nodeId)}` : ""}`, { signal }),
  reconcileManagementOperation: (operationId: string) =>
    requestJson<ManagementResult>(`/api/hub/management-operations/${encodeURIComponent(operationId)}/reconcile`, { method: "POST" }),
  retireManagementOperation: (operationId: string) =>
    requestJson<{ operation: ManagementOperation }>(`/api/hub/management-operations/${encodeURIComponent(operationId)}/retire`, { method: "POST", body: JSON.stringify({ acknowledgeUnknown: true }) }),
  getRequirementArchivePreview: (projectId: string, id: string, signal?: AbortSignal) =>
    requestJson<RequirementArchivePreview>(`/api/requirements/${encodeURIComponent(id)}/archive-preview?project=${encodeURIComponent(projectId)}`, { signal }),
  setRequirementArchive: (projectId: string, id: string, input: { archived: boolean; expectedRevision: number; operationId: string }) =>
    requestJson<ManagementResult>(`/api/requirements/${encodeURIComponent(id)}/archive?project=${encodeURIComponent(projectId)}`, { method: "POST", body: JSON.stringify(input) }),
  addHubProject: (input: { root: string; name?: string; initPrivacy?: PrivacyMode; activate?: boolean; nodeId?: string }) =>
    requestJson<{ project: HubProjectEntry; activeProjectId: string | null; projects: HubProjectSummary[] }>("/api/hub/projects", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  activateHubProject: (projectId: string) =>
    requestJson<{ project: HubProjectEntry; activeProjectId: string }>(
      `/api/hub/projects/${encodeURIComponent(projectId)}/activate?summary=0`,
      { method: "POST" },
    ),
  updateHubProjectMeta: (body: { projectId: string; pinned: boolean }) =>
    requestJson<{ ok: boolean }>("/api/hub/projects/meta", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  removeHubProject: (projectId: string) =>
    requestJson<{ activeProjectId: string | null; projects: HubProjectSummary[] }>(
      `/api/hub/projects/${encodeURIComponent(projectId)}`,
      { method: "DELETE" },
    ),
  browseFs: (targetPath?: string, nodeId?: string) => {
    const params = new URLSearchParams();
    if (targetPath) params.set("path", targetPath);
    if (nodeId && nodeId !== "local") params.set("node", nodeId);
    const qs = params.toString();
    return requestJson<BrowseResponse>(qs ? `/api/fs/browse?${qs}` : "/api/fs/browse");
  },
  refreshHarnesses: (nodeId?: string) => {
    const qs = nodeId && nodeId !== "local" ? `?node=${encodeURIComponent(nodeId)}` : "";
    return requestJson<{ harnesses: HarnessInfo[] }>(`/api/hub/harnesses/refresh${qs}`, { method: "POST" });
  },
  saveRouting: (routing: RoutingConfig, projectId?: string | null) =>
    requestJson<{ routing: RoutingConfig }>(withProjectParam("/api/project/routing", projectId), {
      method: "PUT",
      body: JSON.stringify(routing),
    }),
  updateHubPreferences: (input: { outputLanguage?: OutputLanguage; giteeAccessToken?: string | null }) =>
    requestJson<{
      outputLanguage: OutputLanguage;
      giteeTokenConfigured?: boolean;
      giteeTokenMasked?: string | null;
    }>("/api/hub/preferences", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  uploadAttachments: (files: File[], scope: "project" | "hub" = "project", projectId?: string | null) => {
    const form = new FormData();
    for (const file of files) form.append("files", file, file.name);
    const endpoint = scope === "hub" ? "/api/uploads?scope=hub" : withProjectParam("/api/uploads", projectId);
    return requestForm<{ attachments: AttachmentMeta[] }>(endpoint, form);
  },
  clearModelCooldown: (harness?: string, model?: string) =>
    requestJson<{ telemetry: TelemetrySummaryResponse }>("/api/hub/telemetry/clear-cooldown", {
      method: "POST",
      body: JSON.stringify({ harness, model }),
    }),
  getHubInsights: (filter: InsightsQueryFilter = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (filter.days !== undefined) qs.set("days", String(filter.days));
    if (filter.projectId) qs.set("projectId", filter.projectId);
    if (filter.nodeId) qs.set("nodeId", filter.nodeId);
    if (filter.quotaPool) qs.set("quotaPool", filter.quotaPool);
    if (filter.harness) qs.set("harness", filter.harness);
    if (filter.action) qs.set("action", filter.action);
    if (filter.billingMode) qs.set("billingMode", filter.billingMode);
    if (filter.status) qs.set("status", filter.status);
    const query = qs.toString();
    return requestJson<InsightsResponse>(query ? `/api/hub/insights?${query}` : "/api/hub/insights", { signal });
  },
  getHubPricing: (signal?: AbortSignal) => requestJson<HubPricingResponse>("/api/hub/insights/pricing", { signal }),
  updateHubPricing: (patch: HubObservabilityConfig) =>
    requestJson<{ observability: HubObservabilityConfig }>("/api/hub/insights/pricing", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  pruneHubRunTraces: (retentionDays?: number) =>
    requestJson<PruneTracesResult>("/api/hub/insights/prune", {
      method: "POST",
      body: JSON.stringify({ ...(retentionDays !== undefined ? { retentionDays } : {}) }),
    }),
  reloadWebBundle: () => requestJson<{ ok: boolean; reloaded: boolean }>("/api/hub/reload-web", { method: "POST" }),

  getProject: (projectId: string | null, signal?: AbortSignal) => requestJson<ProjectInfoResponse>(withProjectParam("/api/project", projectId), { signal }),
  initProject: (input: { name?: string; privacyMode: PrivacyMode; outputLanguage?: OutputLanguage }, projectId?: string | null) =>
    requestJson<{ initialized: boolean; project: ProjectMetadata }>(withProjectParam("/api/project/init", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateProjectSettings: (input: {
    name?: string;
    outputLanguage?: OutputLanguage | "inherit" | null;
    routing?: RoutingConfig | null;
    github?: ProjectGitHubConfig | null;
    gitee?: ProjectGiteeConfig | null;
    verification?: ProjectVerificationConfig | null;
    worktree?: ProjectWorktreeConfig | null;
  }, projectId?: string | null) =>
    requestJson<{ project: ProjectMetadata }>(withProjectParam("/api/project/settings", projectId), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  getGitHubStatus: (projectId: string | null, signal?: AbortSignal) =>
    requestJson<GitHubEnvironmentStatus>(withProjectParam("/api/github/status", projectId), { signal }),
  getGiteeStatus: (projectId: string | null, signal?: AbortSignal) =>
    requestJson<GiteeEnvironmentStatus>(withProjectParam("/api/gitee/status", projectId), { signal }),
  listGiteeIssues: (projectId: string | null, params?: {
    filter?: GiteeIssueFilter;
    state?: "active" | "open" | "progressing" | "closed" | "all";
    q?: string;
    enterprise?: string;
  }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params?.filter) qs.set("filter", params.filter);
    if (params?.state) qs.set("state", params.state);
    if (params?.q?.trim()) qs.set("q", params.q.trim());
    if (params?.enterprise?.trim()) qs.set("enterprise", params.enterprise.trim());
    const suffix = qs.toString();
    return requestJson<{ account: string; enterprise: string | null; items: GiteeIssueListItem[] }>(
      withProjectParam(suffix ? `/api/gitee/issues?${suffix}` : "/api/gitee/issues", projectId), { signal },
    );
  },
  getProjectSandboxes: (projectId: string | null, fetchRemote = false, signal?: AbortSignal) =>
    requestJson<ProjectSandboxesResponse>(
      withProjectParam(fetchRemote ? "/api/project/sandboxes?fetch=1" : "/api/project/sandboxes", projectId), { signal },
    ),
  createRequirementSandbox: (
    id: string,
    input?: { branchPrefix?: "rsi" | "feat"; branchName?: string; stackedOnReqId?: string }, projectId?: string | null
  ) =>
    requestJson<{ sandbox: SandboxRecord; detail: RequirementDetail; summary?: RequirementSummary; sandboxDrift?: SandboxDriftInfo | null }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/sandbox`, projectId),
      { method: "POST", body: JSON.stringify(input ?? {}) },
    ),
  retryOrIgnoreSandboxSetup: (id: string, action: "retry" | "ignore", projectId?: string | null) =>
    requestJson<{ sandbox: SandboxRecord; detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/sandbox/setup`, projectId),
      { method: "POST", body: JSON.stringify({ action }) },
    ),
  getRequirementPreview: (projectId: string | null, id: string, signal?: AbortSignal) =>
    requestJson<SandboxPreviewResponse>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/preview`, projectId),
      { signal },
    ),
  startRequirementPreview: (id: string, projectId?: string | null) =>
    requestJson<SandboxPreviewResponse>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/preview/start`, projectId),
      { method: "POST", body: JSON.stringify({}) },
    ),
  touchRequirementPreview: (id: string, projectId?: string | null) =>
    requestJson<SandboxPreviewResponse & { touched: boolean }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/preview/touch`, projectId),
      { method: "POST", body: JSON.stringify({}) },
    ),
  stopRequirementPreview: (id: string, projectId?: string | null) =>
    requestJson<SandboxPreviewResponse & { stopped: boolean }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/preview/stop`, projectId),
      { method: "POST", body: JSON.stringify({}) },
    ),
  syncSandboxBase: (id: string, input?: { fetchRemote?: boolean }, projectId?: string | null) =>
    requestJson<{
      synced: boolean;
      upToDate: boolean;
      reopenedForReverify?: boolean;
      conflictFiles: string[];
      drift: SandboxDriftInfo;
      detail: RequirementDetail; summary?: RequirementSummary;
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/sync-base`, projectId), {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  applySandbox: (id: string, projectId?: string | null) =>
    requestJson<{
      appliedFiles: string[];
      deletedFiles: string[];
      touchesWeb: boolean;
      touchesBackend: boolean;
      webReloaded: boolean;
      webBundleRebuilt?: boolean;
      restartRecommended: boolean;
      cascadeResults?: CascadeSyncItemResult[];
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/apply-sandbox`, projectId), {
      method: "POST",
    }),
  syncResolveSandbox: (
    id: string,
    input: {
      approveFirst?: boolean;
      expectedRevision?: number;
      harness?: string;
      model?: string;
      reasoningEffort?: ModelTarget["reasoningEffort"];
      message?: string;
    }, projectId?: string | null
  ) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      run?: AgentRunRecord;
      target?: ModelTarget;
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/sync-resolve`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listRequirements: (projectId: string | null, scope: RequirementScope, signal?: AbortSignal) =>
    requestJson<{ items: RequirementSummary[]; codeSnapshotHash: string | null }>(
      scope === "archived" ? `/api/requirements?scope=archived&project=${encodeURIComponent(projectId ?? "default")}` : withProjectParam(`/api/requirements?scope=${encodeURIComponent(scope)}`, projectId), { signal },
    ),
  createRequirement: (input: {
    goal: string;
    title?: string;
    parentId?: string;
    kind?: RequirementKind;
    tier?: RequirementTier;
    startImmediately?: boolean;
    createGitHubIssue?: boolean;
    createSandbox?: boolean;
    stackedOnReqId?: string;
    attachmentIds?: string[];
  }, projectId?: string | null) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      sandbox?: SandboxRecord | null;
      githubWarning?: string;
      githubWarningRef?: StructuredMessageRef;
    }>(
      withProjectParam("/api/requirements", projectId),
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),
  spawnSubRequirements: (
    id: string,
    input?: { items?: Array<{ title: string; goal?: string; track?: Track }>; track?: Track }, projectId?: string | null
  ) =>
    requestJson<{ parent: RequirementDetail; created: RequirementDetail[] }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/spawn`, projectId),
      { method: "POST", body: JSON.stringify(input ?? {}) },
    ),
  importGitHubIssue: (input: {
    issueRef?: string;
    provider?: GitRemoteProvider;
    giteeIssue?: GiteeIssueItem;
    enterprise?: string;
  }, projectId?: string | null) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      alreadyExisted: boolean;
      issue: ImportedGitHubIssue | GiteeIssueItem;
      provider?: GitRemoteProvider;
    }>(withProjectParam("/api/requirements/import-issue", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getRequirement: (projectId: string | null, id: string, signal?: AbortSignal) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      codeSnapshotHash?: string | null;
      sandbox?: SandboxRecord | null;
      sandboxDrift?: SandboxDriftInfo | null;
    }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}`, projectId), { signal },
    ),
  getDiff: (projectId: string | null, id: string, options: { live?: boolean } = {}, signal?: AbortSignal) =>
    requestJson<RequirementDiffView & { changes: GitObservation | null }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/diff${options.live ? "?live=1" : ""}`, projectId), { signal },
    ),
  getDesignHistory: (id: string, version: number, projectId?: string | null) =>
    requestJson<{ version: number; markdown: string }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/history/${version}`, projectId),
    ),
  addRequirementAttachments: (id: string, input: { attachmentIds: string[]; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/attachments`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  deleteRequirementAttachment: (id: string, attachmentId: string, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(
        `/api/requirements/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`, projectId
      ),
      { method: "DELETE" },
    ),
  getEvidence: (id: string, verificationId: string, projectId?: string | null) =>
    requestJson<{ record: VerificationRecord; log: string }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/evidence/${encodeURIComponent(verificationId)}`, projectId),
    ),
  captureScreenshots: (id: string, label?: string, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; screenshotCapture: ScreenshotCaptureResult }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/screenshots/capture`, projectId),
      { method: "POST", body: JSON.stringify({ ...(label?.trim() ? { label: label.trim() } : {}) }) },
    ),
  attachScenarioScreenshots: (
    id: string,
    shots: Array<{
      dataBase64: string;
      label: string;
      description?: string;
      phase?: ScreenshotPhase;
      viewport?: string;
      theme?: "light" | "dark";
      urlPath?: string;
      criterionIds?: string[];
    }>, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; screenshotCapture: ScreenshotCaptureResult }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/screenshots/attach`, projectId),
      { method: "POST", body: JSON.stringify({ shots }) },
    ),
  getHandoff: (id: string, projectId?: string | null) =>
    requestJson<{ markdown: string; detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/handoff`, projectId),
    ),
  updateSpec: (
    id: string,
    input: { title?: string; specMarkdown?: string; criteria?: CriterionInput[]; expectedRevision?: number }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/spec`, projectId), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  updateDesign: (id: string, input: { designMarkdown: string; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/design`, projectId), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  setRequirementTier: (
    id: string,
    input: { tier: RequirementTier; expectedRevision?: number; reason?: string; dispatchFix?: boolean }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; run?: AgentRunRecord; target?: ModelTarget }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/tier`, projectId),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  addDiscussion: (
    id: string,
    input: {
      mode: "ask" | "refine";
      kind?: DiscussionEntry["kind"];
      anchor?: string;
      message: string;
      resolved?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; entry: DiscussionEntry }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/discussions`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  resolveDiscussions: (id: string, input: { ids?: string[]; resolved?: boolean; adopted?: boolean }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/discussions/resolve`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  deleteDiscussion: (id: string, discId: string, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/discussions/${encodeURIComponent(discId)}`, projectId),
      { method: "DELETE" },
    ),
  startAgentRun: (
    id: string,
    input: {
      action: AgentAction;
      harness?: string;
      model?: string;
      reasoningEffort?: ModelTarget["reasoningEffort"];
      message?: string;
      anchor?: string;
      anchorIds?: string[];
      adoptDiscussionId?: string;
      mode?: "ask" | "refine";
      useFallback?: boolean;
      forceFreshSession?: boolean;
      resolveConflict?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{ run: AgentRunRecord; detail: RequirementDetail; summary?: RequirementSummary; target: ModelTarget }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/run`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  cancelAgentRun: (id: string, runId: string, projectId?: string | null) =>
    requestJson<{ cancelled: boolean; runId: string }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/cancel`, projectId),
      { method: "POST" },
    ),
  listRequirementRuns: (projectId: string | null, id: string, signal?: AbortSignal) =>
    requestJson<{ runs: AgentRunRecord[] }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/runs`, projectId), { signal },
    ),
  getAgentRunTrace: (id: string, runId: string, afterSeq = 0, limit = 2000, projectId?: string | null) =>
    requestJson<RunTraceResponse>(
      withProjectParam(
        `/api/requirements/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/trace?afterSeq=${afterSeq}&limit=${limit}`, projectId
      ),
    ),
  getAgentRunContext: (projectId: string | null, id: string, runId: string, signal?: AbortSignal) =>
    requestJson<RunContextResponse>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/context`, projectId), { signal },
    ),
  pruneProjectRunTraces: (retentionDays?: number, projectId?: string | null) =>
    requestJson<{ result: PruneTracesResult }>(withProjectParam("/api/project/runs/prune", projectId), {
      method: "POST",
      body: JSON.stringify({ ...(retentionDays !== undefined ? { retentionDays } : {}) }),
    }),
  getAgentRunLog: (id: string, runId: string, projectId?: string | null) =>
    requestJson<{ record: AgentRunRecord; log: string }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, projectId),
    ),
  approve: (
    id: string,
    input: {
      expectedRevision?: number;
      note?: string;
      createSandbox?: boolean;
      stackedOnReqId?: string;
      resetSandbox?: boolean;
      decisionSelections?: Array<{ id: string; selectedOptionId?: string | null; customAnswer?: string | null }>;
      /** 批准后立即在服务端启动实施运行，避免依赖浏览器第二次 /run 请求。 */
      autoImplement?: boolean;
      /** 批准并实施时沿用用户选择的运行目标，避免退化为默认路由。 */
      harness?: string;
      model?: string;
      reasoningEffort?: ModelTarget["reasoningEffort"];
    }, projectId?: string | null
  ) =>
    requestJson<{
      detail: RequirementDetail;
      summary?: RequirementSummary;
      sandbox?: SandboxRecord;
      run?: AgentRunRecord;
      target?: ModelTarget;
      dispatchError?: { code: "node_paused" };
    }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/approve`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  setManualCheck: (
    id: string,
    input: { criterionId: string; checked: boolean; note?: string; expectedRevision?: number }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/manual-check`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  saveDecisions: (
    id: string,
    input: {
      selections: Array<{ id: string; selectedOptionId?: string | null; customAnswer?: string | null }>;
      expectedRevision?: number;
    }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/decisions`, projectId),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  reviseDecisions: (
    id: string,
    input: {
      selections?: Array<{ id: string; selectedOptionId?: string | null; customAnswer?: string | null }>;
      note?: string;
      expectedRevision?: number;
      dispatchAgent?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      feedback: string;
      unresolvedAnnotationIds: string[];
      run?: AgentRunRecord;
      target?: ModelTarget;
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/decisions/revise`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  revisePlan: (id: string, input: { reason: string; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/revise-plan`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  mergeSandboxLocal: (
    id: string,
    input: { commitMessage?: string; note?: string; expectedRevision?: number }, projectId?: string | null
  ) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      delivery: DeliveryRecord;
      squashedCount: number;
      touchesWeb: boolean;
      touchesBackend: boolean;
      webReloaded: boolean;
      webBundleRebuilt?: boolean;
      restartRecommended: boolean;
      cascadeResults?: CascadeSyncItemResult[];
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/merge-local`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reconcileRequirementDelivery: (id: string, input: { expectedRevision?: number } = {}, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/delivery/reconcile`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  discardSandbox: (id: string, projectId?: string | null) =>
    requestJson<{ discarded: boolean; branch: string | null; detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/sandbox`, projectId),
      { method: "DELETE" },
    ),
  fastTrack: (id: string, input: { expectedRevision?: number; note?: string }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/fast-track`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  requestChanges: (
    id: string,
    input: { feedback: string; expectedRevision?: number }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/request-changes`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  appendBugCriteria: (id: string, input: { criteria: CriterionInput[]; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/bug-criteria`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  reportBugPause: (id: string, input: { reason: string }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/bug-pause`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  triggerDesignReview: (id: string, input?: { harness?: string; model?: string }, projectId?: string | null) =>
    requestJson<{ run: AgentRunRecord; detail: RequirementDetail; summary?: RequirementSummary; target: ModelTarget }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/design-review`, projectId),
      { method: "POST", body: JSON.stringify(input ?? {}) },
    ),
  verify: (
    id: string,
    input: { command?: string; criterionIds?: string[]; all?: boolean; timeoutMs?: number }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; runs: VerificationRecord[] }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/verify`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  accept: (
    id: string,
    input: {
      expectedRevision?: number;
      note?: string;
      overrideReason?: string;
      acceptedRisks?: string[];
    }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail; summary?: RequirementSummary; githubSyncWarning?: string; githubSyncWarningRef?: StructuredMessageRef }>(
      withProjectParam(`/api/requirements/${encodeURIComponent(id)}/accept`, projectId),
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),
  getDelivery: (projectId: string | null, id: string, signal?: AbortSignal) =>
    requestJson<DeliveryPreview>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/delivery`, projectId), { signal }),
  deliver: (
    id: string,
    input: {
      files: string[];
      commitMessage: string;
      expectedRevision?: number;
      note?: string;
      createPr?: boolean;
      branchName?: string;
      baseBranch?: string;
      prTitle?: string;
      prBody?: string;
      forceWithLease?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      delivery: DeliveryRecord;
      pr?: RequirementGitHubPrLink;
      githubSyncWarning?: string;
      githubSyncWarningRef?: StructuredMessageRef;
      webReloaded: boolean;
      webBundleRebuilt?: boolean;
      restartRecommended: boolean;
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/deliver`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  linkRequirementIssue: (
    id: string,
    input?: { issueRef?: string; provider?: GitRemoteProvider; title?: string; body?: string }, projectId?: string | null
  ) =>
    requestJson<{ detail: RequirementDetail }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/github/issue`, projectId), {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  syncRequirementIssue: (id: string, input?: { comment?: string; state?: "open" | "closed" }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/github/sync-issue`, projectId), {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  syncRequirementPr: (id: string, input?: { forceCleanup?: boolean }, projectId?: string | null) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      pr: RequirementGitHubPrLink;
      cleanedSandbox: boolean;
      mainUpdated: boolean;
      mainSyncReason: string | null;
      mainSyncReasonRef?: StructuredMessageRef | null;
      webReloaded?: boolean;
      webBundleRebuilt?: boolean;
      restartRecommended?: boolean;
      cascadeResults?: CascadeSyncItemResult[];
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/github/pr-sync`, projectId), {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  cancel: (id: string, input: { reason: string; expectedRevision?: number; discardSandbox?: boolean }, projectId?: string | null) =>
    requestJson<{
      detail: RequirementDetail; summary?: RequirementSummary;
      sandboxCleanup?: {
        cleaned: boolean;
        retained: boolean;
        aheadCount: number;
        dirtyFiles: string[];
        branch: string | null;
      };
    }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/cancel`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reopen: (id: string, input: { reason: string; preserveApproval?: boolean; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ detail: RequirementDetail }>(withProjectParam(`/api/requirements/${encodeURIComponent(id)}/reopen`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listThreads: (projectId: string | null, includeArchived = false, signal?: AbortSignal) =>
    requestJson<{ threads: ThreadSummary[] }>(
      withProjectParam(`/api/project/threads${includeArchived ? "?includeArchived=1" : ""}`, projectId), { signal },
    ),
  createThread: (input: { title?: string } = {}, projectId?: string | null) =>
    requestJson<{ thread: ProjectThread }>(withProjectParam("/api/project/threads", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getThread: (projectId: string | null, threadId: string, signal?: AbortSignal) =>
    requestJson<{ thread: ProjectThread }>(
      withProjectParam(`/api/project/threads/${encodeURIComponent(threadId)}`, projectId), { signal },
    ),
  updateThread: (threadId: string, input: { title?: string; archived?: boolean; expectedRevision?: number }, projectId?: string | null) =>
    requestJson<{ thread: ProjectThread }>(
      withProjectParam(`/api/project/threads/${encodeURIComponent(threadId)}`, projectId),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  deleteThread: (threadId: string, projectId?: string | null) =>
    requestJson<{ ok: boolean; threadId: string }>(
      withProjectParam(`/api/project/threads/${encodeURIComponent(threadId)}`, projectId),
      { method: "DELETE" },
    ),
  sendThreadMessage: (
    threadId: string,
    input: {
      message: string;
      focusedReqId?: string;
      anchor?: string;
      harness?: string;
      model?: string;
      reasoningEffort?: ModelTarget["reasoningEffort"];
      forceFreshSession?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{ run: AgentRunRecord; thread: ProjectThread; target: ModelTarget }>(
      withProjectParam(`/api/project/threads/${encodeURIComponent(threadId)}/messages`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  applyThreadAction: (
    threadId: string,
    actionId: string,
    input: {
      messageId: string;
      payload?: ThreadActionPayload;
      startDesign?: boolean;
      confirmInvalidateApproval?: boolean;
    }, projectId?: string | null
  ) =>
    requestJson<{
      thread: ProjectThread;
      action: ThreadActionProposal;
      requirement?: RequirementDetail;
      designRun?: AgentRunRecord;
      designStartError?: string;
      designStartErrorCode?: string;
    }>(
      withProjectParam(
        `/api/project/threads/${encodeURIComponent(threadId)}/actions/${encodeURIComponent(actionId)}/apply`, projectId
      ),
      { method: "POST", body: JSON.stringify(input) },
    ),
  applyThreadActionsBatch: (
    threadId: string,
    input: {
      messageId: string;
      items: Array<{
        actionId: string;
        payload?: ThreadActionPayload;
        startDesign?: boolean;
        confirmInvalidateApproval?: boolean;
      }>;
    }, projectId?: string | null
  ) =>
    requestJson<{
      thread: ProjectThread;
      results: Array<{
        actionId: string;
        ok: boolean;
        action?: ThreadActionProposal;
        requirement?: RequirementDetail;
        designRun?: AgentRunRecord;
        designStartError?: string;
        designStartErrorCode?: string;
        error?: { code: string; message: string; details?: Record<string, unknown> };
      }>;
    }>(withProjectParam(`/api/project/threads/${encodeURIComponent(threadId)}/actions/apply-batch`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  dismissThreadAction: (threadId: string, actionId: string, input: { messageId: string }, projectId?: string | null) =>
    requestJson<{ thread: ProjectThread }>(
      withProjectParam(
        `/api/project/threads/${encodeURIComponent(threadId)}/actions/${encodeURIComponent(actionId)}/dismiss`, projectId
      ),
      { method: "POST", body: JSON.stringify(input) },
    ),
  cancelThreadRun: (threadId: string, runId: string, projectId?: string | null) =>
    requestJson<{ cancelled: boolean; runId: string }>(
      withProjectParam(
        `/api/project/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/cancel`, projectId
      ),
      { method: "POST" },
    ),
  getThreadRunTrace: (threadId: string, runId: string, afterSeq = 0, limit = 2000, projectId?: string | null) =>
    requestJson<RunTraceResponse>(
      withProjectParam(
        `/api/project/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/trace?afterSeq=${afterSeq}&limit=${limit}`, projectId
      ),
    ),
};

export function connectUiWebSocket(
  onEvent: (event: Record<string, unknown>) => void,
  options?: {
    onReconnect?: () => void;
    onDisconnected?: () => void;
    onConnected?: (info: { reconnected: boolean }) => void;
  },
): () => void {
  let closed = false;
  let hasOpenedOnce = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?role=ui`);
    ws.addEventListener("open", () => {
      // 首次连接也可能落在初始快照与事件之间；两种连接都通知上层补拉权威运行快照。
      const reconnected = hasOpenedOnce;
      hasOpenedOnce = true;
      options?.onConnected?.({ reconnected });
      if (reconnected) {
        options?.onReconnect?.();
      }
    });
    ws.addEventListener("message", (ev) => {
      try {
        onEvent(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames.
      }
    });
    ws.addEventListener("close", () => {
      options?.onDisconnected?.();
      if (!closed) {
        retryTimer = setTimeout(connect, 1500);
      }
    });
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}
