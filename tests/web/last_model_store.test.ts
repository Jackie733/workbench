import { describe, expect, test } from "bun:test";
import type { HarnessInfo, ModelTarget } from "../../src/hub/types.ts";
import { resolveRememberedModelTarget } from "../../src/web/lib/models.ts";
import {
  createLastModelStore,
  LAST_MODEL_KEY_PREFIX,
  normalizeLastModelTarget,
  REVIEWER_MODEL_KEY_PREFIX,
  SUMMARIZER_MODEL_KEY_PREFIX,
} from "../../src/web/stores/lastModelStore.ts";

class FakeStorage {
  private items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }
}

describe("lastModelStore", () => {
  test("remembers targets per project and restores them from storage", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" });
    store.getState().rememberModel("proj-b", { harness: "codex", model: "gpt-6.2-sol" });

    const expected: Record<string, ModelTarget> = {
      "proj-a": { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
      "proj-b": { harness: "codex", model: "gpt-6.2-sol" },
    };
    expect(store.getState().targetsByProject).toEqual(expected);
    expect(JSON.parse(storage.getItem(`${LAST_MODEL_KEY_PREFIX}proj-a`)!)).toEqual(expected["proj-a"]);

    const restored = createLastModelStore(storage);
    expect(restored.getState().targetsByProject).toEqual(expected);
  });

  test("overwrites the same project without touching others", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberModel("proj-b", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "max" });

    expect(store.getState().targetsByProject["proj-a"]).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "max",
    });
    expect(store.getState().targetsByProject["proj-b"]).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
  });

  test("ignores malformed stored entries", () => {
    const storage = new FakeStorage();
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}bad-json`, "{not json");
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}bad-harness`, JSON.stringify({ harness: "nope", model: "x" }));
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}empty-model`, JSON.stringify({ harness: "agy", model: "  " }));
    storage.setItem(
      `${LAST_MODEL_KEY_PREFIX}bad-effort`,
      JSON.stringify({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "insane" }),
    );
    storage.setItem(
      `${LAST_MODEL_KEY_PREFIX}good`,
      JSON.stringify({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" }),
    );

    const store = createLastModelStore(storage);
    expect(store.getState().targetsByProject).toEqual({
      good: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
    });
  });

  test("normalizes and drops invalid targets before persisting", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("p", { harness: "nope" as never, model: "x" });
    expect(store.getState().targetsByProject).toEqual({});
    expect(storage.length).toBe(0);

    expect(normalizeLastModelTarget({ harness: "agy", model: " gemini-4-neon " })).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
    });
    expect(normalizeLastModelTarget({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "insane" })).toBeNull();
    expect(normalizeLastModelTarget("junk")).toBeNull();
  });

  test("remembers reviewer and summarizer targets independently per project", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberReviewerModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" });
    store.getState().rememberSummarizerModel("proj-a", { harness: "codex", model: "gpt-6.1-terra", reasoningEffort: "low" });

    expect(JSON.parse(storage.getItem(`${REVIEWER_MODEL_KEY_PREFIX}proj-a`)!)).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(JSON.parse(storage.getItem(`${SUMMARIZER_MODEL_KEY_PREFIX}proj-a`)!)).toEqual({
      harness: "codex",
      model: "gpt-6.1-terra",
      reasoningEffort: "low",
    });

    const restored = createLastModelStore(storage);
    expect(restored.getState().targetsByProject["proj-a"]).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
    expect(restored.getState().reviewerTargetsByProject["proj-a"]).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(restored.getState().summarizerTargetsByProject["proj-a"]).toEqual({
      harness: "codex",
      model: "gpt-6.1-terra",
      reasoningEffort: "low",
    });
  });
});

describe("resolveRememberedModelTarget", () => {
  const harnesses: HarnessInfo[] = [
    {
      id: "agy",
      label: "AGY",
      subscription: "none",
      installed: true,
      executable: "agy",
      defaultModel: "gemini-4-neon",
      detectedAt: 0,
      models: [
        {
          id: "gemini-4-hydrogen",
          tier: "sota",
          source: "detected",
          effortVariants: { low: "gemini-4-hydrogen-low", high: "gemini-4-hydrogen-high" },
          defaultEffort: "high",
        },
        { id: "gemini-4-neon", tier: "sota", source: "detected" },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      subscription: "none",
      installed: false,
      executable: null,
      defaultModel: null,
      detectedAt: 0,
      models: [{ id: "gpt-6.2-sol", tier: "sota", source: "detected" }],
    },
  ];

  test("trusts local memory before harness discovery finishes", () => {
    expect(resolveRememberedModelTarget([], { harness: "agy", model: "gemini-4-neon" })).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
    });
    expect(resolveRememberedModelTarget([], null)).toBeNull();
  });

  test("normalizes effort variant ids back to the family model", () => {
    expect(resolveRememberedModelTarget(harnesses, { harness: "agy", model: "gemini-4-hydrogen-low" })).toEqual({
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
  });

  test("clamps stale depths to the supported range", () => {
    expect(
      resolveRememberedModelTarget(harnesses, {
        harness: "agy",
        model: "gemini-4-hydrogen",
        reasoningEffort: "max",
      }),
    ).toEqual({ harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" });
  });

  test("keeps the explicit target when the catalog omits its model or harness", () => {
    for (const target of [
      { harness: "codex", model: "gpt-6.2-sol" },
      { harness: "agy", model: "new-model" },
      { harness: "omp", model: "custom-provider/model" },
    ] as const) {
      expect(resolveRememberedModelTarget(harnesses, target)).toEqual(target);
    }
  });
});
