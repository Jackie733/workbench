export interface AttentionTabPresence {
  tabId: string;
  visible: boolean;
  focused: boolean;
  connected: boolean;
  lastSeenAt: number;
}

export const ATTENTION_CHANNEL_NAME = "workbench.attention.notifications";
export const ATTENTION_HEARTBEAT_MS = 4_000;
export const ATTENTION_PRESENCE_TTL_MS = 12_000;

export function pruneAttentionPeers(
  peers: readonly AttentionTabPresence[],
  now: number,
): AttentionTabPresence[] {
  return peers.filter((peer) => now - peer.lastSeenAt <= ATTENTION_PRESENCE_TTL_MS);
}

/**
 * Deterministic leader election: the lexicographically smallest live and
 * connected tab id wins. A disconnected self tab can never elect itself.
 */
export function electAttentionLeader(
  selfId: string,
  peers: readonly AttentionTabPresence[],
  selfConnected = true,
): string {
  let leader: string | null = selfConnected ? selfId : null;
  for (const peer of peers) {
    if (peer.connected !== true) continue;
    if (leader === null || peer.tabId < leader) leader = peer.tabId;
  }
  return leader ?? selfId;
}

/** Visible + focused peers only count when their WebSocket is still online. */
export function hasVisibleFocusedPeer(
  selfId: string,
  peers: readonly AttentionTabPresence[],
): boolean {
  return peers.some(
    (peer) => peer.tabId !== selfId && peer.connected === true && peer.visible && peer.focused,
  );
}

export interface AttentionDeliveryPresenceMessage {
  type: "delivered" | "failed";
  deliveryKey: string;
  signature: string;
  tabId: string;
  at: number;
}

export interface AttentionLeaderSnapshot {
  selfId: string;
  peers: AttentionTabPresence[];
  isLeader: boolean;
  connected: boolean;
  coordinationReady: boolean;
  anyVisibleFocusedPeer: boolean;
}

export interface AttentionLeader {
  refresh(): AttentionLeaderSnapshot;
  setConnected(connected: boolean): void;
  isConnected(): boolean;
  broadcastDelivered(deliveryKey: string, signature: string): void;
  broadcastDeliveryFailed(deliveryKey: string, signature: string): void;
  subscribeDelivery(listener: (message: AttentionDeliveryPresenceMessage) => void): () => void;
  dispose(): void;
}

export interface CreateAttentionLeaderOptions {
  /** Coordination capability probed once when the leader is created. */
  coordinationReady?: boolean;
}

interface PresenceMessage extends AttentionTabPresence {
  type: "presence";
}

interface ByeMessage {
  type: "bye";
  tabId: string;
}

type ChannelMessage = PresenceMessage | ByeMessage | AttentionDeliveryPresenceMessage;

function createTabId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fall back to a random string below.
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readTabState(): { visible: boolean; focused: boolean } {
  if (typeof document === "undefined") return { visible: true, focused: true };
  const visible = document.visibilityState === "visible";
  let focused = false;
  try {
    focused = document.hasFocus();
  } catch {
    focused = false;
  }
  return { visible, focused };
}

class BroadcastAttentionLeader implements AttentionLeader {
  private readonly selfId = createTabId();
  private readonly peers = new Map<string, AttentionTabPresence>();
  private readonly coordinationReady: boolean;
  private readonly deliveryListeners = new Set<(message: AttentionDeliveryPresenceMessage) => void>();
  private channel: BroadcastChannel | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  // A freshly created tab has not completed its WebSocket handshake yet. Claiming
  // `connected` before `onConnected` would make other tabs treat this tab as an
  // online foreground peer and suppress system notifications for an event this
  // tab cannot receive yet, permanently losing the alert.
  private connected = false;
  private disposed = false;

  private readonly onVisibility = () => {
    this.broadcastPresence();
  };
  private readonly onFocus = () => {
    this.broadcastPresence();
  };
  private readonly onBlur = () => {
    this.broadcastPresence();
  };
  private readonly onPageShow = () => {
    this.openChannel();
    this.broadcastPresence();
  };
  private readonly onPageHide = () => {
    this.post({ type: "bye", tabId: this.selfId });
    this.closeChannel();
  };

  constructor(options: CreateAttentionLeaderOptions = {}) {
    this.coordinationReady = options.coordinationReady !== false;
    if (typeof window === "undefined") return;
    this.openChannel();
    this.broadcastPresence();
    this.startHeartbeat();
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("pageshow", this.onPageShow);
    window.addEventListener("pagehide", this.onPageHide);
  }

  private openChannel(): void {
    if (this.disposed || this.channel || typeof BroadcastChannel === "undefined") return;
    try {
      const channel = new BroadcastChannel(ATTENTION_CHANNEL_NAME);
      channel.onmessage = (event: MessageEvent<ChannelMessage>) => this.onMessage(event.data);
      this.channel = channel;
    } catch {
      this.channel = null;
    }
  }

  private closeChannel(): void {
    if (!this.channel) return;
    try {
      this.channel.close();
    } catch {
      // Ignore channel close failures.
    }
    this.channel = null;
    this.stopHeartbeat();
  }

  private startHeartbeat(): void {
    if (this.heartbeat || typeof setInterval === "undefined") return;
    this.heartbeat = setInterval(() => this.broadcastPresence(), ATTENTION_HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private post(message: ChannelMessage): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage(message);
    } catch {
      // Channel may be closing; presence will be re-broadcast on the next tick.
    }
  }

  private onMessage(message: ChannelMessage): void {
    if (!message || typeof message !== "object") return;
    if (message.type === "delivered" || message.type === "failed") {
      for (const listener of this.deliveryListeners) listener(message);
      return;
    }
    if (message.type === "bye") {
      this.peers.delete(message.tabId);
      return;
    }
    if (message.type !== "presence" || message.tabId === this.selfId) return;
    const isNewPeer = !this.peers.has(message.tabId);
    this.peers.set(message.tabId, {
      tabId: message.tabId,
      visible: message.visible === true,
      focused: message.focused === true,
      connected: message.connected === true,
      lastSeenAt: Date.now(),
    });
    // A joining tab may not know about us yet. Reply immediately so both sides
    // converge on the same leader before the next heartbeat (≤4s).
    if (isNewPeer) this.broadcastPresence();
  }

  private broadcastPresence(): void {
    if (this.disposed) return;
    this.openChannel();
    if (!this.channel) return;
    const state = readTabState();
    this.post({
      type: "presence",
      tabId: this.selfId,
      visible: state.visible,
      focused: state.focused,
      connected: this.connected,
      lastSeenAt: Date.now(),
    });
  }

  refresh(): AttentionLeaderSnapshot {
    if (this.disposed) {
      return {
        selfId: this.selfId,
        peers: [],
        isLeader: false,
        connected: false,
        coordinationReady: this.coordinationReady,
        anyVisibleFocusedPeer: false,
      };
    }
    const now = Date.now();
    const selfState = readTabState();
    this.openChannel();
    this.post({
      type: "presence",
      tabId: this.selfId,
      visible: selfState.visible,
      focused: selfState.focused,
      connected: this.connected,
      lastSeenAt: now,
    });
    const livePeers = pruneAttentionPeers([...this.peers.values()], now);
    this.peers.clear();
    for (const peer of livePeers) this.peers.set(peer.tabId, peer);
    const leader = electAttentionLeader(this.selfId, livePeers, this.connected);
    return {
      selfId: this.selfId,
      peers: livePeers,
      isLeader: this.connected && leader === this.selfId,
      connected: this.connected,
      coordinationReady: this.coordinationReady,
      anyVisibleFocusedPeer: hasVisibleFocusedPeer(this.selfId, livePeers),
    };
  }

  setConnected(connected: boolean): void {
    if (this.disposed || this.connected === connected) return;
    this.connected = connected;
    this.broadcastPresence();
  }

  isConnected(): boolean {
    return this.connected && !this.disposed;
  }

  broadcastDelivered(deliveryKey: string, signature: string): void {
    this.broadcastDelivery({ type: "delivered", deliveryKey, signature });
  }

  broadcastDeliveryFailed(deliveryKey: string, signature: string): void {
    this.broadcastDelivery({ type: "failed", deliveryKey, signature });
  }

  private broadcastDelivery(message: Pick<AttentionDeliveryPresenceMessage, "type" | "deliveryKey" | "signature">): void {
    if (this.disposed) return;
    this.openChannel();
    this.post({
      ...message,
      tabId: this.selfId,
      at: Date.now(),
    });
  }

  subscribeDelivery(listener: (message: AttentionDeliveryPresenceMessage) => void): () => void {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connected = false;
    this.post({ type: "bye", tabId: this.selfId });
    this.stopHeartbeat();
    this.closeChannel();
    this.deliveryListeners.clear();
    if (typeof window !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
      window.removeEventListener("focus", this.onFocus);
      window.removeEventListener("blur", this.onBlur);
      window.removeEventListener("pageshow", this.onPageShow);
      window.removeEventListener("pagehide", this.onPageHide);
    }
  }
}

export function createAttentionLeader(options: CreateAttentionLeaderOptions = {}): AttentionLeader {
  return new BroadcastAttentionLeader(options);
}
