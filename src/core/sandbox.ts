import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorkbenchError } from "./errors.ts";
import { atomicWriteJson, canonicalRoot, readJsonStrict, withFileLockSync } from "./fs.ts";
import { assertRequirementId } from "./validate.ts";
import { isRecord, isSafeText, REQUIREMENT_ID_RE, SHA256_RE } from "./validate/primitives.ts";
import { GIT_BRANCH_RE } from "./validate/git.ts";

export interface SandboxRecord {
  projectRoot: string;
  requirementId: string;
  worktreePath: string;
  branch: string;
  baseHead?: string;
  /** Latest codeSnapshotHash recorded right after a clean, non-overlapping main-baseline sync in `done` stage. */
  lastCleanSyncFingerprint?: string;
  /** Acceptance codeSnapshotHash bound to `lastCleanSyncFingerprint` so stale clean-sync tokens cannot span re-acceptances. */
  lastCleanSyncAcceptedHash?: string;
  /** Status of optional project worktree setupScript execution. */
  setupStatus?: "ok" | "failed" | "skipped";
  setupError?: string;
  /** Gitignored local config files copied into this worktree on creation. */
  copiedFiles?: string[];
  createdAt: number;
}

function resolveHubBaseDir(): string {
  const custom = process.env.WORKBENCH_HUB_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".workbench-hub");
}

export function sandboxRegistryPath(): string {
  return path.join(resolveHubBaseDir(), "evolution", "sandboxes.json");
}

export function sandboxLockPath(): string {
  return path.join(resolveHubBaseDir(), "evolution", ".sandboxes.lock");
}

export function sandboxKey(projectRoot: string, requirementId: string): string {
  assertRequirementId(requirementId);
  return `${canonicalRoot(projectRoot)}::${requirementId}`;
}

export function withSandboxLockSync<T>(fn: () => T): T {
  return withFileLockSync(sandboxLockPath(), fn);
}

interface SandboxesCacheEntry {
  filePath: string;
  sig: string;
  records: Record<string, SandboxRecord>;
}

let sandboxesCache: SandboxesCacheEntry | null = null;

function cloneSandboxRecords(records: Record<string, SandboxRecord>): Record<string, SandboxRecord> {
  const out: Record<string, SandboxRecord> = {};
  for (const [k, v] of Object.entries(records)) {
    out[k] = v.copiedFiles ? { ...v, copiedFiles: [...v.copiedFiles] } : { ...v };
  }
  return out;
}

function readSandboxesCached(): Readonly<Record<string, SandboxRecord>> {
  const filePath = sandboxRegistryPath();
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    sandboxesCache = null;
    return {};
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (sandboxesCache && sandboxesCache.filePath === filePath && sandboxesCache.sig === sig) {
    return sandboxesCache.records;
  }
  try {
    const raw = readJsonStrict<Record<string, unknown>>(filePath, 256 * 1024);
    const out: Record<string, SandboxRecord> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as Partial<SandboxRecord>;
      if (
        typeof rec.projectRoot === "string" &&
        typeof rec.requirementId === "string" &&
        typeof rec.worktreePath === "string" &&
        typeof rec.branch === "string" &&
        typeof rec.createdAt === "number"
      ) {
        out[k] = {
          projectRoot: rec.projectRoot,
          requirementId: rec.requirementId,
          worktreePath: rec.worktreePath,
          branch: rec.branch,
          ...(typeof rec.baseHead === "string" ? { baseHead: rec.baseHead } : {}),
          ...(typeof rec.lastCleanSyncFingerprint === "string"
            ? { lastCleanSyncFingerprint: rec.lastCleanSyncFingerprint }
            : {}),
          ...(typeof rec.lastCleanSyncAcceptedHash === "string"
            ? { lastCleanSyncAcceptedHash: rec.lastCleanSyncAcceptedHash }
            : {}),
          ...(rec.setupStatus === "ok" || rec.setupStatus === "failed" || rec.setupStatus === "skipped"
            ? { setupStatus: rec.setupStatus }
            : {}),
          ...(typeof rec.setupError === "string" ? { setupError: rec.setupError } : {}),
          ...(Array.isArray(rec.copiedFiles)
            ? { copiedFiles: rec.copiedFiles.filter((f): f is string => typeof f === "string") }
            : {}),
          createdAt: rec.createdAt,
        };
      }
    }
    sandboxesCache = { filePath, sig, records: out };
    return out;
  } catch (error) {
    sandboxesCache = null;
    if (error instanceof WorkbenchError && error.code === "not_found") {
      return {};
    }
    return {};
  }
}

export function readSandboxes(): Record<string, SandboxRecord> {
  return cloneSandboxRecords(readSandboxesCached());
}

const SANDBOX_RECORD_FIELDS: Record<string, true> = {
  projectRoot: true, requirementId: true, worktreePath: true, branch: true, createdAt: true,
  baseHead: true, lastCleanSyncFingerprint: true, lastCleanSyncAcceptedHash: true,
  setupStatus: true, setupError: true, copiedFiles: true,
};

/** Strict read-only projection; malformed or inaccessible registries never prove absence. */
export function inspectRequirementSandboxRegistration(
  projectRoot: string,
  requirementId: string,
): { status: "none" | "registered" | "missing" | "unknown"; branch?: string } {
  const key = sandboxKey(projectRoot, requirementId);
  let raw: unknown;
  try {
    raw = readJsonStrict<unknown>(sandboxRegistryPath(), 256 * 1024);
  } catch (error) {
    return { status: error instanceof WorkbenchError && error.code === "not_found" ? "none" : "unknown" };
  }
  if (!isRecord(raw)) return { status: "unknown" };
  for (const [recordKey, record] of Object.entries(raw)) {
    if (!isRecord(record) || Object.keys(record).some((field) => !Object.hasOwn(SANDBOX_RECORD_FIELDS, field)) ||
      !isSafeText(record.projectRoot, 4096) || !path.isAbsolute(record.projectRoot) || path.resolve(record.projectRoot) !== record.projectRoot ||
      !isSafeText(record.worktreePath, 4096) || !path.isAbsolute(record.worktreePath) || path.resolve(record.worktreePath) !== record.worktreePath ||
      typeof record.requirementId !== "string" || !REQUIREMENT_ID_RE.test(record.requirementId) ||
      recordKey !== `${record.projectRoot}::${record.requirementId}` ||
      typeof record.branch !== "string" || !GIT_BRANCH_RE.test(record.branch) || record.branch.includes("//") || record.branch === "HEAD" ||
      !Number.isSafeInteger(record.createdAt) || (record.createdAt as number) < 0 ||
      (record.baseHead !== undefined && (typeof record.baseHead !== "string" || !/^[0-9a-f]{40,64}$/i.test(record.baseHead))) ||
      (record.lastCleanSyncFingerprint !== undefined && (typeof record.lastCleanSyncFingerprint !== "string" || !SHA256_RE.test(record.lastCleanSyncFingerprint))) ||
      (record.lastCleanSyncAcceptedHash !== undefined && (typeof record.lastCleanSyncAcceptedHash !== "string" || !SHA256_RE.test(record.lastCleanSyncAcceptedHash))) ||
      (record.setupStatus !== undefined && !["ok", "failed", "skipped"].includes(String(record.setupStatus))) ||
      (record.setupError !== undefined && !isSafeText(record.setupError, 32 * 1024, true)) ||
      (record.copiedFiles !== undefined && (!Array.isArray(record.copiedFiles) || record.copiedFiles.some((file) => !isSafeText(file, 4096))))) {
      return { status: "unknown" };
    }
  }
  if (!Object.hasOwn(raw, key)) return { status: "none" };
  const record = raw[key] as unknown as SandboxRecord;
  try {
    const stat = fs.lstatSync(record.worktreePath);
    return { status: !stat.isSymbolicLink() && stat.isDirectory() ? "registered" : "unknown", branch: record.branch };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown", branch: record.branch };
  }
}

export function writeSandboxes(records: Record<string, SandboxRecord>): void {
  const filePath = sandboxRegistryPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteJson(filePath, records);
  try {
    const st = fs.lstatSync(filePath);
    sandboxesCache = {
      filePath,
      sig: `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`,
      records: cloneSandboxRecords(records),
    };
  } catch {
    sandboxesCache = null;
  }
}

function isValidWorktreeDir(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

export function getSandboxForRequirement(projectRoot: string, requirementId: string): SandboxRecord | null {
  assertRequirementId(requirementId);
  const key = sandboxKey(projectRoot, requirementId);
  const rec = readSandboxesCached()[key];
  if (!rec || !isValidWorktreeDir(rec.worktreePath)) return null;
  return rec.copiedFiles ? { ...rec, copiedFiles: [...rec.copiedFiles] } : { ...rec };
}

export function listProjectSandboxes(projectRoot: string, options: { includeMissing?: boolean } = {}): SandboxRecord[] {
  const base = canonicalRoot(projectRoot);
  return Object.values(readSandboxesCached())
    .filter((rec) => rec.projectRoot === base && (options.includeMissing || isValidWorktreeDir(rec.worktreePath)))
    .map((rec) => (rec.copiedFiles ? { ...rec, copiedFiles: [...rec.copiedFiles] } : { ...rec }));
}

/**
 * Resolves the main project root if cwd points inside an active RSI sandbox worktree.
 */
export function resolveWorkbenchRootFromCwd(cwd: string): string | null {
  let canonicalCwd: string;
  try {
    canonicalCwd = canonicalRoot(cwd);
  } catch {
    return null;
  }
  for (const rec of Object.values(readSandboxesCached())) {
    if (!isValidWorktreeDir(rec.worktreePath)) continue;
    let wt: string;
    try {
      wt = fs.realpathSync(rec.worktreePath);
    } catch {
      continue;
    }
    if (canonicalCwd === wt || canonicalCwd.startsWith(`${wt}${path.sep}`)) {
      try {
        return canonicalRoot(rec.projectRoot);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Resolves the effective Git / command execution directory for a requirement.
 * Returns the isolated RSI worktree path when an active sandbox exists; otherwise returns canonicalRoot(projectRoot).
 */
export function resolveCodeRoot(projectRoot: string, requirementId?: string): string {
  const base = canonicalRoot(projectRoot);
  if (!requirementId) return base;
  const sandbox = getSandboxForRequirement(base, requirementId);
  return sandbox ? sandbox.worktreePath : base;
}

/**
 * Single source of truth for checking whether a worktree/workspace content tree matches
 * either the exact accepted snapshot or a clean non-overlapping main sync recorded in `done` stage.
 */
export function matchesAcceptedOrCleanSyncSnapshot(
  currentFingerprint: string | null | undefined,
  acceptedCodeSnapshotHash: string | null | undefined,
  sandbox?: Pick<SandboxRecord, "lastCleanSyncFingerprint" | "lastCleanSyncAcceptedHash"> | null,
): { matched: boolean; viaCleanSync: boolean } {
  if (!currentFingerprint) return { matched: false, viaCleanSync: false };
  if (acceptedCodeSnapshotHash && currentFingerprint === acceptedCodeSnapshotHash) {
    return { matched: true, viaCleanSync: false };
  }
  if (
    sandbox?.lastCleanSyncFingerprint &&
    currentFingerprint === sandbox.lastCleanSyncFingerprint &&
    (!sandbox.lastCleanSyncAcceptedHash ||
      !acceptedCodeSnapshotHash ||
      sandbox.lastCleanSyncAcceptedHash === acceptedCodeSnapshotHash)
  ) {
    return { matched: true, viaCleanSync: true };
  }
  return { matched: false, viaCleanSync: false };
}
