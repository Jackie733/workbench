import { describe, expect, test } from "bun:test";
import type { AttentionNotice } from "../../src/web/notifications/attention.ts";
import {
  attentionStageMessageKey,
  resolveAttentionDelivery,
} from "../../src/web/notifications/attention.ts";
import {
  formatDesktopAttention,
  readDesktopNotificationPreference,
  resolveCurrentDesktopNotificationAvailability,
  resolveDesktopNotificationAvailability,
  showDesktopAttentionNotification,
  writeDesktopNotificationPreference,
} from "../../src/web/notifications/desktop.ts";
import {
  ATTENTION_PRESENCE_TTL_MS,
  createAttentionLeader,
  electAttentionLeader,
  hasVisibleFocusedPeer,
  pruneAttentionPeers,
  type AttentionTabPresence,
} from "../../src/web/notifications/leader.ts";

function makeStorage(initial: Record<string, string> = {}): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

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
      signature: "sig-1",
    },
    ...overrides,
  };
}

function presence(
  tabId: string,
  visible = false,
  focused = false,
  lastSeenAt = Date.now(),
  connected = true,
): AttentionTabPresence {
  return { tabId, visible, focused, connected, lastSeenAt };
}

describe("desktop notification availability", () => {
  test("covers ready / off / unsupported / insecure / denied / default", () => {
    const resolve = resolveDesktopNotificationAvailability;
    expect(resolve({ supported: true, secure: true, permission: "granted", preferenceEnabled: true })).toBe("ready");
    expect(resolve({ supported: true, secure: true, permission: "granted", preferenceEnabled: false })).toBe("off");
    expect(resolve({ supported: false, secure: true, permission: "granted", preferenceEnabled: true })).toBe("unsupported");
    expect(resolve({ supported: true, secure: false, permission: "granted", preferenceEnabled: true })).toBe("insecure");
    expect(resolve({ supported: true, secure: true, permission: "denied", preferenceEnabled: true })).toBe("denied");
    expect(resolve({ supported: true, secure: true, permission: "default", preferenceEnabled: true })).toBe("default");
  });
});

describe("desktop notification preference", () => {
  test("defaults to off and persists on/off", () => {
    const storage = makeStorage();
    expect(readDesktopNotificationPreference(storage)).toBe(false);
    expect(writeDesktopNotificationPreference(true, storage)).toBe(true);
    expect(storage.data["wb-desktop-notifications"]).toBe("on");
    expect(readDesktopNotificationPreference(storage)).toBe(true);
    expect(writeDesktopNotificationPreference(false, storage)).toBe(true);
    expect(readDesktopNotificationPreference(storage)).toBe(false);
  });

  test("storage failures safely fall back to off", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readDesktopNotificationPreference(throwing)).toBe(false);
    expect(writeDesktopNotificationPreference(true, throwing)).toBe(false);
    expect(readDesktopNotificationPreference(null)).toBe(false);
  });

  test("global localStorage access throwing never breaks rendering or persistence", () => {
    const globals = globalThis as Record<string, unknown>;
    const original = Object.getOwnPropertyDescriptor(globals, "localStorage");
    Object.defineProperty(globals, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      expect(() => resolveCurrentDesktopNotificationAvailability()).not.toThrow();
      expect(resolveCurrentDesktopNotificationAvailability()).not.toBe("ready");
      expect(readDesktopNotificationPreference()).toBe(false);
      expect(writeDesktopNotificationPreference(true)).toBe(false);
    } finally {
      if (original) Object.defineProperty(globals, "localStorage", original);
      else delete globals.localStorage;
    }
  });
});

describe("multi-tab leader election", () => {
  test("elects the lexicographically smallest live tab id", () => {
    expect(electAttentionLeader("tab-b", [])).toBe("tab-b");
    expect(electAttentionLeader("tab-b", [presence("tab-a")])).toBe("tab-a");
    expect(electAttentionLeader("tab-c", [presence("tab-b"), presence("tab-a")])).toBe("tab-a");
  });

  test("re-elects after the leader closes", () => {
    const peers = [presence("tab-a"), presence("tab-b")];
    expect(electAttentionLeader("tab-c", peers)).toBe("tab-a");
    const remaining = peers.filter((peer) => peer.tabId !== "tab-a");
    expect(electAttentionLeader("tab-c", remaining)).toBe("tab-b");
  });

  test("never elects a disconnected tab, even when its id sorts first", () => {
    const peers = [presence("tab-a", false, false, Date.now(), false), presence("tab-b")];
    expect(electAttentionLeader("tab-c", peers)).toBe("tab-b");
    expect(electAttentionLeader("tab-0", peers, false)).toBe("tab-b");
    expect(hasVisibleFocusedPeer("tab-c", [presence("tab-a", true, true, Date.now(), false)])).toBe(false);
  });

  test("prunes expired presence and detects other visible focused peers", () => {
    const now = 100_000;
    const peers = [
      presence("tab-a", true, true, now - 1_000),
      presence("tab-b", false, false, now - ATTENTION_PRESENCE_TTL_MS - 1),
    ];
    const live = pruneAttentionPeers(peers, now);
    expect(live.map((peer) => peer.tabId)).toEqual(["tab-a"]);
    expect(hasVisibleFocusedPeer("tab-self", live)).toBe(true);
    expect(hasVisibleFocusedPeer("tab-a", live)).toBe(false);
  });

  test("tracks connection state and reports it in the snapshot", () => {
    const globals = globalThis as Record<string, unknown>;
    const originalBroadcastChannel = globals.BroadcastChannel;
    const originalWindow = globals.window;
    const originalDocument = globals.document;
    const noop = () => {};
    globals.BroadcastChannel = undefined;
    globals.window = { addEventListener: noop, removeEventListener: noop };
    globals.document = {
      visibilityState: "hidden",
      hasFocus: () => false,
      addEventListener: noop,
      removeEventListener: noop,
    };
    let leader: ReturnType<typeof createAttentionLeader> | null = null;
    try {
      leader = createAttentionLeader({ coordinationReady: true });
      // A new tab is not connected until its WebSocket handshake completes.
      expect(leader.isConnected()).toBe(false);
      expect(leader.refresh().connected).toBe(false);
      leader.setConnected(true);
      expect(leader.isConnected()).toBe(true);
      expect(leader.refresh().connected).toBe(true);
      leader.setConnected(false);
      expect(leader.isConnected()).toBe(false);
      const snapshot = leader.refresh();
      expect(snapshot.connected).toBe(false);
      expect(snapshot.isLeader).toBe(false);
      expect(snapshot.coordinationReady).toBe(true);
    } finally {
      leader?.dispose();
      globals.BroadcastChannel = originalBroadcastChannel;
      globals.window = originalWindow;
      globals.document = originalDocument;
    }
  });

  test("a new foreground tab that has not connected cannot suppress another tab's alert", () => {
    const globals = globalThis as Record<string, unknown>;
    const originalBroadcastChannel = globals.BroadcastChannel;
    const originalWindow = globals.window;
    const originalDocument = globals.document;
    const posted: Array<Record<string, unknown>> = [];
    const channels: FakePresenceChannel[] = [];

    class FakePresenceChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(_name: string) {
        channels.push(this);
      }
      postMessage(message: unknown): void {
        posted.push(message as Record<string, unknown>);
      }
      close(): void {}
    }

    const noop = () => {};
    globals.BroadcastChannel = FakePresenceChannel;
    globals.window = { addEventListener: noop, removeEventListener: noop };
    globals.document = {
      visibilityState: "hidden",
      hasFocus: () => false,
      addEventListener: noop,
      removeEventListener: noop,
    };

    let leader: ReturnType<typeof createAttentionLeader> | null = null;
    try {
      leader = createAttentionLeader({ coordinationReady: true });
      const channel = channels[0]!;
      // The very first presence must advertise disconnected, not the optimistic
      // default, or other tabs would wait for an event this tab cannot receive.
      const firstPresence = posted.find((message) => message.type === "presence");
      expect(firstPresence?.connected).toBe(false);

      leader.setConnected(true);
      const welcome = {
        type: "presence",
        tabId: "tab-000-new-foreground",
        visible: true,
        focused: true,
        lastSeenAt: Date.now(),
      };
      channel.onmessage?.({ data: { ...welcome, connected: false } } as MessageEvent);
      const beforeConnect = leader.refresh();
      expect(beforeConnect.anyVisibleFocusedPeer).toBe(false);
      expect(
        resolveAttentionDelivery({
          pageVisible: false,
          pageFocused: false,
          sameDetailVisible: false,
          desktopReady: true,
          connected: beforeConnect.connected,
          coordinationReady: beforeConnect.coordinationReady,
          anyVisibleFocusedPeer: beforeConnect.anyVisibleFocusedPeer,
        }),
      ).toBe("system");

      channel.onmessage?.({ data: { ...welcome, connected: true } } as MessageEvent);
      expect(leader.refresh().anyVisibleFocusedPeer).toBe(true);
    } finally {
      leader?.dispose();
      globals.BroadcastChannel = originalBroadcastChannel;
      globals.window = originalWindow;
      globals.document = originalDocument;
    }
  });
});

describe("multi-tab presence convergence", () => {
  test("immediately answers a newly observed peer before the first heartbeat", () => {
    const globals = globalThis as Record<string, unknown>;
    const originalBroadcastChannel = globals.BroadcastChannel;
    const originalWindow = globals.window;
    const originalDocument = globals.document;
    let posted: Array<Record<string, unknown>> = [];
    let channels: FakeChannel[] = [];

    class FakeChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(_name: string) {
        channels.push(this);
      }
      postMessage(message: unknown): void {
        posted.push(message as Record<string, unknown>);
      }
      close(): void {}
    }

    const noop = () => {};
    globals.BroadcastChannel = FakeChannel;
    globals.window = { addEventListener: noop, removeEventListener: noop };
    globals.document = {
      visibilityState: "hidden",
      hasFocus: () => false,
      addEventListener: noop,
      removeEventListener: noop,
    };

    let leader: ReturnType<typeof createAttentionLeader> | null = null;
    try {
      leader = createAttentionLeader();
      leader.setConnected(true);
      const channel = channels[0]!;
      posted.length = 0;

      channel.onmessage?.({
        data: {
          type: "presence",
          tabId: "tab-000-peer",
          visible: false,
          focused: false,
          connected: true,
          lastSeenAt: Date.now(),
        },
      } as MessageEvent);

      const replies = posted.filter((message) => message.type === "presence" && message.tabId !== "tab-000-peer");
      expect(replies.length).toBeGreaterThan(0);

      const snapshot = leader.refresh();
      expect(snapshot.peers.map((peer) => peer.tabId)).toContain("tab-000-peer");
      expect(snapshot.isLeader).toBe(
        electAttentionLeader(snapshot.selfId, snapshot.peers, snapshot.connected) === snapshot.selfId,
      );
    } finally {
      leader?.dispose();
      globals.BroadcastChannel = originalBroadcastChannel;
      globals.window = originalWindow;
      globals.document = originalDocument;
    }
  });
});

describe("desktop notification content", () => {
  test("maps all stages to message keys", () => {
    expect(attentionStageMessageKey("planning")).toBe("notification.stage.planning");
    expect(attentionStageMessageKey("coding")).toBe("notification.stage.coding");
    expect(attentionStageMessageKey("done")).toBe("notification.stage.done");
    expect(attentionStageMessageKey("cancelled")).toBe("notification.stage.cancelled");
  });

  test("formats bilingual title/body with a stable per-requirement tag", () => {
    const notice = makeNotice();
    const zh = formatDesktopAttention(notice, "zh-CN", "proj-a");
    expect(zh.title).toContain("REQ-038");
    expect(zh.title).toContain("方案待批准");
    expect(zh.body).toContain("Web 端流程节点提醒");
    expect(zh.body).toContain("规划");
    expect(zh.tag).toBe("wb-attention:proj-a:REQ-038");

    const en = formatDesktopAttention(notice, "en", "proj-a");
    expect(en.title).toContain("REQ-038");
    expect(en.title).toContain("awaiting approval");
    expect(en.body).toContain("Planning");
    expect(/[\u4e00-\u9fff]/.test(en.title)).toBe(false);

    const changedReason = makeNotice({
      attention: { ...notice.attention, reasonKey: "core.decision.needsHuman", reason: "需人工接管", signature: "sig-2" },
    });
    expect(formatDesktopAttention(changedReason, "zh-CN", "proj-a").tag).toBe(zh.tag);
  });

  test("does not send when the Notification API is unavailable", () => {
    expect(
      showDesktopAttentionNotification({
        notice: makeNotice(),
        language: "zh-CN",
        projectKey: "proj-a",
        onOpen: () => {},
      }),
    ).toBe(false);
  });
});

describe("desktop notification failure and click handling", () => {
  class FakeNotification {
    static permission: NotificationPermission = "granted";
    static requestPermission = async (): Promise<NotificationPermission> => "granted";
    static instances: FakeNotification[] = [];
    onclick: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(
      readonly title: string,
      readonly options: NotificationOptions,
    ) {
      FakeNotification.instances.push(this);
    }
    close(): void {
      this.closed = true;
    }
  }

  function withFakeNotification(run: () => void): void {
    const globals = globalThis as Record<string, unknown>;
    const originalNotification = globals.Notification;
    const originalWindow = globals.window;
    let focused = 0;
    FakeNotification.instances = [];
    globals.Notification = FakeNotification;
    globals.window = {
      isSecureContext: true,
      focus: () => {
        focused += 1;
      },
    };
    try {
      run();
    } finally {
      globals.Notification = originalNotification;
      globals.window = originalWindow;
    }
  }

  test("reports asynchronous display failures once and stops after a click", () => {
    withFakeNotification(() => {
      let failures = 0;
      let opened = 0;
      const shown = showDesktopAttentionNotification({
        notice: makeNotice(),
        language: "zh-CN",
        projectKey: "proj-a",
        onOpen: () => {
          opened += 1;
        },
        onError: () => {
          failures += 1;
        },
      });
      expect(shown).toBe(true);
      const notification = FakeNotification.instances[0]!;
      expect(notification.options.tag).toBe("wb-attention:proj-a:REQ-038");
      expect(
        (notification.options as NotificationOptions & { renotify?: boolean }).renotify,
      ).toBe(true);

      notification.onerror?.();
      notification.onerror?.();
      expect(failures).toBe(1);
      expect(notification.closed).toBe(true);

      const clicked = FakeNotification.instances[0]!;
      clicked.closed = false;
      clicked.onclick?.();
      expect(opened).toBe(1);
      expect(clicked.closed).toBe(true);
      clicked.onerror?.();
      expect(failures).toBe(1);
    });
  });
});
