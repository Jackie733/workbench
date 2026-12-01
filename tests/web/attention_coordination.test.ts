import { describe, expect, test } from "bun:test";
import type { AttentionNotice } from "../../src/web/notifications/attention.ts";
import {
  ATTENTION_DELIVERED_TTL_MS,
  attentionDeliveredMarkerKey,
  attentionDeliveryKey,
  attentionDeliveryLockName,
  clearAttentionDeliveredAt,
  deliverAttentionSystemNotice,
  hashAttentionSignature,
  readAttentionDeliveredAt,
  resetAttentionDeliveryMemory,
  resolveAttentionCoordinationMode,
  writeAttentionDeliveredAt,
  type AttentionClaimStorage,
  type AttentionDeliveryChannel,
  type AttentionDeliveryDeps,
  type AttentionLocks,
} from "../../src/web/notifications/delivery.ts";
import type { AttentionLeader } from "../../src/web/notifications/leader.ts";

function makeNotice(overrides: Partial<AttentionNotice> = {}): AttentionNotice {
  return {
    requirementId: "REQ-038",
    title: "Web 端流程节点提醒",
    at: 1_796_090_000_000,
    attention: {
      stage: "planning",
      reasonKey: "core.decision.awaitingApproval",
      reason: "方案待批准",
      blocking: false,
      signature: "planning|awaitingApproval|v1",
    },
    ...overrides,
  };
}

function makeStorage(): AttentionClaimStorage & { data: Record<string, string> } {
  const data: Record<string, string> = {};
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
    removeItem: (key) => {
      delete data[key];
    },
  };
}

/** Two tabs sharing one localStorage: `writable` controls whether this tab can persist markers. */
function makeSharedTabStorage(
  shared: Record<string, string>,
  writable: boolean,
): AttentionClaimStorage {
  return {
    getItem: (key) => shared[key] ?? null,
    setItem: (key, value) => {
      if (!writable) throw new Error("QuotaExceededError");
      shared[key] = value;
    },
    removeItem: (key) => {
      delete shared[key];
    },
  };
}

function makeLeader(
  selfId: string,
  options: {
    connected?: boolean;
    anyVisibleFocusedPeer?: boolean;
    coordinationReady?: boolean;
  } = {},
): AttentionLeader {
  let connected = options.connected ?? true;
  return {
    refresh: () => ({
      selfId,
      peers: [],
      isLeader: connected,
      connected,
      coordinationReady: options.coordinationReady ?? true,
      anyVisibleFocusedPeer: options.anyVisibleFocusedPeer ?? false,
    }),
    setConnected: (next) => {
      connected = next;
    },
    isConnected: () => connected,
    broadcastDelivered: () => {},
    broadcastDeliveryFailed: () => {},
    subscribeDelivery: () => () => {},
    dispose: () => {},
  };
}

function createFakeLocks(): AttentionLocks {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(_name: string, callback: () => T | Promise<T>): Promise<T> {
      const run = tail.then(() => callback());
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run as Promise<T>;
    },
  };
}

class FakeBus {
  private readonly channels: FakeChannel[] = [];
  onPost?: (from: FakeChannel, message: unknown) => void;
  onDeliver?: (to: FakeChannel, message: unknown) => void;

  constructor(private readonly asyncDelivery = false) {}

  create(): FakeChannel {
    const channel = new FakeChannel(this);
    this.channels.push(channel);
    return channel;
  }

  broadcast(from: FakeChannel, message: unknown): void {
    this.onPost?.(from, message);
    for (const channel of this.channels) {
      if (channel === from) continue;
      if (this.asyncDelivery) {
        queueMicrotask(() => {
          channel.onmessage?.({ data: message });
          this.onDeliver?.(channel, message);
        });
      } else {
        channel.onmessage?.({ data: message });
        this.onDeliver?.(channel, message);
      }
    }
  }
}

class FakeChannel implements AttentionDeliveryChannel {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(private readonly bus: FakeBus) {}
  postMessage(message: unknown): void {
    this.bus.broadcast(this, message);
  }
}

const fastWait = async (_ms: number): Promise<void> => {};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function wireType(message: unknown): string | undefined {
  return message && typeof message === "object"
    ? (message as { type?: string }).type
    : undefined;
}

function baseInput(overrides: {
  leader: AttentionLeader;
  storage: AttentionClaimStorage;
  notify: NonNullable<AttentionDeliveryDeps["notify"]>;
  isConnected?: () => boolean;
  onAsyncFailure?: () => void;
  onVisibleFallback?: () => void;
  pageActive?: () => boolean;
  locks?: AttentionLocks | null;
  channel?: AttentionDeliveryChannel | null;
  mode?: "locks" | "broadcast" | "none";
  now?: () => number;
  memory?: Set<string>;
}) {
  return {
    notice: makeNotice(),
    language: "zh-CN" as const,
    projectKey: "proj-a",
    isConnected: overrides.isConnected ?? (() => true),
    onOpen: () => {},
    onAsyncFailure: overrides.onAsyncFailure ?? (() => {}),
    onVisibleFallback: overrides.onVisibleFallback,
    leader: overrides.leader,
    deps: {
      mode: overrides.mode ?? ("locks" as const),
      locks: overrides.locks ?? null,
      storage: overrides.storage,
      channel: overrides.channel ?? null,
      notify: overrides.notify,
      now: overrides.now ?? (() => 1_000_000),
      wait: fastWait,
      pageActive: overrides.pageActive ?? (() => false),
      claimWindowMs: 1,
      ackMs: 1,
      memory: overrides.memory,
    },
  };
}

describe("attention delivery keys and coordination", () => {
  test("resolves locks / broadcast / none coordination modes", () => {
    expect(
      resolveAttentionCoordinationMode({ hasLocks: true, hasBroadcastChannel: true, hasStorage: true }),
    ).toBe("locks");
    expect(
      resolveAttentionCoordinationMode({ hasLocks: false, hasBroadcastChannel: true, hasStorage: true }),
    ).toBe("broadcast");
    expect(
      resolveAttentionCoordinationMode({ hasLocks: true, hasBroadcastChannel: true, hasStorage: false }),
    ).toBe("none");
    expect(
      resolveAttentionCoordinationMode({ hasLocks: false, hasBroadcastChannel: false, hasStorage: true }),
    ).toBe("none");
  });

  test("hashes signatures stably and names keys from project + requirement + signature", () => {
    expect(hashAttentionSignature("sig-1")).toBe(hashAttentionSignature("sig-1"));
    expect(hashAttentionSignature("sig-1")).not.toBe(hashAttentionSignature("sig-2"));
    const key = attentionDeliveryKey("proj-a", "REQ-038", "sig-1");
    expect(key).toBe(attentionDeliveryKey("proj-a", "REQ-038", "sig-1"));
    expect(key).not.toBe(attentionDeliveryKey("proj-a", "REQ-038", "sig-2"));
    expect(attentionDeliveryLockName(key)).toContain(key);
    expect(attentionDeliveredMarkerKey(key)).toContain(key);
  });

  test("expires delivery markers after the TTL", () => {
    const storage = makeStorage();
    const key = "marker";
    expect(readAttentionDeliveredAt(storage, key, 10_000)).toBeNull();
    expect(writeAttentionDeliveredAt(storage, key, 10_000)).toBe(true);
    expect(readAttentionDeliveredAt(storage, key, 10_000 + ATTENTION_DELIVERED_TTL_MS)).toBe(10_000);
    expect(readAttentionDeliveredAt(storage, key, 10_001 + ATTENTION_DELIVERED_TTL_MS)).toBeNull();
    clearAttentionDeliveredAt(storage, key);
    expect(readAttentionDeliveredAt(storage, key, 10_000)).toBeNull();
  });
});

describe("Web Locks serial delivery", () => {
  test("two tabs entering together produce exactly one notification", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const locks = createFakeLocks();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({ leader: makeLeader("tab-a"), storage, notify, locks }),
      ),
      deliverAttentionSystemNotice(
        baseInput({ leader: makeLeader("tab-b"), storage, notify, locks }),
      ),
    ]);
    expect(sent).toBe(1);
    expect(results.filter((result) => result === "delivered")).toHaveLength(1);
    expect(results.filter((result) => result === "already-delivered")).toHaveLength(1);
    const marker = attentionDeliveredMarkerKey(
      attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1"),
    );
    expect(storage.data[marker]).toBeDefined();
  });

  test("the lock holder is the only sender even when both tabs believe they lead", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const locks = createFakeLocks();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    await Promise.all([
      deliverAttentionSystemNotice(baseInput({ leader: makeLeader("tab-a"), storage, notify, locks })),
      deliverAttentionSystemNotice(baseInput({ leader: makeLeader("tab-b"), storage, notify, locks })),
      deliverAttentionSystemNotice(baseInput({ leader: makeLeader("tab-c"), storage, notify, locks })),
    ]);
    expect(sent).toBe(1);
  });

  test("a tab that disconnects inside the lock releases it for an online peer", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const locks = createFakeLocks();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    let aChecks = 0;
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-a"),
          storage,
          notify,
          locks,
          isConnected: () => {
            aChecks += 1;
            return aChecks <= 2;
          },
        }),
      ),
      deliverAttentionSystemNotice(
        baseInput({ leader: makeLeader("tab-b"), storage, notify, locks }),
      ),
    ]);
    expect(results).toEqual(["offline", "delivered"]);
    expect(sent).toBe(1);
  });

  test("re-reads page state inside the lock and falls back to an in-page toast", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const locks = createFakeLocks();
    let sent = 0;
    let fallbacks = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify: () => {
          sent += 1;
          return true;
        },
        locks,
        pageActive: () => true,
        onVisibleFallback: () => {
          fallbacks += 1;
        },
      }),
    );
    expect(result).toBe("deferred");
    expect(sent).toBe(0);
    expect(fallbacks).toBe(1);
  });

  test("synchronous send failure does not write a marker and returns failed", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify: () => false,
        locks: createFakeLocks(),
      }),
    );
    expect(result).toBe("failed");
    expect(Object.keys(storage.data)).toHaveLength(0);
  });

  test("asynchronous onerror clears the marker, broadcasts failure and falls back once", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    let captured: (() => void) | undefined;
    let fallbacks = 0;
    const input = baseInput({
      leader: makeLeader("tab-a"),
      storage,
      notify: () => true,
      locks: createFakeLocks(),
      onAsyncFailure: () => {
        fallbacks += 1;
      },
    });
    input.deps.notify = (options: { onError?: () => void }) => {
      captured = options.onError;
      return true;
    };
    const result = await deliverAttentionSystemNotice(input);
    expect(result).toBe("delivered");
    const key = attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1");
    expect(storage.data[attentionDeliveredMarkerKey(key)]).toBeDefined();

    captured?.();
    captured?.();
    expect(fallbacks).toBe(1);
    expect(storage.data[attentionDeliveredMarkerKey(key)]).toBeUndefined();

    // After the marker is cleared the same signature may be attempted again.
    const retry = await deliverAttentionSystemNotice(input);
    expect(retry).toBe("delivered");
    expect(fallbacks).toBe(1);
  });

  test("refuses to send when the shared delivery marker cannot be persisted", async () => {
    resetAttentionDeliveryMemory();
    const storage: AttentionClaimStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    let sent = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify: () => {
          sent += 1;
          return true;
        },
        locks: createFakeLocks(),
      }),
    );
    expect(result).toBe("unavailable");
    expect(sent).toBe(0);
  });

  test("detects a storage that silently drops the confirmation marker", async () => {
    resetAttentionDeliveryMemory();
    const storage: AttentionClaimStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    let sent = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify: () => {
          sent += 1;
          return true;
        },
        locks: createFakeLocks(),
      }),
    );
    expect(result).toBe("unavailable");
    expect(sent).toBe(0);
  });

  test("a tab that cannot persist the marker never sends alongside another tab", async () => {
    resetAttentionDeliveryMemory();
    const shared: Record<string, string> = {};
    const locks = createFakeLocks();
    const deliveryKey = attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1");
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    // Each tab has its own page-session memory; only the shared marker can dedupe them.
    const memoryA = new Set<string>();
    const memoryB = new Set<string>();
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-a"),
          storage: makeSharedTabStorage(shared, false),
          notify,
          locks,
          memory: memoryA,
        }),
      ),
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-b"),
          storage: makeSharedTabStorage(shared, true),
          notify,
          locks,
          memory: memoryB,
        }),
      ),
    ]);

    expect(results).toEqual(["unavailable", "delivered"]);
    expect(sent).toBe(1);
    expect(shared[attentionDeliveredMarkerKey(deliveryKey)]).toBeDefined();
    expect(memoryA.size).toBe(0);
    expect(memoryB.has(deliveryKey)).toBe(true);
  });

  test("coordination unavailable skips system notifications entirely", async () => {
    resetAttentionDeliveryMemory();
    let sent = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage: makeStorage(),
        notify: () => {
          sent += 1;
          return true;
        },
        mode: "none",
      }),
    );
    expect(result).toBe("unavailable");
    expect(sent).toBe(0);
  });
});

describe("BroadcastChannel claim fallback", () => {
  test("two online tabs converge on one winner under message interleaving", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-a"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
        }),
      ),
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-b"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
        }),
      ),
    ]);
    expect(sent).toBe(1);
    expect(results).toContain("delivered");
    expect(results.filter((result) => result === "delivered")).toHaveLength(1);
  });

  test("a later tab observes the delivered marker without sending again", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    const first = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify,
        mode: "broadcast",
        channel: bus.create(),
      }),
    );
    expect(first).toBe("delivered");
    const second = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-b"),
        storage,
        notify,
        mode: "broadcast",
        channel: bus.create(),
      }),
    );
    expect(second).toBe("already-delivered");
    expect(sent).toBe(1);
  });

  test("a winner that disconnects abandons its claim and an online peer takes over", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    let aChecks = 0;
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-a"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
          isConnected: () => {
            aChecks += 1;
            return aChecks <= 2;
          },
        }),
      ),
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-b"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
        }),
      ),
    ]);
    expect(sent).toBe(1);
    expect(results).toContain("delivered");
  });

  test("a visible focused peer after claiming keeps system notifications silent", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    let sent = 0;
    let fallbacks = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a", { anyVisibleFocusedPeer: true }),
        storage,
        notify: () => {
          sent += 1;
          return true;
        },
        mode: "broadcast",
        channel: bus.create(),
        onVisibleFallback: () => {
          fallbacks += 1;
        },
      }),
    );
    expect(result).toBe("deferred");
    expect(sent).toBe(0);
    expect(fallbacks).toBe(0);
  });

  test("a later tab entering after the claim window still observes the delivery confirmation", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    // Async bus: the delivered confirmation arrives one microtask after A sends,
    // while B is still waiting out its own claim window.
    const bus = new FakeBus(true);
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };

    const aClaimPosted = deferred();
    const bDelivered = deferred();
    let bChannel: FakeChannel | undefined;
    bus.onPost = (_from, message) => {
      if (wireType(message) === "claim" && (message as { tabId?: string }).tabId === "tab-a") {
        aClaimPosted.resolve();
      }
    };
    bus.onDeliver = (to, message) => {
      if (to === bChannel && wireType(message) === "delivered") bDelivered.resolve();
    };

    const aClaimWindow = deferred();
    const inputA = baseInput({
      leader: makeLeader("tab-a"),
      storage,
      notify,
      mode: "broadcast",
      channel: bus.create(),
    });
    inputA.deps.claimWindowMs = 10;
    inputA.deps.ackMs = 20;
    inputA.deps.wait = async (ms) => {
      if (ms === 10) await aClaimWindow.promise;
    };

    const aRun = deliverAttentionSystemNotice(inputA);
    await aClaimPosted.promise;

    // B starts after A's claim was broadcast, so B never sees A as a claim
    // participant and would win the fallback election on its own.
    bChannel = bus.create();
    const bClaimWindow = deferred();
    const inputB = baseInput({
      leader: makeLeader("tab-b"),
      storage,
      notify,
      mode: "broadcast",
      channel: bChannel,
    });
    inputB.deps.claimWindowMs = 10;
    inputB.deps.ackMs = 20;
    inputB.deps.wait = async (ms) => {
      if (ms === 10) await bClaimWindow.promise;
    };
    const bRun = deliverAttentionSystemNotice(inputB);
    await Promise.resolve();
    await Promise.resolve();

    aClaimWindow.resolve();
    const aResult = await aRun;
    await bDelivered.promise;
    // Keep only the received confirmation: drop the shared memory and marker so
    // B can only rely on the "delivered" message it already observed.
    resetAttentionDeliveryMemory();
    const deliveryKey = attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1");
    delete storage.data[attentionDeliveredMarkerKey(deliveryKey)];
    bClaimWindow.resolve();
    const bResult = await bRun;

    expect(aResult).toBe("delivered");
    expect(bResult).toBe("already-delivered");
    expect(sent).toBe(1);
  });

  test("asynchronous claim delivery across two tabs still sends exactly once", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus(true);
    let sent = 0;
    const notify = () => {
      sent += 1;
      return true;
    };
    const results = await Promise.all([
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-a"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
        }),
      ),
      deliverAttentionSystemNotice(
        baseInput({
          leader: makeLeader("tab-b"),
          storage,
          notify,
          mode: "broadcast",
          channel: bus.create(),
        }),
      ),
    ]);
    expect(sent).toBe(1);
    expect(results.filter((result) => result === "delivered")).toHaveLength(1);
  });

  test("does not overwrite another tab's unexpired lease and falls back to a toast", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    const deliveryKey = attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1");
    const leaseKey = `wb-attention-lease:${deliveryKey}`;
    const foreignLease = { tabId: "tab-z", claimId: "tab-z:foreign", expiresAt: 2_000_000 };
    storage.data[leaseKey] = JSON.stringify(foreignLease);
    let sent = 0;
    const result = await deliverAttentionSystemNotice(
      baseInput({
        leader: makeLeader("tab-a"),
        storage,
        notify: () => {
          sent += 1;
          return true;
        },
        mode: "broadcast",
        channel: bus.create(),
      }),
    );
    // The clock never advances here, so the lease stays valid and exclusivity
    // cannot be confirmed: the caller must fall back to an in-page toast.
    expect(result).toBe("unavailable");
    expect(sent).toBe(0);
    expect(JSON.parse(storage.data[leaseKey] ?? "null")).toEqual(foreignLease);
  });

  test("takes over after a vanished claimer's lease expires instead of dropping the event", async () => {
    resetAttentionDeliveryMemory();
    const storage = makeStorage();
    const bus = new FakeBus();
    const deliveryKey = attentionDeliveryKey("proj-a", "REQ-038", "planning|awaitingApproval|v1");
    const leaseKey = `wb-attention-lease:${deliveryKey}`;
    // The first tab wrote a 5s lease, then closed before sending or confirming.
    storage.data[leaseKey] = JSON.stringify({
      tabId: "tab-z",
      claimId: "tab-z:vanished",
      expiresAt: 1_005_000,
    });
    let clock = 1_000_000;
    let sent = 0;
    const input = baseInput({
      leader: makeLeader("tab-a"),
      storage,
      notify: () => {
        sent += 1;
        return true;
      },
      mode: "broadcast",
      channel: bus.create(),
      now: () => clock,
    });
    input.deps.wait = async (ms) => {
      clock += ms;
    };

    const result = await deliverAttentionSystemNotice(input);

    expect(result).toBe("delivered");
    expect(sent).toBe(1);
    expect(clock).toBeGreaterThanOrEqual(1_005_000);
    expect(storage.data[attentionDeliveredMarkerKey(deliveryKey)]).toBeDefined();
    expect(storage.data[leaseKey]).toBeUndefined();
  });
});
