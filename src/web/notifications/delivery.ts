import type { UiLanguage } from "../i18n.ts";
import type { AttentionNotice } from "./attention.ts";
import { showDesktopAttentionNotification } from "./desktop.ts";
import { ATTENTION_PRESENCE_TTL_MS, type AttentionLeader } from "./leader.ts";

export type AttentionCoordinationMode = "locks" | "broadcast" | "none";

export type AttentionSystemDeliveryResult =
  | "delivered"
  | "already-delivered"
  | "deferred"
  | "offline"
  | "failed"
  | "unavailable";

export const ATTENTION_DELIVERY_CHANNEL_NAME = "workbench.attention.delivery";
export const ATTENTION_DELIVERED_TTL_MS = 2 * 60_000;
export const ATTENTION_CLAIM_WINDOW_MS = 150;
export const ATTENTION_DELIVERY_ACK_MS = 1_000;
const ATTENTION_LEASE_TTL_MS = 5_000;

export interface AttentionClaimStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface AttentionLocks {
  request<T>(name: string, callback: () => T | Promise<T>): Promise<T>;
}

export interface AttentionDeliveryChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close?(): void;
}

interface AttentionDeliveryWireMessage {
  type: "claim" | "delivered" | "failed" | "abandon";
  deliveryKey: string;
  signature: string;
  claimId: string;
  tabId: string;
  connected: boolean;
  at: number;
}

interface AttentionDeliveryLease {
  tabId: string;
  claimId: string;
  expiresAt: number;
}

export interface AttentionDeliveryDeps {
  mode?: AttentionCoordinationMode;
  locks?: AttentionLocks | null;
  storage?: AttentionClaimStorage | null;
  channel?: AttentionDeliveryChannel | null;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  pageActive?: () => boolean;
  claimWindowMs?: number;
  ackMs?: number;
  notify?: (input: {
    notice: AttentionNotice;
    language: UiLanguage;
    projectKey: string;
    onOpen: () => void;
    onError?: () => void;
  }) => boolean;
  /**
   * Per-page confirmed-delivery memory. Tests inject one set per simulated tab;
   * production uses the module-level set (one per browser page).
   */
  memory?: Set<string>;
}

export interface DeliverAttentionSystemNoticeInput {
  notice: AttentionNotice;
  language: UiLanguage;
  projectKey: string;
  isConnected: () => boolean;
  onOpen: () => void;
  onAsyncFailure: () => void;
  onVisibleFallback?: () => void;
  leader: AttentionLeader;
  deps?: AttentionDeliveryDeps;
}

/** Confirmed deliveries for this page session. Cleared on reload together with the page. */
const deliveredDeliveryKeys = new Set<string>();

export function resetAttentionDeliveryMemory(): void {
  deliveredDeliveryKeys.clear();
}

export function resolveAttentionCoordinationMode(input: {
  hasLocks: boolean;
  hasBroadcastChannel: boolean;
  hasStorage: boolean;
}): AttentionCoordinationMode {
  if (input.hasLocks && input.hasBroadcastChannel && input.hasStorage) return "locks";
  if (input.hasBroadcastChannel && input.hasStorage) return "broadcast";
  return "none";
}

function probeStorage(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    const key = "wb-attention-coordination-probe";
    localStorage.setItem(key, "1");
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function defaultStorage(): AttentionClaimStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultLocks(): AttentionLocks | null {
  try {
    if (typeof navigator === "undefined") return null;
    const locks = (navigator as Navigator & { locks?: AttentionLocks | null }).locks;
    return typeof locks?.request === "function" ? locks : null;
  } catch {
    return null;
  }
}

let sharedChannel: AttentionDeliveryChannel | null | undefined;

function defaultChannel(): AttentionDeliveryChannel | null {
  if (sharedChannel !== undefined) return sharedChannel;
  try {
    sharedChannel =
      typeof BroadcastChannel === "function"
        ? (new BroadcastChannel(ATTENTION_DELIVERY_CHANNEL_NAME) as AttentionDeliveryChannel)
        : null;
  } catch {
    sharedChannel = null;
  }
  return sharedChannel ?? null;
}

export function detectAttentionCoordinationMode(): AttentionCoordinationMode {
  return resolveAttentionCoordinationMode({
    hasLocks: defaultLocks() !== null,
    hasBroadcastChannel: typeof BroadcastChannel === "function",
    hasStorage: probeStorage(),
  });
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Stable 64-bit hex hash used only for addressing storage keys, not for dedupe semantics. */
export function hashAttentionSignature(signature: string): string {
  return `${fnv1a(signature, 0x811c9dc5).toString(16).padStart(8, "0")}${fnv1a(
    signature,
    0x9e3779b9,
  )
    .toString(16)
    .padStart(8, "0")}`;
}

export function attentionDeliveryKey(
  projectKey: string,
  requirementId: string,
  signature: string,
): string {
  return `${projectKey}:${requirementId}:${hashAttentionSignature(signature)}`;
}

export function attentionDeliveryLockName(deliveryKey: string): string {
  return `wb-attention-lock:${deliveryKey}`;
}

export function attentionDeliveredMarkerKey(deliveryKey: string): string {
  return `wb-attention-delivered:${deliveryKey}`;
}

function attentionDeliveryLeaseKey(deliveryKey: string): string {
  return `wb-attention-lease:${deliveryKey}`;
}

export function readAttentionDeliveredAt(
  storage: AttentionClaimStorage | null,
  key: string,
  now: number,
): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw || !raw.trim()) return null;
    const at = Number(raw);
    if (!Number.isFinite(at)) return null;
    if (now - at > ATTENTION_DELIVERED_TTL_MS) return null;
    return at;
  } catch {
    return null;
  }
}

export function writeAttentionDeliveredAt(
  storage: AttentionClaimStorage | null,
  key: string,
  at: number,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, String(at));
    return true;
  } catch {
    return false;
  }
}

export function clearAttentionDeliveredAt(
  storage: AttentionClaimStorage | null,
  key: string,
): void {
  if (!storage) return;
  try {
    if (typeof storage.removeItem === "function") storage.removeItem(key);
    else storage.setItem(key, "");
  } catch {
    // Clearing is best-effort; a stale marker simply expires on its TTL.
  }
}

function parseWireMessage(value: unknown): AttentionDeliveryWireMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  if (typeof message.type !== "string") return null;
  if (
    message.type !== "claim" &&
    message.type !== "delivered" &&
    message.type !== "failed" &&
    message.type !== "abandon"
  ) {
    return null;
  }
  if (typeof message.deliveryKey !== "string" || !message.deliveryKey) return null;
  if (typeof message.signature !== "string" || !message.signature) return null;
  if (typeof message.claimId !== "string" || !message.claimId) return null;
  if (typeof message.tabId !== "string" || !message.tabId) return null;
  return {
    type: message.type,
    deliveryKey: message.deliveryKey,
    signature: message.signature,
    claimId: message.claimId,
    tabId: message.tabId,
    connected: message.connected === true,
    at: typeof message.at === "number" && Number.isFinite(message.at) ? message.at : Date.now(),
  };
}

function readLease(storage: AttentionClaimStorage, key: string): AttentionDeliveryLease | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.tabId !== "string" ||
      typeof parsed.claimId !== "string" ||
      typeof parsed.expiresAt !== "number"
    ) {
      return null;
    }
    return { tabId: parsed.tabId, claimId: parsed.claimId, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function writeLease(
  storage: AttentionClaimStorage,
  key: string,
  lease: AttentionDeliveryLease,
): boolean {
  try {
    storage.setItem(key, JSON.stringify(lease));
    return true;
  } catch {
    return false;
  }
}

function clearLease(storage: AttentionClaimStorage, key: string, claimId: string): void {
  try {
    const current = readLease(storage, key);
    if (current && current.claimId !== claimId) return;
    if (typeof storage.removeItem === "function") storage.removeItem(key);
    else storage.setItem(key, "");
  } catch {
    // Best-effort release; expired leases are ignored by later claims.
  }
}

function holdsLease(
  storage: AttentionClaimStorage,
  key: string,
  claimId: string,
  now: number,
): boolean {
  const lease = readLease(storage, key);
  return lease !== null && lease.claimId === claimId && lease.expiresAt > now;
}

/**
 * Another tab may already own an unexpired lease after a staggered entry. Such
 * a lease must never be overwritten, or two tabs would deliver the same event.
 * A lease left by this same tab is stale and may be replaced.
 */
function hasForeignLease(
  storage: AttentionClaimStorage,
  key: string,
  claimId: string,
  selfId: string,
  now: number,
): boolean {
  return foreignLeaseRemainingMs(storage, key, claimId, selfId, now) !== null;
}

/** Remaining lifetime of another tab's unexpired lease, or null when free. */
function foreignLeaseRemainingMs(
  storage: AttentionClaimStorage,
  key: string,
  claimId: string,
  selfId: string,
  now: number,
): number | null {
  const lease = readLease(storage, key);
  if (lease === null || lease.claimId === claimId || lease.tabId === selfId) return null;
  const remaining = lease.expiresAt - now;
  return remaining > 0 ? remaining : null;
}

function isConfirmed(
  storage: AttentionClaimStorage,
  deliveryKey: string,
  now: number,
  memory: Set<string> = deliveredDeliveryKeys,
): boolean {
  if (memory.has(deliveryKey)) return true;
  const markerKey = attentionDeliveredMarkerKey(deliveryKey);
  return readAttentionDeliveredAt(storage, markerKey, now) !== null;
}

function defaultPageActive(): boolean {
  try {
    return (
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    );
  } catch {
    return false;
  }
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function postMessage(
  channel: AttentionDeliveryChannel | null,
  message: AttentionDeliveryWireMessage,
): void {
  if (!channel) return;
  try {
    channel.postMessage(message);
  } catch {
    // A closing channel simply means peers miss this notification; the marker still protects us.
  }
}

interface DeliveryContext {
  input: DeliverAttentionSystemNoticeInput;
  deps: AttentionDeliveryDeps;
  storage: AttentionClaimStorage;
  memory: Set<string>;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  channel: AttentionDeliveryChannel | null;
  deliveryKey: string;
  markerKey: string;
  leaseKey: string;
}

function selectNotify(
  context: DeliveryContext,
): (onError: () => void) => boolean {
  const { input, deps } = context;
  const notify = deps.notify ?? showDesktopAttentionNotification;
  return (onError) => {
    try {
      return notify({
        notice: input.notice,
        language: input.language,
        projectKey: input.projectKey,
        onOpen: input.onOpen,
        onError,
      });
    } catch {
      return false;
    }
  };
}

function markAsyncFailure(context: DeliveryContext, claimId: string): () => void {
  let attempted = false;
  return () => {
    if (attempted) return;
    attempted = true;
    clearAttentionDeliveredAt(context.storage, context.markerKey);
    clearLease(context.storage, context.leaseKey, claimId);
    context.memory.delete(context.deliveryKey);
    postMessage(context.channel, {
      type: "failed",
      deliveryKey: context.deliveryKey,
      signature: context.input.notice.attention.signature,
      claimId,
      tabId: context.input.leader.refresh().selfId,
      connected: context.input.isConnected(),
      at: context.now(),
    });
    context.input.onAsyncFailure();
  };
}

/**
 * Claims the shared delivery marker *before* constructing a notification.
 * Multi-tab dedupe depends entirely on this marker being visible to peers, so a
 * storage that cannot persist it must fall back to an in-page toast instead of
 * reporting a delivery that other tabs cannot observe. Returns the confirmed
 * timestamp, or null when the shared write capability is unavailable.
 */
function confirmAttentionDelivery(context: DeliveryContext): number | null {
  const at = context.now();
  if (!writeAttentionDeliveredAt(context.storage, context.markerKey, at)) return null;
  if (readAttentionDeliveredAt(context.storage, context.markerKey, at) !== at) {
    clearAttentionDeliveredAt(context.storage, context.markerKey);
    return null;
  }
  context.memory.add(context.deliveryKey);
  return at;
}

async function deliverWithLocks(context: DeliveryContext): Promise<AttentionSystemDeliveryResult> {
  const { input, deps } = context;
  const locks = deps.locks === undefined ? defaultLocks() : deps.locks;
  if (!locks) return "unavailable";
  const pageActive = deps.pageActive ?? defaultPageActive;

  try {
    return await locks.request(attentionDeliveryLockName(context.deliveryKey), async () => {
      if (isConfirmed(context.storage, context.deliveryKey, context.now(), context.memory)) {
        return "already-delivered";
      }
      if (!input.isConnected()) return "offline";

      const snapshot = input.leader.refresh();
      if (!input.isConnected()) return "offline";

      if (pageActive()) {
        input.onVisibleFallback?.();
        return "deferred";
      }
      if (snapshot.anyVisibleFocusedPeer) return "deferred";

      const claimId = `${snapshot.selfId}:${context.now()}`;
      let failed = false;
      const onError = markAsyncFailure(context, claimId);
      // Persist the shared confirmation first: if peers cannot observe it, another
      // tab would send the same notification and duplicate the system alert.
      const deliveredAt = confirmAttentionDelivery(context);
      if (deliveredAt === null) return "unavailable";
      const send = selectNotify(context);
      const sent = send(() => {
        if (failed) return;
        failed = true;
        onError();
      });
      if (!sent) {
        clearAttentionDeliveredAt(context.storage, context.markerKey);
        context.memory.delete(context.deliveryKey);
        return "failed";
      }
      // An `onerror` may fire synchronously while the notification is being set
      // up; the async fallback already cleared the marker, so do not re-report it.
      if (failed) return "failed";

      postMessage(context.channel, {
        type: "delivered",
        deliveryKey: context.deliveryKey,
        signature: input.notice.attention.signature,
        claimId,
        tabId: snapshot.selfId,
        connected: true,
        at: deliveredAt,
      });
      input.leader.broadcastDelivered(context.deliveryKey, input.notice.attention.signature);
      return "delivered";
    });
  } catch {
    return "unavailable";
  }
}

function claimWins(
  selfClaim: AttentionDeliveryWireMessage,
  participants: readonly AttentionDeliveryWireMessage[],
): boolean {
  return participants.every(
    (peer) =>
      peer.tabId > selfClaim.tabId ||
      (peer.tabId === selfClaim.tabId && peer.claimId >= selfClaim.claimId),
  );
}

async function deliverWithBroadcast(context: DeliveryContext): Promise<AttentionSystemDeliveryResult> {
  const { input, deps, storage, now, wait, channel } = context;
  if (!channel) return "unavailable";
  const pageActive = deps.pageActive ?? defaultPageActive;
  const claimWindowMs = deps.claimWindowMs ?? ATTENTION_CLAIM_WINDOW_MS;
  const ackMs = deps.ackMs ?? ATTENTION_DELIVERY_ACK_MS;
  const selfId = input.leader.refresh().selfId;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const claimId = `${selfId}:${now()}:${attempt}`;
    const selfClaim: AttentionDeliveryWireMessage = {
      type: "claim",
      deliveryKey: context.deliveryKey,
      signature: input.notice.attention.signature,
      claimId,
      tabId: selfId,
      connected: input.isConnected(),
      at: now(),
    };
    const claims = new Map<string, AttentionDeliveryWireMessage>();
    let deliveredSeen = false;
    const handler = (event: { data: unknown }) => {
      const message = parseWireMessage(event?.data);
      if (!message || message.deliveryKey !== context.deliveryKey) return;
      if (message.type === "claim") {
        if (message.connected && now() - message.at <= ATTENTION_PRESENCE_TTL_MS) {
          claims.set(`${message.tabId}:${message.claimId}`, message);
        }
        return;
      }
      if (message.type === "delivered") deliveredSeen = true;
    };

    const previousHandler = channel.onmessage;
    channel.onmessage = handler;
    try {
      // Give a concurrently starting peer a chance to attach its listener before
      // the first claim is broadcast; the claim window below still absorbs jitter.
      await wait(0);
      postMessage(channel, selfClaim);
      await wait(claimWindowMs);

      // A peer may have finished delivering while this tab was still collecting
      // claims. Never send over a confirmed delivery, even when this tab is the
      // only participant because it entered after the peer's claim window.
      if (deliveredSeen || isConfirmed(storage, context.deliveryKey, now(), context.memory)) {
        return "already-delivered";
      }

      const participants = [selfClaim, ...claims.values()];
      if (!claimWins(selfClaim, participants)) {
        await wait(ackMs);
        if (deliveredSeen || isConfirmed(storage, context.deliveryKey, now(), context.memory)) {
          return "already-delivered";
        }
        if (!input.isConnected()) return "offline";
        if (attempt === 0) continue;
        return "deferred";
      }

      if (!input.isConnected()) {
        postMessage(channel, { ...selfClaim, type: "abandon" });
        return "offline";
      }

      // A staggered peer may already hold an unexpired lease. Never overwrite
      // it, but do not silently drop the event either: the owner may have
      // closed before sending. Keep the event until the lease expires, then
      // re-claim; if it is somehow still held, hand back to an in-page toast.
      const blockedMs = foreignLeaseRemainingMs(
        storage,
        context.leaseKey,
        claimId,
        selfId,
        now(),
      );
      if (blockedMs !== null) {
        // Cap the wait so a corrupted far-future lease cannot park the event
        // forever; after the cap the unavailable fallback below still fires.
        await wait(Math.min(blockedMs, ATTENTION_LEASE_TTL_MS));
        if (deliveredSeen || isConfirmed(storage, context.deliveryKey, now(), context.memory)) {
          return "already-delivered";
        }
        if (!input.isConnected()) return "offline";
        if (hasForeignLease(storage, context.leaseKey, claimId, selfId, now())) {
          return "unavailable";
        }
        if (attempt === 0) continue;
      }

      if (!writeLease(storage, context.leaseKey, {
        tabId: selfId,
        claimId,
        expiresAt: now() + ATTENTION_LEASE_TTL_MS,
      })) {
        return "unavailable";
      }
      // Lease writes are not atomic. Yield once so a concurrent writer can
      // settle, then only the tab whose claim survives may send.
      await wait(0);
      if (deliveredSeen || isConfirmed(storage, context.deliveryKey, now(), context.memory)) {
        clearLease(storage, context.leaseKey, claimId);
        return "already-delivered";
      }
      if (!holdsLease(storage, context.leaseKey, claimId, now())) {
        return "deferred";
      }
      if (pageActive()) {
        clearLease(storage, context.leaseKey, claimId);
        input.onVisibleFallback?.();
        return "deferred";
      }

      const snapshot = input.leader.refresh();
      if (!input.isConnected()) {
        clearLease(storage, context.leaseKey, claimId);
        postMessage(channel, { ...selfClaim, type: "abandon" });
        return "offline";
      }
      if (snapshot.anyVisibleFocusedPeer) {
        clearLease(storage, context.leaseKey, claimId);
        return "deferred";
      }
      // Final guard immediately before constructing the notification: a peer's
      // confirmation may have arrived while rechecking page and presence state.
      if (deliveredSeen || isConfirmed(storage, context.deliveryKey, now(), context.memory)) {
        clearLease(storage, context.leaseKey, claimId);
        return "already-delivered";
      }

      let failed = false;
      const onError = markAsyncFailure(context, claimId);
      const deliveredAt = confirmAttentionDelivery(context);
      if (deliveredAt === null) {
        clearLease(storage, context.leaseKey, claimId);
        postMessage(channel, { ...selfClaim, type: "abandon" });
        return "unavailable";
      }
      const send = selectNotify(context);
      const sent = send(() => {
        if (failed) return;
        failed = true;
        onError();
      });
      if (!sent) {
        clearAttentionDeliveredAt(storage, context.markerKey);
        context.memory.delete(context.deliveryKey);
        clearLease(storage, context.leaseKey, claimId);
        postMessage(channel, { ...selfClaim, type: "abandon" });
        return "failed";
      }
      if (failed) {
        clearLease(storage, context.leaseKey, claimId);
        return "failed";
      }

      clearLease(storage, context.leaseKey, claimId);
      postMessage(channel, {
        ...selfClaim,
        type: "delivered",
        connected: true,
        at: deliveredAt,
      });
      input.leader.broadcastDelivered(context.deliveryKey, input.notice.attention.signature);
      return "delivered";
    } finally {
      if (channel.onmessage === handler) channel.onmessage = previousHandler;
    }
  }
  return "deferred";
}

/**
 * Sends at most one system notification for `projectKey + requirement + signature`.
 * The returned result tells `wsSync` whether to fall back to an in-page toast.
 */
export async function deliverAttentionSystemNotice(
  input: DeliverAttentionSystemNoticeInput,
): Promise<AttentionSystemDeliveryResult> {
  const deps = input.deps ?? {};
  const mode = deps.mode ?? detectAttentionCoordinationMode();
  if (mode === "none") return "unavailable";

  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  if (!storage) return "unavailable";
  const now = deps.now ?? Date.now;
  const memory = deps.memory ?? deliveredDeliveryKeys;
  const deliveryKey = attentionDeliveryKey(
    input.projectKey,
    input.notice.requirementId,
    input.notice.attention.signature,
  );
  if (isConfirmed(storage, deliveryKey, now(), memory)) return "already-delivered";
  if (!input.isConnected()) return "offline";

  const context: DeliveryContext = {
    input,
    deps,
    storage,
    memory,
    now,
    wait: deps.wait ?? defaultWait,
    channel: deps.channel === undefined ? defaultChannel() : deps.channel,
    deliveryKey,
    markerKey: attentionDeliveredMarkerKey(deliveryKey),
    leaseKey: attentionDeliveryLeaseKey(deliveryKey),
  };

  if (mode === "locks") return deliverWithLocks(context);
  return deliverWithBroadcast(context);
}
