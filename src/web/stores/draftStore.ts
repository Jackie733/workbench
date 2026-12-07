import { create } from "zustand";
import { AGENT_ACTIONS, type AgentAction, type AttachmentMeta } from "../../core/types.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../hub/types.ts";
import { readStorageItem, writeStorageItem } from "../i18n.ts";
import type { CriterionDraft } from "../state.ts";

export interface RunnerOverride {
  key: string;
  effort: ReasoningEffort | "";
}

export type ComposerIntent =
  | { kind: "request_changes"; reqId: string; dispatchAgent: boolean }
  | { kind: "revise_plan"; reqId: string; dispatchAgent: boolean };

export const LEAD_RUNNER_ACTIONS: readonly AgentAction[] = ["ask", "design", "implement", "fix"];

/**
 * 按角色解析模型覆盖：
 * - `review` 属于独立异构审查角色，绝不继承主程覆盖；
 * - 其余主程动作（ask / design / implement / fix）共享统一的主程会话模型覆盖，保证所选即所跑。
 */
export function resolveRunnerOverride(
  overrides: Partial<Record<AgentAction, RunnerOverride>>,
  action: AgentAction,
): RunnerOverride | undefined {
  if (action === "review") return overrides.review;
  const direct = overrides[action];
  if (direct && (direct.key || direct.effort)) return direct;
  for (const candidate of ["implement", "design", "fix", "ask"] as const) {
    const found = overrides[candidate];
    if (found && (found.key || found.effort)) return found;
  }
  return undefined;
}

const RUNNER_OVERRIDES_KEY_PREFIX = "wb-runner-overrides::";
const VALID_ACTIONS = new Set<string>(AGENT_ACTIONS);
const VALID_EFFORTS = new Set<string>(REASONING_EFFORTS);

function runnerOverridesStorageKey(projectId: string | null): string {
  return `${RUNNER_OVERRIDES_KEY_PREFIX}${projectId && projectId.trim() ? projectId.trim() : "default"}`;
}

function loadRunnerOverrides(projectId: string | null): Partial<Record<AgentAction, RunnerOverride>> {
  const raw = readStorageItem(runnerOverridesStorageKey(projectId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Partial<Record<AgentAction, RunnerOverride>> = {};
    for (const [action, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!VALID_ACTIONS.has(action) || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const key = typeof obj.key === "string" ? obj.key.trim() : "";
      const effort =
        typeof obj.effort === "string" && (obj.effort === "" || VALID_EFFORTS.has(obj.effort))
          ? (obj.effort as ReasoningEffort | "")
          : "";
      if (key || effort) {
        out[action as AgentAction] = { key, effort };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistRunnerOverrides(
  projectId: string | null,
  overrides: Partial<Record<AgentAction, RunnerOverride>>,
): void {
  const clean: Partial<Record<AgentAction, RunnerOverride>> = {};
  for (const [action, value] of Object.entries(overrides) as Array<[AgentAction, RunnerOverride | undefined]>) {
    if (!value) continue;
    if (value.key || value.effort) clean[action] = value;
  }
  writeStorageItem(runnerOverridesStorageKey(projectId), JSON.stringify(clean));
}

export interface DraftStoreState {
  projectScopeId: string | null;
  /** Per-action runner overrides persisted per project so workspace picks survive reloads and restarts. */
  runnerOverrides: Partial<Record<AgentAction, RunnerOverride>>;
  selectedRunnerKey: string;
  selectedEffort: ReasoningEffort | "";

  editingSpec: boolean;
  specDraftTitle: string;
  specDraftBody: string;
  specDraftCriteria: CriterionDraft[];

  editingDesign: boolean;
  designDraftBody: string;

  consoleSteerDraftByReq: Record<string, string>;
  discussDraftByReq: Record<string, string>;
  discussAnchorByReq: Record<string, string | null>;
  discussFreshSessionByReq: Record<string, boolean>;
  threadDraftByProject: Record<string, string>;
  threadAnchorByProject: Record<string, { reqId?: string; anchor: string } | null>;
  threadAttachmentsByProject: Record<string, AttachmentMeta[]>;
  composerIntent: ComposerIntent | null;

  setProjectScope: (projectId: string | null) => void;
  setSelectedRunnerKey: (key: string, action?: AgentAction) => void;
  setSelectedEffort: (effort: ReasoningEffort | "", action?: AgentAction) => void;
  clearRunnerOverrides: (action?: AgentAction) => void;
  setComposerIntent: (intent: ComposerIntent | null) => void;
  startEditSpec: (title: string, body: string, criteria: CriterionDraft[]) => void;
  cancelEditSpec: () => void;
  setSpecDraftTitle: (title: string) => void;
  setSpecDraftBody: (body: string) => void;
  setSpecDraftCriteria: (criteria: CriterionDraft[] | ((prev: CriterionDraft[]) => CriterionDraft[])) => void;

  startEditDesign: (body: string) => void;
  cancelEditDesign: () => void;
  setDesignDraftBody: (body: string) => void;

  setConsoleSteerDraft: (reqId: string, draft: string) => void;
  setDiscussDraft: (reqId: string, draft: string) => void;
  setDiscussAnchor: (reqId: string, anchor: string | null) => void;
  setDiscussFreshSession: (reqId: string, fresh: boolean) => void;
  setThreadDraft: (projectId: string | null, draft: string) => void;
  setThreadAnchor: (projectId: string | null, anchor: { reqId?: string; anchor: string } | null) => void;
  setThreadAttachments: (
    projectId: string | null,
    next: AttachmentMeta[] | ((prev: AttachmentMeta[]) => AttachmentMeta[]),
  ) => void;
}

export const useDraftStore = create<DraftStoreState>((set) => ({
  projectScopeId: null,
  runnerOverrides: loadRunnerOverrides(null),
  selectedRunnerKey: "",
  selectedEffort: "",

  editingSpec: false,
  specDraftTitle: "",
  specDraftBody: "",
  specDraftCriteria: [],

  editingDesign: false,
  designDraftBody: "",

  consoleSteerDraftByReq: {},
  discussDraftByReq: {},
  discussAnchorByReq: {},
  discussFreshSessionByReq: {},
  threadDraftByProject: {},
  threadAnchorByProject: {},
  threadAttachmentsByProject: {},
  composerIntent: null,

  setProjectScope: (projectScopeId) =>
    set((s) => {
      if (s.projectScopeId === projectScopeId) return s;
      return {
        projectScopeId,
        runnerOverrides: loadRunnerOverrides(projectScopeId),
        selectedRunnerKey: "",
        selectedEffort: "",
        composerIntent: null,
        consoleSteerDraftByReq: {},
        discussDraftByReq: {},
        discussAnchorByReq: {},
        discussFreshSessionByReq: {},
      };
    }),
  setSelectedRunnerKey: (selectedRunnerKey, action) =>
    set((s) => {
      if (!action) return { selectedRunnerKey };
      const targetActions: readonly AgentAction[] =
        action === "review" ? ["review"] : LEAD_RUNNER_ACTIONS;
      const nextOverrides: Partial<Record<AgentAction, RunnerOverride>> = {
        ...s.runnerOverrides,
      };
      for (const act of targetActions) {
        if (!selectedRunnerKey) {
          delete nextOverrides[act];
        } else {
          nextOverrides[act] = { key: selectedRunnerKey, effort: "" };
        }
      }
      persistRunnerOverrides(s.projectScopeId, nextOverrides);
      return {
        ...(action !== "review" ? { selectedRunnerKey, selectedEffort: "" as const } : {}),
        runnerOverrides: nextOverrides,
      };
    }),
  setSelectedEffort: (selectedEffort, action) =>
    set((s) => {
      if (!action) return { selectedEffort };
      const targetActions: readonly AgentAction[] =
        action === "review" ? ["review"] : LEAD_RUNNER_ACTIONS;
      const existingKey = resolveRunnerOverride(s.runnerOverrides, action)?.key ?? "";
      const nextOverrides: Partial<Record<AgentAction, RunnerOverride>> = {
        ...s.runnerOverrides,
      };
      for (const act of targetActions) {
        if (!existingKey && !selectedEffort) {
          delete nextOverrides[act];
        } else {
          nextOverrides[act] = { key: existingKey, effort: selectedEffort };
        }
      }
      persistRunnerOverrides(s.projectScopeId, nextOverrides);
      return {
        ...(action !== "review" ? { selectedEffort } : {}),
        runnerOverrides: nextOverrides,
      };
    }),
  clearRunnerOverrides: (action) =>
    set((s) => {
      if (action) {
        const targetActions: readonly AgentAction[] =
          action === "review" ? ["review"] : LEAD_RUNNER_ACTIONS;
        const nextOverrides = { ...s.runnerOverrides };
        for (const act of targetActions) {
          delete nextOverrides[act];
        }
        persistRunnerOverrides(s.projectScopeId, nextOverrides);
        return {
          ...(action !== "review" ? { selectedRunnerKey: "", selectedEffort: "" as const } : {}),
          runnerOverrides: nextOverrides,
        };
      }
      persistRunnerOverrides(s.projectScopeId, {});
      return { runnerOverrides: {}, selectedRunnerKey: "", selectedEffort: "" };
    }),
  setComposerIntent: (composerIntent) => set({ composerIntent }),

  startEditSpec: (specDraftTitle, specDraftBody, specDraftCriteria) =>
    set({ editingSpec: true, specDraftTitle, specDraftBody, specDraftCriteria }),
  cancelEditSpec: () => set({ editingSpec: false }),
  setSpecDraftTitle: (specDraftTitle) => set({ specDraftTitle }),
  setSpecDraftBody: (specDraftBody) => set({ specDraftBody }),
  setSpecDraftCriteria: (fnOrArr) =>
    set((s) => ({
      specDraftCriteria: typeof fnOrArr === "function" ? fnOrArr(s.specDraftCriteria) : fnOrArr,
    })),

  startEditDesign: (designDraftBody) => set({ editingDesign: true, designDraftBody }),
  cancelEditDesign: () => set({ editingDesign: false }),
  setDesignDraftBody: (designDraftBody) => set({ designDraftBody }),

  setConsoleSteerDraft: (reqId, draft) =>
    set((s) => ({
      consoleSteerDraftByReq: { ...s.consoleSteerDraftByReq, [reqId]: draft },
    })),
  setDiscussDraft: (reqId, draft) =>
    set((s) => ({
      discussDraftByReq: { ...s.discussDraftByReq, [reqId]: draft },
    })),
  setDiscussAnchor: (reqId, anchor) =>
    set((s) => ({
      discussAnchorByReq: { ...s.discussAnchorByReq, [reqId]: anchor },
    })),
  setDiscussFreshSession: (reqId, fresh) =>
    set((s) => ({
      discussFreshSessionByReq: { ...s.discussFreshSessionByReq, [reqId]: fresh },
    })),
  setThreadDraft: (projectId, draft) =>
    set((s) => ({
      threadDraftByProject: { ...s.threadDraftByProject, [projectId || "__local__"]: draft },
    })),
  setThreadAnchor: (projectId, anchor) =>
    set((s) => ({
      threadAnchorByProject: { ...s.threadAnchorByProject, [projectId || "__local__"]: anchor },
    })),
  setThreadAttachments: (projectId, next) =>
    set((s) => {
      const key = projectId || "__local__";
      const prev = s.threadAttachmentsByProject[key] ?? [];
      const value = typeof next === "function" ? next(prev) : next;
      return {
        threadAttachmentsByProject: { ...s.threadAttachmentsByProject, [key]: value },
      };
    }),
}));
