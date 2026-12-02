import {
  HARNESS_IDS,
  REASONING_EFFORTS,
  ROUTING_ROLES,
  type AgentRunRecord,
  type ManagementReceipt,
  type HarnessId,
  type ModelTarget,
  type OutputLanguage,
  type ReasoningEffort,
  type RoleRouteRule,
  type RoutingConfig,
  type RoutingRole,
  type RunBillingMode,
} from "../core/types.ts";

export {
  HARNESS_IDS,
  REASONING_EFFORTS,
  ROUTING_ROLES,
  type HarnessId,
  type ModelTarget,
  type ReasoningEffort,
  type RoleRouteRule,
  type RoutingConfig,
  type RoutingRole,
};

export interface DiscoveredModel {
  id: string;
  label?: string;
  provider?: string;
  tier: "sota" | "balanced" | "fast" | "review";
  source: "detected" | "builtin";
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  /** Optional capability metadata enriched from local caches (models.db / models_cache.json) */
  intelligence?: number;
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  isFree?: boolean;
  isLegacy?: boolean;
  priority?: number;
  /** True when the model's effort is fixed/locked (e.g. single-effort variant) */
  effortLocked?: boolean;
  /** For aggregated family models (e.g. agy), maps reasoningEffort -> underlying CLI variant ID */
  effortVariants?: Partial<Record<ReasoningEffort, string>>;
}

export interface HarnessInfo {
  id: HarnessId;
  label: string;
  subscription: string;
  installed: boolean;
  executable: string | null;
  models: DiscoveredModel[];
  defaultModel: string | null;
  detectedAt: number;
  note?: string;
}

export interface HubProjectEntry {
  id: string;
  name: string;
  root: string;
  /** 所属节点 ID；省略或 "local" 表示当前 Hub 本机项目 */
  nodeId?: string;
  /** 所属节点显示名称缓存，便于节点离线时在侧边栏展示 */
  nodeName?: string;
  addedAt: number;
  lastOpenedAt: number;
  /** 是否在侧边栏项目列表中置顶/收藏 */
  pinned?: boolean;
}

export interface NodeUpdateStatus {
  revision: string;
  phase: "running" | "succeeded" | "failed";
  message?: string;
}

export const NODE_CAPABILITIES = ["node.diagnostics.v1", "node.admission.v1", "requirement.archive.v1"] as const;
export type NodeCapability = typeof NODE_CAPABILITIES[number];

export function filterNodeCapabilities(value: unknown): NodeCapability[] {
  return Array.isArray(value)
    ? NODE_CAPABILITIES.filter((capability) => value.includes(capability))
    : [];
}

export interface NodeAdmissionState {
  paused: boolean;
  revision: number;
  changedAt: number | null;
  lastReceipt: ManagementReceipt | null;
}

export type NodeAdmission = NodeAdmissionState;

export interface NodeDiagnostics {
  observedAt: number;
  sourceRevision: string | null;
  uptimeSeconds: number;
  admission: NodeAdmissionState | null;
  admissionError: "corrupt_record" | null;
  activeRunCount: number;
  inFlightProjectRequests: number;
  updatePhase: string | null;
  updateBlocksWork: boolean;
}

export interface ManagementOperation {
  operationId: string;
  nodeId: string;
  projectId?: string;
  /** Canonical-root digest binding the standalone `default` alias to its repository. */
  repositoryId?: string;
  requirementId?: string;
  action: ManagementReceipt["action"];
  expectedRevision: number;
  requestedAt: number;
  finishedAt?: number;
  status: "submitted" | "succeeded" | "rejected" | "unknown" | "retired";
  errorCode?: string;
  receipt?: ManagementReceipt;
}

export interface RemoteNodeInfo {
  nodeId: string;
  name: string;
  isLocal: boolean;
  hostname: string;
  platform: string;
  connected: boolean;
  connectedAt: number | null;
  lastSeenAt: number | null;
  harnesses: HarnessInfo[];
  activeRuns: Array<AgentRunRecord & { requirementId: string; threadId?: string; root?: string; projectId?: string }>;
  workbenchVersion?: string;
  revision?: string;
  updateEnabled?: boolean;
  update?: NodeUpdateStatus;
  capabilities?: NodeCapability[];
  /** Only a valid hello on the current socket authorizes management actions. */
  managementReady?: boolean;
}

export interface ModelPriceOverride {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  contextWindow?: number;
}

export interface HubObservabilityConfig {
  traceRetentionDays?: number;
  billingOverrides?: Record<string, RunBillingMode>;
  pricingOverrides?: Record<string, ModelPriceOverride>;
}

export interface HubConfig {
  schemaVersion: 1;
  activeProjectId: string | null;
  projects: HubProjectEntry[];
  outputLanguage?: OutputLanguage;
  giteeAccessToken?: string;
  observability?: HubObservabilityConfig;
}

export interface DaemonInfo {
  pid: number;
  port: number;
  hostname: string;
  url: string;
  startedAt: number;
  version: string;
  /** True when launched by systemd/launchd user service; unmanaged stopDaemon must not terminate it. */
  managedService?: boolean;
}

export interface BrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isGitRepo: boolean;
  workbenchInitialized: boolean;
}
