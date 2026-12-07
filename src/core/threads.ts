import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  addDiscussion,
  createRequirement,
  getRequirement,
  updateSpec,
} from "./engine.ts";
import {
  claimAttachments,
  isAttachmentId,
  normalizeAttachments,
  readAttachmentForServe,
  threadAttachmentsRootDir,
  threadMessageAttachmentsDir,
  type ServedAttachment,
} from "./attachments.ts";
import { WorkbenchError } from "./errors.ts";
import {
  atomicWriteFile,
  atomicWriteJson,
  canonicalRoot,
  listDirSafe,
  readBoundedText,
  readJsonlTraceIncremental,
  readJsonStrict,
  resolveSafePath,
  resolveSafeSubpath,
  withProjectWriteLock,
} from "./fs.ts";
import { isProjectInitialized } from "./store.ts";
import {
  MAX_ACTIONS_PER_MESSAGE,
  MAX_RUN_LOG_BYTES,
  MAX_RUN_TRACE_BYTES,
  MAX_THREAD_BYTES,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_RUNS,
  SCHEMA_VERSION,
  THREAD_ACTION_KINDS,
  WORKBENCH_DIR,
  type AddAnnotationActionPayload,
  type AgentRunRecord,
  type CreateRequirementActionPayload,
  type ProjectThread,
  type ProviderSessionCursor,
  type RequirementDetail,
  type RunTraceEvent,
  type ThreadActionKind,
  type ThreadActionPayload,
  type ThreadActionProposal,
  type ThreadActionResult,
  type ThreadMessage,
  type ThreadSummary,
  type ThreadsIndex,
  type UpdateSpecActionPayload,
} from "./types.ts";
import {
  applyProviderSessionCursor,
  reserveProviderSessionCursor,
} from "./validate/runs.ts";
import {
  assertRequirementId,
  assertThreadId,
  isRecord,
  isSafeText,
  sanitizeOutput,
  THREAD_ID_RE,
  validateAgentRunRecord,
  validateProjectThread,
  validateThreadActionPayload,
  validateThreadActionProposal,
  validateThreadsIndex,
} from "./validate.ts";

const THREADS_REL_DIR = `${WORKBENCH_DIR}/threads`;
const THREADS_INDEX_REL = `${THREADS_REL_DIR}/index.json`;
const RUN_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_THREADS_INDEX_ENTRIES = 500;

const activeActionApplies = new Set<string>();

function hasActiveApplyForThread(base: string, threadId: string): boolean {
  const prefix = `${base}::${threadId}::`;
  for (const key of activeActionApplies) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function threadDirRel(threadId: string): string {
  return `${THREADS_REL_DIR}/${threadId}`;
}

function threadJsonRel(threadId: string): string {
  return `${threadDirRel(threadId)}/thread.json`;
}

function threadRunsRel(threadId: string): string {
  return `${threadDirRel(threadId)}/runs`;
}

function assertInitialized(base: string): void {
  if (!isProjectInitialized(base)) {
    throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，请先执行初始化");
  }
}

function assertValidRunId(runId: string): void {
  if (!RUN_TOKEN_RE.test(runId)) {
    throw new WorkbenchError("invalid_input", `无效的运行记录 ID: ${runId}`);
  }
}

function mergeReqIds(existing: string[], additions: Array<string | undefined>): string[] {
  const seen = new Set(existing);
  const out = [...existing];
  for (const raw of additions) {
    if (!raw) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function collectActionReqIds(actions?: ThreadActionProposal[]): string[] {
  if (!actions || actions.length === 0) return [];
  const ids: string[] = [];
  for (const act of actions) {
    if (act.result?.requirementId) ids.push(act.result.requirementId);
    if ("requirementId" in act.payload && typeof act.payload.requirementId === "string") {
      ids.push(act.payload.requirementId);
    }
  }
  return ids;
}

export function computeThreadSummary(thread: ProjectThread): ThreadSummary {
  let pendingActionCount = 0;
  for (const msg of thread.messages) {
    for (const act of msg.actions ?? []) {
      if (act.status === "pending") pendingActionCount++;
    }
  }
  return {
    id: thread.id,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    messageCount: thread.messages.length,
    ...(thread.requirementId ? { requirementId: thread.requirementId } : {}),
    relatedReqIds: [...thread.relatedReqIds],
    pendingActionCount,
    ...(thread.archived ? { archived: true } : {}),
  };
}

function sortThreadSummaries(items: ThreadSummary[]): ThreadSummary[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

function rebuildThreadsIndexFromDisk(base: string): ThreadsIndex {
  const dir = resolveSafePath(base, THREADS_REL_DIR);
  if (!fs.existsSync(dir)) {
    return { schemaVersion: SCHEMA_VERSION, updatedAt: Date.now(), threads: [] };
  }
  const summaries: ThreadSummary[] = [];
  for (const entry of listDirSafe(dir)) {
    if (!entry.isDirectory() || !THREAD_ID_RE.test(entry.name)) continue;
    try {
      const jsonPath = resolveSafePath(base, threadJsonRel(entry.name));
      if (!fs.existsSync(jsonPath)) continue;
      const thread = validateProjectThread(readJsonStrict<unknown>(jsonPath, MAX_THREAD_BYTES), entry.name);
      summaries.push(computeThreadSummary(thread));
    } catch {
      // Skip corrupt thread files safely when rebuilding index.
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: Date.now(),
    threads: sortThreadSummaries(summaries).slice(0, MAX_THREADS_INDEX_ENTRIES),
  };
}

interface ThreadsIndexCacheEntry {
  sig: string;
  index: ThreadsIndex;
}

interface ThreadFileCacheEntry {
  sig: string;
  thread: ProjectThread;
}

const THREADS_INDEX_CACHE_MAX = 64;
const THREAD_FILE_CACHE_MAX = 64;
const threadsIndexCache = new Map<string, ThreadsIndexCacheEntry>();
const threadFileCache = new Map<string, ThreadFileCacheEntry>();

function lruThreadSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function readThreadsIndexSafe(base: string): ThreadsIndex {
  const idxPath = resolveSafePath(base, THREADS_INDEX_REL);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(idxPath);
  } catch {
    threadsIndexCache.delete(idxPath);
    return rebuildThreadsIndexFromDisk(base);
  }
  if (st.isSymbolicLink()) {
    threadsIndexCache.delete(idxPath);
    return rebuildThreadsIndexFromDisk(base);
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  const cached = threadsIndexCache.get(idxPath);
  if (cached && cached.sig === sig) {
    return cached.index;
  }
  try {
    const index = validateThreadsIndex(readJsonStrict<unknown>(idxPath, 1024 * 1024));
    lruThreadSet(threadsIndexCache, idxPath, { sig, index }, THREADS_INDEX_CACHE_MAX);
    return index;
  } catch {
    threadsIndexCache.delete(idxPath);
    return rebuildThreadsIndexFromDisk(base);
  }
}

function writeThreadsIndexWithUpsert(base: string, summary: ThreadSummary | null, removeId?: string): void {
  const current = readThreadsIndexSafe(base);
  const filtered = current.threads.filter((item) => item.id !== (removeId ?? summary?.id));
  const nextList = summary ? sortThreadSummaries([summary, ...filtered]) : sortThreadSummaries(filtered);
  const capped = nextList.slice(0, MAX_THREADS_INDEX_ENTRIES);
  const idx: ThreadsIndex = {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: Date.now(),
    threads: capped,
  };
  validateThreadsIndex(idx);
  const idxPath = resolveSafePath(base, THREADS_INDEX_REL);
  atomicWriteJson(idxPath, idx);
  threadsIndexCache.delete(idxPath);
}

function readThreadFromDisk(base: string, threadId: string): ProjectThread {
  assertThreadId(threadId);
  const filePath = resolveSafePath(base, threadJsonRel(threadId));
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    threadFileCache.delete(filePath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkbenchError("not_found", `文件不存在: ${path.basename(filePath)}`);
    }
    throw error;
  }
  if (st.isSymbolicLink()) {
    threadFileCache.delete(filePath);
    throw new WorkbenchError("symlink_not_allowed", `不允许读取符号链接: ${filePath}`);
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  const cached = threadFileCache.get(filePath);
  if (cached && cached.sig === sig) {
    return structuredClone(cached.thread);
  }
  const thread = validateProjectThread(readJsonStrict<unknown>(filePath, MAX_THREAD_BYTES), threadId);
  lruThreadSet(threadFileCache, filePath, { sig, thread }, THREAD_FILE_CACHE_MAX);
  return structuredClone(thread);
}

function readThreadFromDiskReadonly(base: string, threadId: string): ProjectThread {
  assertThreadId(threadId);
  const filePath = resolveSafePath(base, threadJsonRel(threadId));
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    threadFileCache.delete(filePath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkbenchError("not_found", `文件不存在: ${path.basename(filePath)}`);
    }
    throw error;
  }
  if (st.isSymbolicLink()) {
    threadFileCache.delete(filePath);
    throw new WorkbenchError("symlink_not_allowed", `不允许读取符号链接: ${filePath}`);
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  const cached = threadFileCache.get(filePath);
  if (cached && cached.sig === sig) {
    return cached.thread;
  }
  const thread = validateProjectThread(readJsonStrict<unknown>(filePath, MAX_THREAD_BYTES), threadId);
  lruThreadSet(threadFileCache, filePath, { sig, thread }, THREAD_FILE_CACHE_MAX);
  return thread;
}

function deriveThreadTitleFromMessage(message: string): string {
  const firstLine =
    message
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "";
  const chars = Array.from(firstLine);
  return chars.length <= 48 ? firstLine : `${chars.slice(0, 45).join("").trimEnd()}...`;
}

function deriveThreadTitleFromAttachments(attachments: NonNullable<ThreadMessage["attachments"]>): string {
  if (attachments.length === 0) return "";
  const first = attachments[0]!.name.trim() || attachments[0]!.id;
  const base = attachments.length > 1 ? `${first} 等 ${attachments.length} 个附件` : first;
  const chars = Array.from(base);
  return chars.length <= 48 ? base : `${chars.slice(0, 45).join("").trimEnd()}...`;
}

/** 安全清理一条消息的附件目录；目录不存在或路径异常时静默跳过。 */
function removeMessageAttachmentsDir(base: string, threadId: string, messageId: string): void {
  try {
    const dir = threadMessageAttachmentsDir(base, threadId, messageId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理为尽力而为，不阻断消息落盘。
  }
}

function cleanupEmptyThreadAttachmentsRoot(base: string, threadId: string): void {
  try {
    const rootDir = threadAttachmentsRootDir(base, threadId);
    if (fs.existsSync(rootDir) && fs.readdirSync(rootDir).length === 0) {
      fs.rmdirSync(rootDir);
    }
  } catch {
    // 目录可能已不存在或含有并发写入，忽略。
  }
}

export function listProjectThreads(
  root: string,
  opts: { includeArchived?: boolean; requirementId?: string | null } = {},
): ThreadSummary[] {
  const base = canonicalRoot(root);
  assertInitialized(base);
  const index = readThreadsIndexSafe(base);
  let items = opts.includeArchived ? index.threads : index.threads.filter((t) => !t.archived);
  if (opts.requirementId === null) {
    items = items.filter((t) => !t.requirementId);
  } else if (typeof opts.requirementId === "string" && opts.requirementId.trim()) {
    const reqId = assertRequirementId(opts.requirementId.trim());
    items = items.filter((t) => t.requirementId === reqId);
  }
  return sortThreadSummaries(items);
}

export async function createProjectThread(
  root: string,
  opts: { title?: string; requirementId?: string } = {},
): Promise<ProjectThread> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  const cleanTitle = opts.title?.trim() ? opts.title.replace(/\s+/g, " ").trim() : "";
  if (cleanTitle && !isSafeText(cleanTitle, 200)) {
    throw new WorkbenchError("invalid_input", "话题标题无效或过长");
  }
  const boundReqId = opts.requirementId?.trim() ? assertRequirementId(opts.requirementId.trim()) : undefined;
  if (boundReqId) {
    // 校验目标需求存在，防止绑定到无效需求 ID
    getRequirement(base, boundReqId);
  }

  return withProjectWriteLock(base, () => {
    let threadId = `thr-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    while (fs.existsSync(resolveSafePath(base, threadDirRel(threadId)))) {
      threadId = `thr-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    }
    const now = Date.now();
    const thread: ProjectThread = {
      schemaVersion: SCHEMA_VERSION,
      id: threadId,
      title: cleanTitle,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      ...(boundReqId ? { requirementId: boundReqId } : {}),
      relatedReqIds: boundReqId ? [boundReqId] : [],
      messages: [],
      agentRuns: [],
    };
    validateProjectThread(thread, threadId);
    fs.mkdirSync(resolveSafePath(base, threadRunsRel(threadId)), { recursive: true });
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), thread);
    writeThreadsIndexWithUpsert(base, computeThreadSummary(thread));
    return thread;
  });
}

export function getProjectThread(root: string, threadId: string): ProjectThread {
  const base = canonicalRoot(root);
  assertInitialized(base);
  return readThreadFromDisk(base, threadId);
}

/**
 * 读取会话消息附件并生成安全响应头。
 * 非法 messageId/attachmentId、记录不存在、目录穿越与符号链接一律拒绝。
 */
export function readThreadMessageAttachment(
  root: string,
  threadId: string,
  messageId: string,
  attachmentId: string,
): ServedAttachment {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  if (!RUN_TOKEN_RE.test(messageId) || !isAttachmentId(attachmentId)) {
    throw new WorkbenchError("not_found", "附件不存在");
  }
  const thread = readThreadFromDiskReadonly(base, threadId);
  const message = thread.messages.find((m) => m.id === messageId);
  const metas = normalizeAttachments(message?.attachments) ?? [];
  const meta = metas.find((m) => m.id === attachmentId);
  if (!message || !meta) {
    throw new WorkbenchError("not_found", "附件不存在");
  }
  const baseDir = threadMessageAttachmentsDir(base, threadId, message.id);
  return readAttachmentForServe(baseDir, attachmentId, metas);
}

export async function updateProjectThread(
  root: string,
  threadId: string,
  patch: { title?: string; archived?: boolean; expectedRevision?: number },
): Promise<ProjectThread> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  if (patch.title !== undefined) {
    const clean = patch.title.replace(/\s+/g, " ").trim();
    if (!clean || !isSafeText(clean, 200)) {
      throw new WorkbenchError("invalid_input", "话题标题不能为空或超过长度上限");
    }
  }

  return withProjectWriteLock(base, () => {
    const current = readThreadFromDisk(base, threadId);
    if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
      throw new WorkbenchError(
        "revision_conflict",
        `话题 ${threadId} 已被更新（当前修订 ${current.revision}，预期修订 ${patch.expectedRevision}），请刷新后重试`,
        { threadId, expectedRevision: patch.expectedRevision, currentRevision: current.revision },
      );
    }
    const now = Date.now();
    const next: ProjectThread = {
      ...current,
      ...(patch.title !== undefined ? { title: patch.title.replace(/\s+/g, " ").trim() } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      revision: current.revision + 1,
      updatedAt: now,
    };
    if (next.archived === false) {
      delete next.archived;
    }
    validateProjectThread(next, threadId);
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), next);
    writeThreadsIndexWithUpsert(base, computeThreadSummary(next));
    return next;
  });
}

export async function deleteProjectThread(root: string, threadId: string): Promise<void> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  if (hasActiveApplyForThread(base, threadId)) {
    throw new WorkbenchError("revision_conflict", "该话题存在正在执行的操作卡片，请等待完成后再删除", {
      threadId,
    });
  }
  return withProjectWriteLock(base, () => {
    if (hasActiveApplyForThread(base, threadId)) {
      throw new WorkbenchError("revision_conflict", "该话题存在正在执行的操作卡片，请等待完成后再删除", {
        threadId,
      });
    }
    readThreadFromDisk(base, threadId);
    const dirPath = resolveSafePath(base, threadDirRel(threadId));
    fs.rmSync(dirPath, { recursive: true, force: true });
    writeThreadsIndexWithUpsert(base, null, threadId);
  });
}

export async function appendThreadMessage(
  root: string,
  threadId: string,
  entry: Omit<ThreadMessage, "id" | "at" | "attachments"> & {
    id?: string;
    at?: number;
    attachmentIds?: string[];
  },
): Promise<{ thread: ProjectThread; message: ThreadMessage }> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);

  const focusedReqId = entry.focusedReqId?.trim() ? assertRequirementId(entry.focusedReqId.trim()) : undefined;
  const referencedReqIds =
    Array.isArray(entry.referencedReqIds) && entry.referencedReqIds.length > 0
      ? Array.from(new Set(entry.referencedReqIds.map((id) => assertRequirementId(id.trim())))).slice(0, 20)
      : undefined;
  const anchor = entry.anchor?.trim() ? entry.anchor.trim().slice(0, 200) : undefined;
  const rawMessage = entry.message ?? "";
  const trimmedMsg = rawMessage.trim();
  const hasActions = Array.isArray(entry.actions) && entry.actions.length > 0;
  if (entry.attachmentIds !== undefined) {
    if (!Array.isArray(entry.attachmentIds) || entry.attachmentIds.some((id) => typeof id !== "string")) {
      throw new WorkbenchError("invalid_input", "attachmentIds 必须是字符串数组");
    }
  }
  const attachmentIds = entry.attachmentIds ?? [];
  const hasAttachmentIds = attachmentIds.length > 0;
  if (!trimmedMsg && !hasAttachmentIds && !(entry.actor === "agent" && hasActions)) {
    throw new WorkbenchError("invalid_input", "对话消息内容和附件不能同时为空");
  }
  const safeMessage = sanitizeOutput(rawMessage, 60 * 1024).text;
  const validatedActions = entry.actions?.map((act) => validateThreadActionProposal(act));

  return withProjectWriteLock(base, () => {
    const current = readThreadFromDisk(base, threadId);
    const now =
      typeof entry.at === "number" && Number.isSafeInteger(entry.at) && entry.at > 0
        ? entry.at
        : Date.now();
    if (entry.at !== undefined && (!Number.isSafeInteger(entry.at) || entry.at <= 0)) {
      throw new WorkbenchError("invalid_input", "对话消息时间戳必须是正整数");
    }
    if (entry.source !== undefined && entry.source !== "chat" && entry.source !== "steer") {
      throw new WorkbenchError("invalid_input", `不支持的消息来源: ${String(entry.source)}`);
    }
    const steerId = entry.steerId?.trim() || undefined;
    if (steerId && !RUN_TOKEN_RE.test(steerId)) {
      throw new WorkbenchError("invalid_input", `非法运行引导编号: ${steerId}`);
    }
    const explicitId = entry.id?.trim();
    if (explicitId && !RUN_TOKEN_RE.test(explicitId)) {
      throw new WorkbenchError("invalid_input", `非法消息编号: ${explicitId}`);
    }
    let messageId = explicitId || `M-${now}-${randomUUID().slice(0, 6)}`;
    while (current.messages.some((m) => m.id === messageId)) {
      messageId = `M-${now}-${randomUUID().slice(0, 6)}`;
    }

    let claimedAttachments: ThreadMessage["attachments"] = undefined;
    if (hasAttachmentIds) {
      try {
        const targetDir = threadMessageAttachmentsDir(base, threadId, messageId);
        claimedAttachments = claimAttachments(attachmentIds, targetDir, []);
      } catch (error) {
        removeMessageAttachmentsDir(base, threadId, messageId);
        throw error;
      }
    }

    const effectiveFocusedReqId = current.requirementId ?? focusedReqId;
    const message: ThreadMessage = {
      id: messageId,
      at: now,
      actor: entry.actor,
      message: safeMessage,
      ...(entry.source ? { source: entry.source } : {}),
      ...(steerId ? { steerId } : {}),
      ...(effectiveFocusedReqId ? { focusedReqId: effectiveFocusedReqId } : {}),
      ...(referencedReqIds && referencedReqIds.length > 0 ? { referencedReqIds } : {}),
      ...(anchor ? { anchor } : {}),
      ...(entry.harness?.trim() ? { harness: entry.harness.trim().slice(0, 64) } : {}),
      ...(entry.model?.trim() ? { model: entry.model.trim().slice(0, 200) } : {}),
      ...(entry.runId?.trim() ? { runId: entry.runId.trim().slice(0, 80) } : {}),
      ...(typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
        ? { durationMs: Math.round(entry.durationMs) }
        : {}),
      ...(typeof entry.toolCallsCount === "number" && Number.isFinite(entry.toolCallsCount) && entry.toolCallsCount >= 0
        ? { toolCallsCount: Math.floor(entry.toolCallsCount) }
        : {}),
      ...(entry.handoffMode ? { handoffMode: entry.handoffMode } : {}),
      ...(validatedActions && validatedActions.length > 0 ? { actions: validatedActions } : {}),
      ...(claimedAttachments && claimedAttachments.length > 0 ? { attachments: claimedAttachments } : {}),
    };

    const nextTitle =
      current.title.trim() === "" && entry.actor === "human"
        ? deriveThreadTitleFromMessage(safeMessage) ||
          (claimedAttachments ? deriveThreadTitleFromAttachments(claimedAttachments) : "") ||
          current.title
        : current.title;

    const nextRelated = mergeReqIds(current.relatedReqIds, [
      current.requirementId,
      effectiveFocusedReqId,
      ...(referencedReqIds ?? []),
      ...collectActionReqIds(validatedActions),
    ]);

    const combined = [...current.messages, message];
    const overflow = Math.max(0, combined.length - MAX_THREAD_MESSAGES);
    const evicted = overflow > 0 ? combined.slice(0, overflow) : [];
    const kept = overflow > 0 ? combined.slice(overflow) : combined;

    const next: ProjectThread = {
      ...current,
      title: nextTitle,
      revision: current.revision + 1,
      updatedAt: Math.max(current.updatedAt, now),
      relatedReqIds: nextRelated,
      messages: kept,
    };
    try {
      validateProjectThread(next, threadId);
      atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), next);
    } catch (error) {
      if (hasAttachmentIds && claimedAttachments && claimedAttachments.length > 0) {
        removeMessageAttachmentsDir(base, threadId, messageId);
      }
      throw error;
    }
    writeThreadsIndexWithUpsert(base, computeThreadSummary(next));
    for (const old of evicted) removeMessageAttachmentsDir(base, threadId, old.id);
    if (evicted.length > 0) cleanupEmptyThreadAttachmentsRoot(base, threadId);
    return { thread: next, message };
  });
}

export async function recordThreadAgentRunWithReservation(
  root: string,
  threadId: string,
  record: AgentRunRecord,
  providerSession?: { key: string; target: { harness: string; model: string } },
  rawLog?: string,
): Promise<{ thread: ProjectThread; dispatchSeq: number }> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  assertValidRunId(record.id);

  const normalizedRecord: AgentRunRecord = {
    ...record,
    threadId,
  };
  validateAgentRunRecord(normalizedRecord);

  return withProjectWriteLock(base, () => {
    const current = readThreadFromDisk(base, threadId);
    const existing = current.agentRuns.filter((r) => r.id !== normalizedRecord.id);
    const nextRuns = [...existing, normalizedRecord]
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
      .slice(-MAX_THREAD_RUNS);
    let nextProviderSessions = current.providerSessions;
    let dispatchSeq = 1;
    if (providerSession) {
      const reserved = reserveProviderSessionCursor(
        current.providerSessions,
        providerSession.key,
        providerSession.target,
        normalizedRecord.id,
      );
      nextProviderSessions = reserved.nextMap;
      dispatchSeq = reserved.dispatchSeq;
    }
    const next: ProjectThread = {
      ...current,
      revision: current.revision + 1,
      updatedAt: Date.now(),
      agentRuns: nextRuns,
      ...(nextProviderSessions ? { providerSessions: nextProviderSessions } : {}),
    };
    validateProjectThread(next, threadId);

    const runsDirRel = threadRunsRel(threadId);
    fs.mkdirSync(resolveSafePath(base, runsDirRel), { recursive: true });
    if (rawLog !== undefined) {
      const sanitized = sanitizeOutput(rawLog, MAX_RUN_LOG_BYTES).text;
      atomicWriteFile(resolveSafePath(base, `${runsDirRel}/run-${normalizedRecord.id}.log`), sanitized);
    }
    atomicWriteJson(resolveSafePath(base, `${runsDirRel}/run-${normalizedRecord.id}.json`), normalizedRecord);
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), next);
    writeThreadsIndexWithUpsert(base, computeThreadSummary(next));
    return { thread: next, dispatchSeq };
  });
}

export async function recordThreadAgentRun(
  root: string,
  threadId: string,
  record: AgentRunRecord,
  rawLog?: string,
): Promise<ProjectThread> {
  const res = await recordThreadAgentRunWithReservation(root, threadId, record, undefined, rawLog);
  return res.thread;
}

export async function reserveThreadProviderDispatch(
  root: string,
  threadId: string,
  key: string,
  target: { harness: string; model: string },
  runId: string,
): Promise<{ thread: ProjectThread; dispatchSeq: number }> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  assertValidRunId(runId);

  return withProjectWriteLock(base, () => {
    const current = readThreadFromDisk(base, threadId);
    const { nextMap, dispatchSeq } = reserveProviderSessionCursor(
      current.providerSessions,
      key,
      target,
      runId,
    );
    const next: ProjectThread = {
      ...current,
      revision: current.revision + 1,
      updatedAt: Date.now(),
      providerSessions: nextMap,
    };
    validateProjectThread(next, threadId);
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), next);
    return { thread: next, dispatchSeq };
  });
}

export async function updateThreadProviderSession(
  root: string,
  threadId: string,
  key: string,
  cursor: ProviderSessionCursor,
): Promise<{ thread: ProjectThread; applied: boolean }> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);

  return withProjectWriteLock(base, () => {
    const current = readThreadFromDisk(base, threadId);
    const { nextMap, applied } = applyProviderSessionCursor(current.providerSessions, key, cursor);
    if (!applied) {
      return { thread: current, applied: false };
    }
    const next: ProjectThread = {
      ...current,
      revision: current.revision + 1,
      updatedAt: Date.now(),
      providerSessions: nextMap,
    };
    validateProjectThread(next, threadId);
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), next);
    return { thread: next, applied: true };
  });
}

export function getThreadRunDetail(
  root: string,
  threadId: string,
  runId: string,
): { record: AgentRunRecord; log: string } {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  assertValidRunId(runId);
  const jsonPath = resolveSafePath(base, `${threadRunsRel(threadId)}/run-${runId}.json`);
  const logPath = resolveSafePath(base, `${threadRunsRel(threadId)}/run-${runId}.log`);
  const record = validateAgentRunRecord(readJsonStrict<unknown>(jsonPath, 256 * 1024));
  const log = fs.existsSync(logPath) ? readBoundedText(logPath, MAX_RUN_LOG_BYTES + 512 * 1024) : "";
  return { record, log };
}

export function getThreadRunTrace(
  root: string,
  threadId: string,
  runId: string,
  opts: { afterSeq?: number; limit?: number } = {},
): {
  record: AgentRunRecord;
  events: RunTraceEvent[];
  nextSeq: number;
  totalEvents: number;
  hasMore: boolean;
  traceAvailable: boolean;
} {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  assertValidRunId(runId);
  const runsDir = resolveSafePath(base, threadRunsRel(threadId));
  const jsonPath = resolveSafeSubpath(runsDir, base, `run-${runId}.json`);
  const tracePath = resolveSafeSubpath(runsDir, base, `run-${runId}.events.jsonl`);
  const record = validateAgentRunRecord(readJsonStrict<unknown>(jsonPath, 256 * 1024));
  const afterSeq =
    typeof opts.afterSeq === "number" && Number.isFinite(opts.afterSeq) ? Math.max(0, Math.floor(opts.afterSeq)) : 0;
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(5000, Math.floor(opts.limit))
      : 2000;

  if (!fs.existsSync(tracePath)) {
    return { record, events: [], nextSeq: 0, totalEvents: 0, hasMore: false, traceAvailable: false };
  }

  const res = readJsonlTraceIncremental<RunTraceEvent>(
    tracePath,
    MAX_RUN_TRACE_BYTES + 1024 * 1024,
    afterSeq,
    limit,
  );
  return { record, ...res, traceAvailable: true };
}

function tryParseJsonTolerant(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const noTrailingCommas = trimmed.replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(noTrailingCommas) as unknown;
  }
}

function extractRawPayload(item: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(item.payload)) {
    return item.payload;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(item)) {
    if (key === "kind" || key === "rationale" || key === "id" || key === "status") continue;
    copy[key] = val;
  }
  return copy;
}

function normalizeParsedActionItem(rawItem: unknown): ThreadActionProposal | null {
  if (!isRecord(rawItem)) return null;
  const kind = typeof rawItem.kind === "string" ? rawItem.kind.trim() : "";
  if (!(THREAD_ACTION_KINDS as readonly string[]).includes(kind)) return null;
  const rawPayload = extractRawPayload(rawItem);
  // Support alias `goal` -> `spec` if a model uses `goal` for create_requirement.
  const normalizedPayloadInput: Record<string, unknown> = { ...rawPayload };
  if (kind === "create_requirement" && normalizedPayloadInput.spec === undefined && typeof rawPayload.goal === "string") {
    normalizedPayloadInput.spec = rawPayload.goal;
    delete normalizedPayloadInput.goal;
  }
  // If flat format had `kind` for create_requirement's `reqKind` or `requirementKind`:
  if (kind === "create_requirement" && !isRecord(rawItem.payload)) {
    const reqKind =
      rawItem.requirementKind === "bug" || rawItem.reqKind === "bug"
        ? "bug"
        : rawItem.requirementKind === "feature" || rawItem.reqKind === "feature"
          ? "feature"
          : undefined;
    if (reqKind) normalizedPayloadInput.kind = reqKind;
  }

  try {
    const payload = validateThreadActionPayload(kind as ThreadActionKind, normalizedPayloadInput);
    const rationale =
      typeof rawItem.rationale === "string" && isSafeText(rawItem.rationale, 1200, true)
        ? rawItem.rationale.trim()
        : undefined;
    return {
      id: `act-${randomUUID().replace(/-/g, "").slice(0, 8)}`,
      kind: kind as ThreadActionKind,
      status: "pending",
      ...(rationale ? { rationale } : {}),
      payload,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts structured ```workbench-actions JSON proposals from an Agent reply markdown.
 * Strips matched fenced blocks that yielded >= 1 valid action; falls back gracefully on malformed JSON.
 */
export function extractThreadActions(markdown: string): {
  cleanMarkdown: string;
  actions: ThreadActionProposal[];
} {
  const actions: ThreadActionProposal[] = [];
  const spansToStrip: Array<{ start: number; end: number }> = [];

  let cursorPos = 0;
  let openStart: number | null = null;
  let bodyStart = 0;

  while (cursorPos <= markdown.length && actions.length < MAX_ACTIONS_PER_MESSAGE) {
    const nlIdx = markdown.indexOf("\n", cursorPos);
    const rawLineEnd = nlIdx === -1 ? markdown.length : nlIdx;
    const lineEnd = rawLineEnd > cursorPos && markdown[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
    const lineText = markdown.slice(cursorPos, lineEnd);
    const nextPos = nlIdx === -1 ? markdown.length + 1 : nlIdx + 1;

    if (openStart === null) {
      if (/^[ \t]*```workbench-actions[ \t]*$/.test(lineText)) {
        openStart = cursorPos;
        bodyStart = nextPos <= markdown.length ? nextPos : markdown.length;
      }
      cursorPos = nextPos;
      continue;
    }

    // Require the closing fence on its own line so triple backticks inside JSON strings
    // (such as escaped markdown code blocks in spec/message) never prematurely terminate extraction.
    if (!/^[ \t]*```[ \t]*$/.test(lineText)) {
      cursorPos = nextPos;
      continue;
    }

    const blockStart = openStart;
    const blockEnd = lineEnd;
    const body = markdown.slice(bodyStart, cursorPos);
    openStart = null;
    cursorPos = nextPos;

    let parsed: unknown;
    try {
      parsed = tryParseJsonTolerant(body);
    } catch {
      continue;
    }
    const rawList = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.actions)
        ? parsed.actions
        : null;
    if (!rawList || rawList.length === 0) continue;

    let addedFromBlock = 0;
    for (const item of rawList) {
      if (actions.length >= MAX_ACTIONS_PER_MESSAGE) break;
      const proposal = normalizeParsedActionItem(item);
      if (proposal) {
        actions.push(proposal);
        addedFromBlock++;
      }
    }
    if (addedFromBlock > 0) {
      spansToStrip.push({ start: blockStart, end: blockEnd });
    }
  }

  if (actions.length === 0 || spansToStrip.length === 0) {
    return { cleanMarkdown: markdown, actions: [] };
  }

  let cursor = 0;
  let stripped = "";
  for (const span of spansToStrip) {
    stripped += markdown.slice(cursor, span.start);
    cursor = span.end;
  }
  stripped += markdown.slice(cursor);
  const cleanMarkdown = stripped.replace(/\n{3,}/g, "\n\n").trim();
  return { cleanMarkdown, actions };
}

function locateMessageAndAction(
  thread: ProjectThread,
  messageId: string,
  actionId: string,
): { msgIdx: number; actIdx: number; message: ThreadMessage; action: ThreadActionProposal } {
  const msgIdx = thread.messages.findIndex((m) => m.id === messageId);
  if (msgIdx < 0) {
    throw new WorkbenchError("not_found", `未找到对话消息 ${messageId}`);
  }
  const message = thread.messages[msgIdx]!;
  const actions = message.actions ?? [];
  const actIdx = actions.findIndex((a) => a.id === actionId);
  if (actIdx < 0) {
    throw new WorkbenchError("not_found", `未找到操作卡片 ${actionId}`);
  }
  return { msgIdx, actIdx, message, action: actions[actIdx]! };
}

export interface ApplyThreadActionInput {
  messageId: string;
  actionId: string;
  payload?: unknown;
  confirmInvalidateApproval?: boolean;
}

export interface ApplyThreadActionOutput {
  thread: ProjectThread;
  action: ThreadActionProposal;
  requirement?: RequirementDetail;
}

export async function applyThreadAction(
  root: string,
  threadId: string,
  input: ApplyThreadActionInput,
): Promise<ApplyThreadActionOutput> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  const applyKey = `${base}::${threadId}::${input.messageId}::${input.actionId}`;
  if (activeActionApplies.has(applyKey)) {
    throw new WorkbenchError("revision_conflict", "该操作卡片正在执行中，请勿重复提交", {
      threadId,
      messageId: input.messageId,
      actionId: input.actionId,
    });
  }
  activeActionApplies.add(applyKey);

  try {
    // Phase 1: Validate thread, pending status, payload & target preconditions under lock.
    const prepared = await withProjectWriteLock(base, () => {
      const thread = readThreadFromDiskReadonly(base, threadId);
      const { action } = locateMessageAndAction(thread, input.messageId, input.actionId);
      if (action.status !== "pending") {
        throw new WorkbenchError("revision_conflict", `操作卡片 ${input.actionId} 已处于 ${action.status} 状态，不能重复执行`, {
          threadId,
          actionId: input.actionId,
          status: action.status,
        });
      }
      const finalPayload =
        input.payload !== undefined
          ? validateThreadActionPayload(action.kind, input.payload)
          : validateThreadActionPayload(action.kind, action.payload);
      return { kind: action.kind, finalPayload };
    });

    // Check requirement preconditions outside write lock (getRequirement does read-only inspection).
    let hadApprovalBeforeUpdate = false;
    let updateSpecExpectedRevision: number | undefined;
    if (prepared.kind === "add_annotation") {
      const p = prepared.finalPayload as AddAnnotationActionPayload;
      getRequirement(base, p.requirementId);
    } else if (prepared.kind === "update_spec") {
      const p = prepared.finalPayload as UpdateSpecActionPayload;
      const target = getRequirement(base, p.requirementId);
      updateSpecExpectedRevision = target.state.revision;
      if (target.state.stage === "done" || target.state.stage === "cancelled") {
        throw new WorkbenchError(
          "invalid_transition",
          `需求 ${p.requirementId} 当前处于 ${target.state.stage}，不允许直接修改规范`,
        );
      }
      hadApprovalBeforeUpdate = target.state.approval !== null;
      if ((target.state.stage === "coding" || hadApprovalBeforeUpdate) && !input.confirmInvalidateApproval) {
        throw new WorkbenchError(
          "revision_conflict",
          `需求 ${p.requirementId} 当前${target.state.stage === "coding" ? "已进入编码阶段" : "已批准方案"}，更新规范将作废既有批准，请确认后再执行或改用添加批注`,
          {
            confirmInvalidateApprovalRequired: true,
            requirementId: p.requirementId,
            stage: target.state.stage,
          },
        );
      }
    }

    // Phase 2: Invoke authoritative core engine mutations OUTSIDE lock (engine acquires withProjectWriteLock internally).
    let result: ThreadActionResult = {};
    let requirement: RequirementDetail | undefined;

    if (prepared.kind === "create_requirement") {
      const p = prepared.finalPayload as CreateRequirementActionPayload;
      const created = await createRequirement(base, {
        title: p.title,
        goal: p.spec,
        kind: p.kind,
        tier: p.tier,
      });
      requirement = created;
      result = { requirementId: created.state.id };
    } else if (prepared.kind === "add_annotation") {
      const p = prepared.finalPayload as AddAnnotationActionPayload;
      const out = await addDiscussion(base, p.requirementId, {
        actor: "human",
        mode: "refine",
        kind: "annotation",
        anchor: p.anchor,
        message: p.message,
      });
      requirement = out.detail;
      result = {
        requirementId: p.requirementId,
        discussionId: out.entry.id,
      };
    } else if (prepared.kind === "update_spec") {
      const p = prepared.finalPayload as UpdateSpecActionPayload;
      const updated = await updateSpec(base, p.requirementId, {
        specMarkdown: p.spec,
        expectedRevision: updateSpecExpectedRevision,
      });
      requirement = updated;
      result = {
        requirementId: p.requirementId,
        ...(hadApprovalBeforeUpdate && updated.state.approval === null
          ? { warning: `已更新 ${p.requirementId} 规范，原方案批准已失效并回到规划阶段` }
          : {}),
      };
    }

    // Phase 3: Persist applied status onto thread.json & index.json atomically.
    return await withProjectWriteLock(base, () => {
      const thread = readThreadFromDiskReadonly(base, threadId);
      const { msgIdx, actIdx, message, action } = locateMessageAndAction(thread, input.messageId, input.actionId);
      if (action.status !== "pending") {
        throw new WorkbenchError("revision_conflict", `操作卡片 ${input.actionId} 状态已变化`);
      }
      const now = Date.now();
      const updatedAction: ThreadActionProposal = {
        ...action,
        status: "applied",
        appliedAt: now,
        payload: prepared.finalPayload,
        result,
      };
      const nextActions = [...(message.actions ?? [])];
      nextActions[actIdx] = updatedAction;
      const nextMessages = [...thread.messages];
      nextMessages[msgIdx] = { ...message, actions: nextActions };
      const nextRelated = mergeReqIds(thread.relatedReqIds, [result.requirementId]);
      const nextThread: ProjectThread = {
        ...thread,
        revision: thread.revision + 1,
        updatedAt: now,
        relatedReqIds: nextRelated,
        messages: nextMessages,
      };
      validateProjectThread(nextThread, threadId);
      atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), nextThread);
      writeThreadsIndexWithUpsert(base, computeThreadSummary(nextThread));
      return {
        thread: nextThread,
        action: updatedAction,
        ...(requirement ? { requirement } : {}),
      };
    });
  } finally {
    activeActionApplies.delete(applyKey);
  }
}

export interface BatchApplyThreadActionItem {
  actionId: string;
  payload?: unknown;
  confirmInvalidateApproval?: boolean;
}

export interface BatchApplyThreadActionResultItem {
  actionId: string;
  ok: boolean;
  action?: ThreadActionProposal;
  requirement?: RequirementDetail;
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

export async function applyThreadActionsBatch(
  root: string,
  threadId: string,
  input: { messageId: string; items: BatchApplyThreadActionItem[] },
): Promise<{ thread: ProjectThread; results: BatchApplyThreadActionResultItem[] }> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_ACTIONS_PER_MESSAGE) {
    throw new WorkbenchError("invalid_input", "批量确认操作列表为空或超出数量上限");
  }

  let latestThread = getProjectThread(base, threadId);
  const results: BatchApplyThreadActionResultItem[] = [];
  for (const item of input.items) {
    try {
      const out = await applyThreadAction(base, threadId, {
        messageId: input.messageId,
        actionId: item.actionId,
        payload: item.payload,
        confirmInvalidateApproval: item.confirmInvalidateApproval,
      });
      latestThread = out.thread;
      results.push({
        actionId: item.actionId,
        ok: true,
        action: out.action,
        ...(out.requirement ? { requirement: out.requirement } : {}),
      });
    } catch (error) {
      if (error instanceof WorkbenchError) {
        results.push({
          actionId: item.actionId,
          ok: false,
          error: error.toJSON(),
        });
      } else {
        results.push({
          actionId: item.actionId,
          ok: false,
          error: {
            code: "execution_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
  }
  return { thread: latestThread, results };
}

export async function dismissThreadAction(
  root: string,
  threadId: string,
  input: { messageId: string; actionId: string },
): Promise<ProjectThread> {
  const base = canonicalRoot(root);
  assertInitialized(base);
  assertThreadId(threadId);
  const applyKey = `${base}::${threadId}::${input.messageId}::${input.actionId}`;
  if (activeActionApplies.has(applyKey)) {
    throw new WorkbenchError("revision_conflict", "该操作卡片正在执行中，暂不能忽略", {
      threadId,
      messageId: input.messageId,
      actionId: input.actionId,
    });
  }
  return withProjectWriteLock(base, () => {
    if (activeActionApplies.has(applyKey)) {
      throw new WorkbenchError("revision_conflict", "该操作卡片正在执行中，暂不能忽略", {
        threadId,
        messageId: input.messageId,
        actionId: input.actionId,
      });
    }
    const thread = readThreadFromDiskReadonly(base, threadId);
    const { msgIdx, actIdx, message, action } = locateMessageAndAction(thread, input.messageId, input.actionId);
    if (action.status !== "pending") {
      throw new WorkbenchError("revision_conflict", `操作卡片 ${input.actionId} 已处理`);
    }
    const now = Date.now();
    const nextAction: ThreadActionProposal = {
      ...action,
      status: "dismissed",
      dismissedAt: now,
    };
    const nextActions = [...(message.actions ?? [])];
    nextActions[actIdx] = nextAction;
    const nextMessages = [...thread.messages];
    nextMessages[msgIdx] = { ...message, actions: nextActions };
    const nextThread: ProjectThread = {
      ...thread,
      revision: thread.revision + 1,
      updatedAt: now,
      messages: nextMessages,
    };
    validateProjectThread(nextThread, threadId);
    atomicWriteJson(resolveSafePath(base, threadJsonRel(threadId)), nextThread);
    writeThreadsIndexWithUpsert(base, computeThreadSummary(nextThread));
    return nextThread;
  });
}
