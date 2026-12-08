import { create } from "zustand";
import { HARNESS_IDS, REASONING_EFFORTS, type ModelTarget } from "../../core/types.ts";

/** 按项目记住 Composer 上次显式选择的模型，仅保存在本地浏览器。 */
export const LAST_MODEL_KEY_PREFIX = "wb-composer-last-model::";

interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface LastModelState {
  targetsByProject: Record<string, ModelTarget>;
  rememberModel: (projectKey: string, target: ModelTarget) => void;
}

export function normalizeLastModelTarget(raw: unknown): ModelTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { harness?: unknown; model?: unknown; reasoningEffort?: unknown };
  const harness = typeof value.harness === "string" ? HARNESS_IDS.find((id) => id === value.harness) : undefined;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!harness || !model) return null;
  if (value.reasoningEffort === undefined) return { harness, model };
  const reasoningEffort =
    typeof value.reasoningEffort === "string"
      ? REASONING_EFFORTS.find((effort) => effort === value.reasoningEffort)
      : undefined;
  if (!reasoningEffort) return null;
  return { harness, model, reasoningEffort };
}

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readLastModels(storage: StorageLike | null): Record<string, ModelTarget> | null {
  if (!storage) return {};
  try {
    const names: string[] = [];
    const total = storage.length;
    for (let i = 0; i < total; i += 1) {
      const name = storage.key(i);
      if (typeof name === "string" && name.startsWith(LAST_MODEL_KEY_PREFIX)) names.push(name);
    }
    const targets: Record<string, ModelTarget> = {};
    for (const name of names) {
      const projectKey = name.slice(LAST_MODEL_KEY_PREFIX.length);
      if (!projectKey) continue;
      const raw = storage.getItem(name);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const target = normalizeLastModelTarget(parsed);
      if (target) targets[projectKey] = target;
    }
    return targets;
  } catch {
    return null;
  }
}

function persistLastModel(
  projectKey: string,
  target: ModelTarget,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!projectKey || !storage) return false;
  const normalized = normalizeLastModelTarget(target);
  if (!normalized) return false;
  try {
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}${projectKey}`, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

export function createLastModelStore(storage: StorageLike | null = browserStorage()) {
  return create<LastModelState>((set, get) => ({
    targetsByProject: readLastModels(storage) ?? {},
    rememberModel: (projectKey, target) => {
      const normalized = normalizeLastModelTarget(target);
      if (!normalized) return;
      const persisted = persistLastModel(projectKey, normalized, storage);
      const latest = persisted ? readLastModels(storage) : null;
      if (latest) {
        set({ targetsByProject: latest });
        return;
      }
      set({ targetsByProject: { ...get().targetsByProject, [projectKey]: normalized } });
    },
  }));
}

export const useLastModelStore = createLastModelStore();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(LAST_MODEL_KEY_PREFIX))) {
      const latest = readLastModels(browserStorage());
      if (latest !== null) useLastModelStore.setState({ targetsByProject: latest });
    }
  });
}
