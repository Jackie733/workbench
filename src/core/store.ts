import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { extractMessageRef, WorkbenchError } from "./errors.ts";
import {
  atomicWriteBuffer,
  atomicWriteFile,
  atomicWriteJson,
  canonicalRoot,
  listDirSafe,
  readBoundedBuffer,
  readBoundedText,
  readJsonlTraceIncremental,
  readJsonStrict,
  resolveSafePath,
  resolveSafeSubpath,
  withProjectWriteLock,
} from "./fs.ts";
import {
  MAX_DESIGN_BYTES,
  MAX_EVIDENCE_BYTES,
  MAX_HANDOFF_BYTES,
  MAX_ACCEPTANCE_SNAPSHOT_BYTES,
  MAX_RUN_LOG_BYTES,
  MAX_RUN_TRACE_BYTES,
  MAX_SCREENSHOT_BATCHES,
  MAX_SCREENSHOT_BYTES,
  MAX_SPEC_BYTES,
  MAX_STATE_BYTES,
  SCHEMA_VERSION,
  WORKBENCH_DIR,
  type AcceptanceArtifactStatus,
  type AcceptanceSnapshot,
  type AcceptanceSnapshotReference,
  type AgentRunRecord,
  type OutputLanguage,
  type PrivacyMode,
  type ProjectMetadata,
  type RequirementState,
  type RoutingConfig,
  DEFAULT_PROJECT_ROUTING,
  type RunContextSnapshot,
  type RunTraceEvent,
  type ScreenshotBatch,
  type ScreenshotShot,
  type UiMessageParams,
  type VerificationRecord,
} from "./types.ts";
import { normalizeOutputLanguage } from "./language.ts";
import {
  assertRequirementId,
  isSafeText,
  REQUIREMENT_ID_RE,
  THREAD_ID_RE,
  validateAgentRunRecord,
  validateAcceptanceSnapshot,
  validateMarkdownContent,
  validateProjectMetadata,
  validateProjectRoutingConfig,
  validateRequirementState,
  validateScreenshotBatch,
  validateScreenshotShot,
  validateVerificationRecord,
} from "./validate.ts";

export interface RequirementBundle {
  state: RequirementState;
  specMarkdown: string;
  designMarkdown: string;
  handoffMarkdown: string;
  designHistoryVersions: number[];
  /** Frozen acceptance artifact; null for active requirements and legacy records without an artifact. */
  acceptanceSnapshot: AcceptanceSnapshot | null;
  acceptanceSnapshotStatus: AcceptanceArtifactStatus;
  acceptanceSnapshotReason: string | null;
  acceptanceSnapshotReasonKey?: string;
  acceptanceSnapshotReasonParams?: UiMessageParams;
}

export function formatRequirementId(num: number): string {
  return `REQ-${String(num).padStart(3, "0")}`;
}

export function isProjectInitialized(root: string): boolean {
  const base = canonicalRoot(root);
  const projectPath = path.join(base, WORKBENCH_DIR, "project.json");
  return fs.existsSync(projectPath);
}

function ensureLocalGitExclude(base: string): void {
  const gitDir = path.join(base, ".git");
  if (!fs.existsSync(gitDir)) return;
  const lstat = fs.lstatSync(gitDir);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return;

  const excludePath = resolveSafePath(base, ".git/info/exclude");
  let current = "";
  if (fs.existsSync(excludePath)) {
    current = readBoundedText(excludePath, 128 * 1024);
  }
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes("/.workbench/") || lines.includes(".workbench/") || lines.includes(".workbench")) {
    return;
  }
  const suffix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  atomicWriteFile(excludePath, `${current}${suffix}/.workbench/\n`);
}

export async function initProject(
  root: string,
  options: { name?: string; privacyMode?: PrivacyMode; outputLanguage?: OutputLanguage; routing?: RoutingConfig } = {},
): Promise<ProjectMetadata> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const projectPath = resolveSafePath(base, `${WORKBENCH_DIR}/project.json`);
    if (fs.existsSync(projectPath)) {
      throw new WorkbenchError("already_initialized", "项目已经初始化过 .workbench/");
    }
    const privacyMode: PrivacyMode = options.privacyMode === "tracked" ? "tracked" : "local";
    const defaultName = path.basename(base) || "workbench-project";
    const name = options.name?.trim() ? options.name.trim() : defaultName;
    if (!isSafeText(name, 200)) {
      throw new WorkbenchError("invalid_input", "项目名称无效或过长");
    }
    const outputLanguage =
      options.outputLanguage !== undefined ? normalizeOutputLanguage(options.outputLanguage) : undefined;
    if (options.outputLanguage !== undefined && !outputLanguage) {
      throw new WorkbenchError("invalid_input", `不支持的输出语言: ${String(options.outputLanguage)}`);
    }
    const routing =
      options.routing !== undefined
        ? validateProjectRoutingConfig(options.routing)
        : structuredClone(DEFAULT_PROJECT_ROUTING);
    const now = Date.now();
    const metadata: ProjectMetadata = {
      schemaVersion: SCHEMA_VERSION,
      projectId: randomUUID(),
      name,
      nextNumber: 1,
      privacyMode,
      ...(outputLanguage ? { outputLanguage } : {}),
      ...(routing ? { routing } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
    fs.mkdirSync(itemsDir, { recursive: true });
    atomicWriteJson(projectPath, metadata);
    if (privacyMode === "local") {
      ensureLocalGitExclude(base);
    }
    return metadata;
  });
}

interface ProjectCacheEntry {
  sig: string;
  metadata: ProjectMetadata;
}

interface StateCacheEntry {
  sig: string;
  state: RequirementState;
}

interface AcceptanceSnapshotCacheEntry {
  sig: string;
  refCapturedAt: number;
  refContentDigest: string;
  snapshot: AcceptanceSnapshot;
}

interface AgentRunRecordCacheEntry {
  sig: string;
  record: AgentRunRecord;
}

interface ParentIndexCacheEntry {
  dirSig: string;
  childMap: Map<string, string[]>;
}

const PROJECT_CACHE_MAX = 128;
const STATE_CACHE_MAX = 2000;
const SNAPSHOT_CACHE_MAX = 256;
const RUN_RECORD_CACHE_MAX = 1024;
const PARENT_INDEX_CACHE_MAX = 64;

const projectCache = new Map<string, ProjectCacheEntry>();
const stateCache = new Map<string, StateCacheEntry>();
const acceptanceSnapshotCache = new Map<string, AcceptanceSnapshotCacheEntry>();
const agentRunRecordCache = new Map<string, AgentRunRecordCacheEntry>();
const parentIndexCache = new Map<string, ParentIndexCacheEntry>();

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function statSig(st: fs.Stats): string {
  return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
}

function readProjectCached(base: string): ProjectMetadata {
  const projectPath = resolveSafePath(base, `${WORKBENCH_DIR}/project.json`);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(projectPath);
  } catch (error) {
    projectCache.delete(projectPath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkbenchError("not_initialized", "项目尚未初始化 .workbench/，请先执行初始化");
    }
    throw error;
  }
  if (st.isSymbolicLink()) {
    projectCache.delete(projectPath);
    throw new WorkbenchError("symlink_not_allowed", `不允许读取符号链接: ${projectPath}`);
  }
  const sig = statSig(st);
  const cached = projectCache.get(projectPath);
  if (cached && cached.sig === sig) {
    return cached.metadata;
  }
  const raw = readJsonStrict<unknown>(projectPath, 64 * 1024);
  const metadata = validateProjectMetadata(raw);
  lruSet(projectCache, projectPath, { sig, metadata }, PROJECT_CACHE_MAX);
  return metadata;
}

export function readProject(root: string): ProjectMetadata {
  const base = canonicalRoot(root);
  return structuredClone(readProjectCached(base));
}

function readRequirementStateFromVerified(base: string, verifiedItemsDir: string, id: string): RequirementState {
  const statePath = resolveSafeSubpath(verifiedItemsDir, base, id, "state.json");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(statePath);
  } catch (error) {
    stateCache.delete(statePath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkbenchError("not_found", `未找到需求 ${id}`);
    }
    throw error;
  }
  if (st.isSymbolicLink()) {
    stateCache.delete(statePath);
    throw new WorkbenchError("symlink_not_allowed", `不允许读取符号链接: ${statePath}`);
  }
  const sig = statSig(st);
  const cached = stateCache.get(statePath);
  if (cached && cached.sig === sig) {
    return cached.state;
  }
  const state = validateRequirementState(readJsonStrict<unknown>(statePath, MAX_STATE_BYTES), id);
  lruSet(stateCache, statePath, { sig, state }, STATE_CACHE_MAX);
  return state;
}

/**
 * Lightweight reader that loads and validates only `state.json` (using stat-validated cache),
 * avoiding spec/design/handoff markdown, design history scans, and 2 MiB acceptance snapshots.
 */
export function readRequirementStateOnly(
  root: string,
  id: string,
  options: { verifiedBase?: string; verifiedItemsDir?: string; skipProjectCheck?: boolean } = {},
): RequirementState {
  const base = options.verifiedBase ?? canonicalRoot(root);
  assertRequirementId(id);
  if (!options.skipProjectCheck) {
    readProjectCached(base);
  }
  const itemsDir = options.verifiedItemsDir ?? resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  return readRequirementStateFromVerified(base, itemsDir, id);
}

export function listRequirementIds(root: string): string[] {
  const base = canonicalRoot(root);
  readProjectCached(base);
  const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  const entries = listDirSafe(itemsDir);
  return entries
    .filter((entry) => entry.isDirectory() && REQUIREMENT_ID_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** Finds direct children via an in-memory parentId index validated against `.workbench/items` stat. */
export function listChildRequirementIds(root: string, parentId: string): string[] {
  const base = canonicalRoot(root);
  const parent = assertRequirementId(parentId);
  readProjectCached(base);
  const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  let dirSt: fs.Stats;
  try {
    dirSt = fs.lstatSync(itemsDir);
  } catch {
    parentIndexCache.delete(itemsDir);
    return [];
  }
  const dirSig = statSig(dirSt);
  const cached = parentIndexCache.get(itemsDir);
  if (cached && cached.dirSig === dirSig) {
    return [...(cached.childMap.get(parent) ?? [])];
  }
  const childMap = new Map<string, string[]>();
  for (const entry of listDirSafe(itemsDir)) {
    if (!entry.isDirectory() || !REQUIREMENT_ID_RE.test(entry.name)) continue;
    try {
      const state = readRequirementStateFromVerified(base, itemsDir, entry.name);
      if (state.parentId) {
        let bucket = childMap.get(state.parentId);
        if (!bucket) {
          bucket = [];
          childMap.set(state.parentId, bucket);
        }
        bucket.push(entry.name);
      }
    } catch {
      // Corrupt records are surfaced by listRequirements; ignore them for parent lookup.
    }
  }
  for (const list of childMap.values()) {
    list.sort();
  }
  lruSet(parentIndexCache, itemsDir, { dirSig, childMap }, PARENT_INDEX_CACHE_MAX);
  return [...(childMap.get(parent) ?? [])];
}

function listDesignHistoryVersions(base: string, id: string): number[] {
  const historyDir = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/history`);
  const entries = listDirSafe(historyDir);
  const versions: number[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^design\.v(\d+)\.md$/.exec(entry.name);
    if (match) {
      versions.push(Number(match[1]));
    }
  }
  return versions.sort((a, b) => a - b);
}

export function acceptanceSnapshotPath(id: string, snapshotId: string): string {
  assertRequirementId(id);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(snapshotId)) {
    throw new WorkbenchError("invalid_input", `无效的验收快照 ID: ${snapshotId}`);
  }
  return `${WORKBENCH_DIR}/items/${id}/snapshots/acceptance-${snapshotId}.json`;
}

function snapshotRelPath(snapshotId: string): string {
  return `snapshots/acceptance-${snapshotId}.json`;
}

/** Content digest over the snapshot without its own digest field; binds the artifact to its exact bytes. */
export function computeAcceptanceSnapshotDigest(snapshot: AcceptanceSnapshot): string {
  const { contentDigest: _omitted, ...rest } = snapshot;
  return createHash("sha256").update(JSON.stringify(rest), "utf8").digest("hex");
}

export function sealAcceptanceSnapshot(snapshot: AcceptanceSnapshot): AcceptanceSnapshot {
  const unsigned: AcceptanceSnapshot = { ...snapshot, contentDigest: "0".repeat(64) };
  const digest = computeAcceptanceSnapshotDigest(unsigned);
  return { ...snapshot, contentDigest: digest };
}

export interface LoadedAcceptanceSnapshot {
  snapshot: AcceptanceSnapshot | null;
  status: "none" | "available" | "missing" | "corrupt";
  reason: string | null;
  reasonKey?: string;
  reasonParams?: UiMessageParams;
}

export function loadAcceptanceSnapshotForState(base: string, state: RequirementState): LoadedAcceptanceSnapshot {
  return loadAcceptanceSnapshot(base, state);
}

function loadAcceptanceSnapshot(base: string, state: RequirementState): LoadedAcceptanceSnapshot {
  const ref = state.acceptance?.snapshot;
  if (!ref) return { snapshot: null, status: "none", reason: null };
  if (ref.path !== snapshotRelPath(ref.id)) {
    // References must stay inside this requirement's storage; never resolve caller-controlled paths.
    return {
      snapshot: null,
      status: "corrupt",
      reason: "验收快照引用路径无效",
      reasonKey: "core.evidence.invalidPath",
    };
  }
  const filePath = resolveSafePath(base, acceptanceSnapshotPath(state.id, ref.id));
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    acceptanceSnapshotCache.delete(filePath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        snapshot: null,
        status: "missing",
        reason: "验收证据文件不存在，历史 Diff 不可用",
        reasonKey: "core.evidence.fileMissing",
      };
    }
    return {
      snapshot: null,
      status: "corrupt",
      reason: error instanceof WorkbenchError ? error.message : "验收证据文件无法解析",
      reasonKey: "core.evidence.unreadable",
    };
  }
  if (st.isSymbolicLink()) {
    acceptanceSnapshotCache.delete(filePath);
    return {
      snapshot: null,
      status: "corrupt",
      reason: `不允许读取符号链接: ${filePath}`,
      reasonKey: "core.evidence.unreadable",
    };
  }
  const sig = statSig(st);
  const cached = acceptanceSnapshotCache.get(filePath);
  let parsed: AcceptanceSnapshot;
  if (
    cached &&
    cached.sig === sig &&
    cached.refCapturedAt === ref.capturedAt &&
    cached.refContentDigest === ref.contentDigest &&
    cached.snapshot.requirementId === state.id
  ) {
    parsed = cached.snapshot;
  } else {
    try {
      parsed = validateAcceptanceSnapshot(
        readJsonStrict<unknown>(filePath, MAX_ACCEPTANCE_SNAPSHOT_BYTES),
        state.id,
      );
      if (parsed.contentDigest !== computeAcceptanceSnapshotDigest(parsed)) {
        acceptanceSnapshotCache.delete(filePath);
        return {
          snapshot: null,
          status: "corrupt",
          reason: "验收证据内容摘要校验失败",
          reasonKey: "core.evidence.digestMismatch",
        };
      }
      if (parsed.capturedAt !== ref.capturedAt || parsed.contentDigest !== ref.contentDigest) {
        acceptanceSnapshotCache.delete(filePath);
        return {
          snapshot: null,
          status: "corrupt",
          reason: "验收证据与验收引用记录不一致",
          reasonKey: "core.evidence.refMismatch",
        };
      }
      lruSet(
        acceptanceSnapshotCache,
        filePath,
        { sig, refCapturedAt: ref.capturedAt, refContentDigest: ref.contentDigest, snapshot: parsed },
        SNAPSHOT_CACHE_MAX,
      );
    } catch (error) {
      acceptanceSnapshotCache.delete(filePath);
      const refMsg = extractMessageRef(error);
      const message = error instanceof WorkbenchError ? error.message : "验收证据文件无法解析";
      return {
        snapshot: null,
        status: "corrupt",
        reason: message,
        reasonKey: refMsg?.key ?? "core.evidence.unreadable",
        ...(refMsg?.params ? { reasonParams: refMsg.params } : {}),
      };
    }
  }
  if (parsed.screenshots && parsed.screenshots.length > 0) {
    const itemDir = resolveSafePath(base, `${WORKBENCH_DIR}/items/${state.id}`);
    for (const batch of parsed.screenshots) {
      for (const shot of batch.shots) {
        const shotPath = resolveSafeSubpath(itemDir, base, shot.path);
        if (!fs.existsSync(shotPath)) {
          return {
            snapshot: null,
            status: "missing",
            reason: `验收快照引用的截图文件缺失: ${shot.id}`,
            reasonKey: "core.evidence.screenshotMissing",
            reasonParams: { shotId: shot.id },
          };
        }
      }
    }
  }
  return { snapshot: parsed, status: "available", reason: null };
}

export function readRequirementBundle(root: string, id: string): RequirementBundle {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  readProjectCached(base);

  const itemsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items`);
  const state = readRequirementStateFromVerified(base, itemsDir, id);
  const itemDir = resolveSafeSubpath(itemsDir, base, id);
  const specPath = resolveSafeSubpath(itemDir, base, "spec.md");
  const specMarkdown = fs.existsSync(specPath)
    ? validateMarkdownContent(readBoundedText(specPath, MAX_SPEC_BYTES), "spec", true)
    : "";
  const designPath = resolveSafeSubpath(itemDir, base, "design.md");
  const designMarkdown = fs.existsSync(designPath)
    ? validateMarkdownContent(readBoundedText(designPath, MAX_DESIGN_BYTES), "design", true)
    : "";
  const handoffPath = resolveSafeSubpath(itemDir, base, "handoff.md");
  const handoffMarkdown = fs.existsSync(handoffPath)
    ? validateMarkdownContent(readBoundedText(handoffPath, MAX_HANDOFF_BYTES), "handoff", true)
    : "";
  const designHistoryVersions = listDesignHistoryVersions(base, id);
  const loaded = loadAcceptanceSnapshot(base, state);

  return {
    state,
    specMarkdown,
    designMarkdown,
    handoffMarkdown,
    designHistoryVersions,
    acceptanceSnapshot: loaded.snapshot,
    acceptanceSnapshotStatus: loaded.status,
    acceptanceSnapshotReason: loaded.reason,
    ...(loaded.reasonKey ? { acceptanceSnapshotReasonKey: loaded.reasonKey } : {}),
    ...(loaded.reasonParams ? { acceptanceSnapshotReasonParams: loaded.reasonParams } : {}),
  };
}

export function readDesignHistory(root: string, id: string, version: number): string {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new WorkbenchError("invalid_input", `无效的方案版本号: ${version}`);
  }
  const historyPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/history/design.v${version}.md`);
  if (!fs.existsSync(historyPath)) {
    throw new WorkbenchError("not_found", `未找到 ${id} 的方案版本 v${version}`);
  }
  return validateMarkdownContent(readBoundedText(historyPath, MAX_DESIGN_BYTES), "design", true);
}

export function readVerificationEvidence(
  root: string,
  id: string,
  verificationId: string,
): { record: VerificationRecord; log: string } {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(verificationId)) {
    throw new WorkbenchError("invalid_input", `无效的验证记录 ID: ${verificationId}`);
  }
  const jsonPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/evidence/verify-${verificationId}.json`);
  const logPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/evidence/verify-${verificationId}.log`);
  const record = validateVerificationRecord(readJsonStrict<unknown>(jsonPath, 128 * 1024));
  const log = fs.existsSync(logPath) ? readBoundedText(logPath, MAX_EVIDENCE_BYTES) : "";
  return { record, log };
}

export function readRequirementScreenshot(
  root: string,
  id: string,
  shotId: string,
): { batch: ScreenshotBatch; shot: ScreenshotShot; bytes: Buffer } {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  if (typeof shotId !== "string" || !/^S-[A-Za-z0-9-]{1,64}$/.test(shotId)) {
    throw new WorkbenchError("invalid_input", `无效的截图 ID: ${String(shotId)}`);
  }
  const state = readRequirementStateOnly(base, id, { verifiedBase: base });
  for (const batch of state.screenshotBatches ?? []) {
    const shot = batch.shots.find((item) => item.id === shotId);
    if (!shot) continue;
    const validated = validateScreenshotShot(shot);
    const expectedRel = `screenshots/shot-${validated.id}.png`;
    if (validated.path !== expectedRel) {
      throw new WorkbenchError("corrupt_record", "截图路径与截图 ID 不一致");
    }
    const filePath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/${expectedRel}`);
    const bytes = readBoundedBuffer(filePath, MAX_SCREENSHOT_BYTES);
    return { batch, shot: validated, bytes };
  }
  throw new WorkbenchError("not_found", `未找到截图 ${shotId}`);
}

const RUN_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function assertValidRunId(runId: string): void {
  if (!RUN_TOKEN_RE.test(runId)) {
    throw new WorkbenchError("invalid_input", `无效的运行记录 ID: ${runId}`);
  }
}

export function readAgentRun(
  root: string,
  id: string,
  runId: string,
): { record: AgentRunRecord; log: string } {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  assertValidRunId(runId);
  const jsonPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs/run-${runId}.json`);
  const logPath = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs/run-${runId}.log`);
  const record = validateAgentRunRecord(readJsonStrict<unknown>(jsonPath, 256 * 1024));
  const log = fs.existsSync(logPath) ? readBoundedText(logPath, MAX_RUN_LOG_BYTES + 512 * 1024) : "";
  return { record, log };
}

function readAgentRunRecordCached(filePath: string): AgentRunRecord {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) {
    agentRunRecordCache.delete(filePath);
    throw new WorkbenchError("symlink_not_allowed", `不允许读取符号链接: ${filePath}`);
  }
  const sig = statSig(st);
  const cached = agentRunRecordCache.get(filePath);
  if (cached && cached.sig === sig) {
    return cached.record;
  }
  const rec = validateAgentRunRecord(readJsonStrict<unknown>(filePath, 256 * 1024));
  lruSet(agentRunRecordCache, filePath, { sig, record: rec }, RUN_RECORD_CACHE_MAX);
  return rec;
}

export function listAgentRuns(root: string, id: string, options: { strict?: boolean } = {}): AgentRunRecord[] {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  const state = readRequirementStateOnly(base, id, { verifiedBase: base });
  const byId = new Map<string, AgentRunRecord>();
  for (const r of state.agentRuns ?? []) {
    byId.set(r.id, r);
  }
  const runsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs`);
  let entries: fs.Dirent[];
  try {
    entries = options.strict ? fs.readdirSync(runsDir, { withFileTypes: true }) : listDirSafe(runsDir);
  } catch (error) {
    if (!options.strict) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") entries = [];
    else throw new WorkbenchError("corrupt_record", "无法核实需求运行记录", { requirementId: id });
  }
  for (const entry of entries) {
    if (!entry.name.startsWith("run-") || !entry.name.endsWith(".json") || (!options.strict && !entry.isFile())) continue;
    // Context snapshots share the directory, but are not run metadata.
    if (entry.name.endsWith(".context.json")) continue;
    try {
      const filePath = resolveSafeSubpath(runsDir, base, entry.name);
      const rec = options.strict
        ? validateAgentRunRecord(readJsonStrict<unknown>(filePath, 256 * 1024))
        : readAgentRunRecordCached(filePath);
      if (options.strict && entry.name !== `run-${rec.id}.json`) {
        throw new WorkbenchError("corrupt_record", "运行文件名与记录 ID 不一致");
      }
      const prev = byId.get(rec.id);
      // Safety checks must retain a running record from either source, even when they disagree.
      if (options.strict && prev?.status === "running") continue;
      if (!prev || (options.strict && rec.status === "running") ||
          (prev.status === "running" && rec.status !== "running") || rec.endedAt !== null) {
        byId.set(rec.id, rec);
      }
    } catch (error) {
      if (options.strict) {
        throw new WorkbenchError("corrupt_record", "需求运行记录损坏，无法安全归档", { requirementId: id, runFile: entry.name });
      }
      // Ordinary history listing still skips unreadable or partial metadata safely.
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

export function readAgentRunTrace(
  root: string,
  id: string,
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
  assertRequirementId(id);
  assertValidRunId(runId);
  const runsDir = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs`);
  const jsonPath = resolveSafeSubpath(runsDir, base, `run-${runId}.json`);
  const tracePath = resolveSafeSubpath(runsDir, base, `run-${runId}.events.jsonl`);
  const record = readAgentRunRecordCached(jsonPath);
  const afterSeq = typeof opts.afterSeq === "number" && Number.isFinite(opts.afterSeq) ? Math.max(0, Math.floor(opts.afterSeq)) : 0;
  const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.min(5000, Math.floor(opts.limit)) : 2000;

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

export function writeAgentRunContext(
  root: string,
  id: string,
  runId: string,
  snapshot: RunContextSnapshot,
): string {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  assertValidRunId(runId);
  const relPath = `runs/run-${runId}.context.json`;
  const target = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/${relPath}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  atomicWriteJson(target, snapshot);
  return relPath;
}

export function readAgentRunContext(
  root: string,
  id: string,
  runId: string,
): RunContextSnapshot | null {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  assertValidRunId(runId);
  const target = resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}/runs/run-${runId}.context.json`);
  if (!fs.existsSync(target)) return null;
  return readJsonStrict<RunContextSnapshot>(target, 2 * 1024 * 1024);
}

export function pruneProjectRunTraces(
  root: string,
  olderThanDays: number,
  activeRunIds: Set<string> = new Set(),
  now = Date.now(),
): { deletedFiles: number; freedBytes: number; scannedRuns: number } {
  const base = canonicalRoot(root);
  const safeDays = Math.max(1, Math.min(3650, Math.floor(olderThanDays)));
  const cutoffMs = now - safeDays * 86_400_000;
  let deletedFiles = 0;
  let freedBytes = 0;
  let scannedRuns = 0;

  const pruneRunsDir = (runsRel: string) => {
    const runsDir = resolveSafePath(base, runsRel);
    for (const entry of listDirSafe(runsDir)) {
      if (!entry.isFile() || !entry.name.startsWith("run-") || !entry.name.endsWith(".json")) continue;
      scannedRuns++;
      try {
        const jsonPath = resolveSafePath(base, `${runsRel}/${entry.name}`);
        const rec = validateAgentRunRecord(readJsonStrict<unknown>(jsonPath, 256 * 1024));
        if (rec.status === "running" || activeRunIds.has(rec.id)) continue;
        const finishTs = rec.endedAt ?? rec.startedAt;
        if (finishTs >= cutoffMs) continue;
        for (const ext of [".events.jsonl", ".log", ".context.json"]) {
          const heavyRel = `${runsRel}/run-${rec.id}${ext}`;
          const heavyPath = resolveSafePath(base, heavyRel);
          if (!fs.existsSync(heavyPath)) continue;
          const st = fs.lstatSync(heavyPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          fs.rmSync(heavyPath, { force: true });
          deletedFiles++;
          freedBytes += st.size;
        }
      } catch {
        // Skip corrupt/unreadable run entries safely.
      }
    }
  };

  let reqIds: string[] = [];
  try {
    reqIds = listRequirementIds(base);
  } catch {
    return { deletedFiles: 0, freedBytes: 0, scannedRuns: 0 };
  }

  for (const id of reqIds) {
    pruneRunsDir(`${WORKBENCH_DIR}/items/${id}/runs`);
  }

  const threadsDir = resolveSafePath(base, `${WORKBENCH_DIR}/threads`);
  for (const entry of listDirSafe(threadsDir)) {
    if (!entry.isDirectory() || !THREAD_ID_RE.test(entry.name)) continue;
    pruneRunsDir(`${WORKBENCH_DIR}/threads/${entry.name}/runs`);
  }

  return { deletedFiles, freedBytes, scannedRuns };
}

export async function createRequirementFiles(
  root: string,
  build: (id: string, now: number) => { state: RequirementState; specMarkdown: string; designMarkdown: string },
): Promise<RequirementBundle> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const projectPath = resolveSafePath(base, `${WORKBENCH_DIR}/project.json`);
    const project = readProject(base);
    let num = project.nextNumber;
    let id = formatRequirementId(num);
    while (fs.existsSync(resolveSafePath(base, `${WORKBENCH_DIR}/items/${id}`))) {
      num += 1;
      id = formatRequirementId(num);
    }
    const now = Date.now();
    const { state, specMarkdown, designMarkdown } = build(id, now);
    validateRequirementState(state, id);

    const itemRel = `${WORKBENCH_DIR}/items/${id}`;
    const itemDir = resolveSafePath(base, itemRel);
    fs.mkdirSync(itemDir, { recursive: true });
    fs.mkdirSync(resolveSafePath(base, `${itemRel}/history`), { recursive: true });
    fs.mkdirSync(resolveSafePath(base, `${itemRel}/evidence`), { recursive: true });
    fs.mkdirSync(resolveSafePath(base, `${itemRel}/runs`), { recursive: true });

    atomicWriteFile(resolveSafePath(base, `${itemRel}/spec.md`), specMarkdown);
    atomicWriteFile(resolveSafePath(base, `${itemRel}/design.md`), designMarkdown);
    const writtenStatePath = resolveSafePath(base, `${itemRel}/state.json`);
    atomicWriteJson(writtenStatePath, state);
    stateCache.delete(writtenStatePath);
    parentIndexCache.delete(resolveSafePath(base, `${WORKBENCH_DIR}/items`));

    const updatedProject: ProjectMetadata = {
      ...project,
      nextNumber: num + 1,
      updatedAt: now,
    };
    atomicWriteJson(projectPath, updatedProject);
    projectCache.delete(projectPath);

    return {
      state,
      specMarkdown,
      designMarkdown,
      handoffMarkdown: "",
      designHistoryVersions: [],
      acceptanceSnapshot: null,
      acceptanceSnapshotStatus: "none",
      acceptanceSnapshotReason: null,
    };
  });
}

export interface RequirementMutationResult {
  state: RequirementState;
  specMarkdown?: string;
  designMarkdown?: string;
  handoffMarkdown?: string;
  snapshotDesignVersion?: number;
  snapshotSpecRevision?: number;
  evidenceWrite?: { record: VerificationRecord; rawLog: string };
  runWrite?: { record: AgentRunRecord; rawLog?: string };
  /** Screenshot batch metadata plus PNG bytes; written before the new state is published. */
  screenshotWrite?: { batch: ScreenshotBatch; files: Array<{ shotId: string; bytes: Buffer }> };
  /** Immutable acceptance artifact; written before the new state is published. */
  acceptanceSnapshotWrite?: { snapshot: AcceptanceSnapshot };
}

export async function mutateRequirement(
  root: string,
  id: string,
  expectedRevision: number | undefined,
  mutator: (bundle: RequirementBundle, now: number) => RequirementMutationResult | Promise<RequirementMutationResult>,
): Promise<RequirementBundle> {
  const base = canonicalRoot(root);
  assertRequirementId(id);
  return withProjectWriteLock(base, async () => {
    const bundle = readRequirementBundle(base, id);
    if (expectedRevision !== undefined && bundle.state.revision !== expectedRevision) {
      throw new WorkbenchError(
        "revision_conflict",
        `需求 ${id} 已被更新（当前修订 ${bundle.state.revision}，预期修订 ${expectedRevision}），请刷新后重试`,
        {
          requirementId: id,
          expectedRevision,
          currentRevision: bundle.state.revision,
        },
      );
    }

    const wasArchived = bundle.state.archivedAt !== undefined;
    const runningIds = wasArchived
      ? new Set((bundle.state.agentRuns ?? []).filter((run) => run.status === "running").map((run) => run.id))
      : null;
    const now = Date.now();
    const result = await mutator(bundle, now);
    const nextState: RequirementState = {
      ...result.state,
      revision: bundle.state.revision + 1,
      updatedAt: now,
    };
    if (nextState.archivedAt !== undefined &&
      !(nextState.stage === "cancelled" || (nextState.stage === "done" && nextState.acceptance))) {
      throw new WorkbenchError("invalid_transition", "已归档需求不能重新进入开发阶段，请先恢复");
    }
    if (runningIds) {
      if ((nextState.agentRuns ?? []).some((run) => run.status === "running" && !runningIds.has(run.id)) ||
        (result.runWrite?.record.status === "running" && !runningIds.has(result.runWrite.record.id))) {
        throw new WorkbenchError("invalid_transition", "已归档需求不能启动新运行，请先恢复");
      }
    }
    const itemRel = `${WORKBENCH_DIR}/items/${id}`;

    let stateForWrite = nextState;
    let screenshotFiles: Array<{ relPath: string; bytes: Buffer }> = [];
    let removedScreenshotPaths: string[] = [];
    if (result.screenshotWrite) {
      const batch = validateScreenshotBatch(result.screenshotWrite.batch);
      const existingBatches = bundle.state.screenshotBatches ?? [];
      if (existingBatches.some((item) => item.id === batch.id)) {
        throw new WorkbenchError("invalid_input", `截图批次 ID 已存在: ${batch.id}`);
      }
      const existingShotIds = new Set(existingBatches.flatMap((item) => item.shots.map((shot) => shot.id)));
      for (const shot of batch.shots) {
        if (existingShotIds.has(shot.id)) {
          throw new WorkbenchError("invalid_input", `截图 ID 已存在: ${shot.id}`);
        }
      }
      const currentBatches = nextState.screenshotBatches ?? [];
      const nextBatches = currentBatches.some((item) => item.id === batch.id)
        ? currentBatches
        : [...currentBatches, batch];
      const overflow = Math.max(0, nextBatches.length - MAX_SCREENSHOT_BATCHES);
      const dropped = nextBatches.slice(0, overflow);
      const kept = nextBatches.slice(overflow);
      const keptShotPaths = new Set(kept.flatMap((item) => item.shots.map((shot) => shot.path)));
      removedScreenshotPaths = dropped
        .flatMap((item) => item.shots.map((shot) => shot.path))
        .filter((shotPath) => !keptShotPaths.has(shotPath));
      stateForWrite = { ...nextState, screenshotBatches: kept };

      const shotById = new Map(batch.shots.map((shot) => [shot.id, shot]));
      const written = new Set<string>();
      for (const file of result.screenshotWrite.files) {
        const shot = shotById.get(file.shotId);
        if (!shot) {
          throw new WorkbenchError("invalid_input", `截图文件引用了批次中不存在的截图: ${file.shotId}`);
        }
        if (written.has(shot.id)) {
          throw new WorkbenchError("invalid_input", `截图文件重复写入: ${shot.id}`);
        }
        written.add(shot.id);
        if (file.bytes.length !== shot.sizeBytes) {
          throw new WorkbenchError("invalid_input", `截图 ${shot.id} 的字节数与元数据不一致`);
        }
        if (file.bytes.length > MAX_SCREENSHOT_BYTES) {
          throw new WorkbenchError("invalid_input", `截图 ${shot.id} 超出单张大小上限`);
        }
        screenshotFiles.push({ relPath: shot.path, bytes: file.bytes });
      }
    }
    validateRequirementState(stateForWrite, id);
    const nextSpec = result.specMarkdown ?? bundle.specMarkdown;
    const nextDesign = result.designMarkdown ?? bundle.designMarkdown;
    const nextHandoff = result.handoffMarkdown ?? bundle.handoffMarkdown;

    if (result.evidenceWrite) {
      const { record, rawLog } = result.evidenceWrite;
      const jsonPath = resolveSafePath(base, `${itemRel}/evidence/verify-${record.id}.json`);
      const logPath = resolveSafePath(base, `${itemRel}/evidence/verify-${record.id}.log`);
      if (fs.existsSync(jsonPath) || fs.existsSync(logPath)) {
        throw new WorkbenchError("invalid_input", `验证证据 ID 已存在: ${record.id}`);
      }
      atomicWriteFile(logPath, rawLog);
      atomicWriteJson(jsonPath, record);
    }

    if (result.runWrite) {
      const { record, rawLog } = result.runWrite;
      const jsonPath = resolveSafePath(base, `${itemRel}/runs/run-${record.id}.json`);
      const logPath = resolveSafePath(base, `${itemRel}/runs/run-${record.id}.log`);
      if (rawLog !== undefined) {
        atomicWriteFile(logPath, rawLog);
      }
      atomicWriteJson(jsonPath, record);
    }

    if (screenshotFiles.length > 0) {
      for (const file of screenshotFiles) {
        const targetPath = resolveSafePath(base, `${itemRel}/${file.relPath}`);
        if (fs.existsSync(targetPath)) {
          throw new WorkbenchError("invalid_input", `截图文件已存在: ${file.relPath}`);
        }
        atomicWriteBuffer(targetPath, file.bytes);
      }
    }
    if (removedScreenshotPaths.length > 0) {
      for (const relPath of removedScreenshotPaths) {
        const targetPath = resolveSafePath(base, `${itemRel}/${relPath}`);
        try {
          fs.rmSync(targetPath, { force: true });
        } catch {
          // Old evidence cleanup is best effort; metadata trimming remains authoritative.
        }
      }
    }

    if (result.specMarkdown !== undefined) {
      atomicWriteFile(resolveSafePath(base, `${itemRel}/spec.md`), result.specMarkdown);
    }
    if (result.designMarkdown !== undefined) {
      atomicWriteFile(resolveSafePath(base, `${itemRel}/design.md`), result.designMarkdown);
    }
    if (result.handoffMarkdown !== undefined) {
      atomicWriteFile(resolveSafePath(base, `${itemRel}/handoff.md`), result.handoffMarkdown);
    }
    if (result.snapshotDesignVersion !== undefined) {
      const histPath = resolveSafePath(base, `${itemRel}/history/design.v${result.snapshotDesignVersion}.md`);
      if (!fs.existsSync(histPath)) {
        atomicWriteFile(histPath, nextDesign);
      }
    }
    if (result.snapshotSpecRevision !== undefined) {
      const specHistPath = resolveSafePath(base, `${itemRel}/history/spec.v${result.snapshotSpecRevision}.md`);
      if (!fs.existsSync(specHistPath)) {
        atomicWriteFile(specHistPath, nextSpec);
      }
    }

    let publishedState = stateForWrite;
    let sealedSnapshot: AcceptanceSnapshot | null = null;
    if (result.acceptanceSnapshotWrite) {
      const snapshot = sealAcceptanceSnapshot(result.acceptanceSnapshotWrite.snapshot);
      validateAcceptanceSnapshot(snapshot, id);
      const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > MAX_ACCEPTANCE_SNAPSHOT_BYTES) {
        throw new WorkbenchError("invalid_input", "验收证据快照超出存储上限，无法安全固化");
      }
      if (!nextState.acceptance) {
        throw new WorkbenchError("invalid_input", "只有人类验收操作可以固化验收证据快照");
      }
      const artifactPath = resolveSafePath(base, acceptanceSnapshotPath(id, snapshot.id));
      if (fs.existsSync(artifactPath)) {
        throw new WorkbenchError("invalid_input", `验收证据快照 ID 已存在: ${snapshot.id}`);
      }
      const reference: AcceptanceSnapshotReference = {
        id: snapshot.id,
        path: snapshotRelPath(snapshot.id),
        schemaVersion: snapshot.schemaVersion,
        capturedAt: snapshot.capturedAt,
        contentDigest: snapshot.contentDigest,
        sizeBytes: bytes,
      };
      publishedState = {
        ...stateForWrite,
        acceptance: { ...nextState.acceptance, snapshot: reference },
      };
      validateRequirementState(publishedState, id);
      atomicWriteFile(artifactPath, serialized);
      sealedSnapshot = snapshot;
    }

    const publishedStatePath = resolveSafePath(base, `${itemRel}/state.json`);
    atomicWriteJson(publishedStatePath, publishedState);
    stateCache.delete(publishedStatePath);
    if (publishedState.parentId !== bundle.state.parentId) {
      parentIndexCache.delete(resolveSafePath(base, `${WORKBENCH_DIR}/items`));
    }

    return {
      state: publishedState,
      specMarkdown: nextSpec,
      designMarkdown: nextDesign,
      handoffMarkdown: nextHandoff,
      designHistoryVersions: listDesignHistoryVersions(base, id),
      acceptanceSnapshot: publishedState.acceptance ? (sealedSnapshot ?? bundle.acceptanceSnapshot) : null,
      acceptanceSnapshotStatus: publishedState.acceptance
        ? sealedSnapshot
          ? "available"
          : bundle.acceptanceSnapshotStatus
        : "none",
      acceptanceSnapshotReason: publishedState.acceptance
        ? sealedSnapshot
          ? null
          : bundle.acceptanceSnapshotReason
        : null,
    };
  });
}
