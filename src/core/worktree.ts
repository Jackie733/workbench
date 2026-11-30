import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withCodeRootLock } from "./code_lock.ts";
import {
  buildSuggestedCommitMessage,
  getProjectStatus,
  getRequirement,
  prepareRequirementForConflictSync,
  recordLocalDelivery,
  recordDeliverySettlement,
  recordRequirementGitHubSync,
  syncRequirementBaseline,
} from "./engine.ts";
import { WorkbenchError, type StructuredMessageRef } from "./errors.ts";
import { atomicWriteBuffer, atomicWriteFile, canonicalRoot, readBoundedText, resolveSafePath } from "./fs.ts";
import {
  computeSelectedFilesContentTreeFingerprint,
  captureWorkingTreeTreeOid,
  fetchAndFastForwardBranch,
  fetchRemoteBranch,
  getGitRemoteUrl,
  inspectMergeTreeConflict,
  observeGitSnapshot,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  resolveTargetMainRef,
  squashBranchCommitsToSingleCommit,
} from "./git.ts";
import { viewGiteePr, type GiteeApiDeps } from "./gitee.ts";
import { viewGitHubPr, type GitHubCommandDeps } from "./github.ts";
import {
  getSandboxForRequirement,
  listProjectSandboxes,
  matchesAcceptedOrCleanSyncSnapshot,
  readSandboxes,
  sandboxKey,
  withSandboxLockSync,
  writeSandboxes,
  type SandboxRecord,
} from "./sandbox.ts";
import { isProjectInitialized, readRequirementBundle } from "./store.ts";
import {
  MAX_EVIDENCE_BYTES,
  WORKBENCH_DIR,
  type CascadeSyncItemResult,
  type DeliverySettlement,
  type MergeOrderEntry,
  type MergeOrderRecommendation,
  type ProjectMetadata,
  type RequirementDetail,
  type SandboxDriftInfo,
  type SandboxDriftStatus,
  type SiblingConflictInfo,
} from "./types.ts";
import { assertRequirementId, sanitizeOutput } from "./validate.ts";

function resolveHubDataDir(): string {
  const custom = process.env.WORKBENCH_HUB_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".workbench-hub");
}

function worktreesBaseDir(): string {
  return path.join(resolveHubDataDir(), "worktrees");
}

/**
 * Mirrors .workbench/items/<REQ-ID> metadata files (and parent design.md when present) as regular files
 * into the worktree so tools inspecting cwd relative paths see fresh context without duplicating project.json.
 */
export function syncRequirementMirrorToSandbox(
  wbRoot: string,
  reqId: string,
  worktreePath?: string,
): void {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  if (!isProjectInitialized(base)) return;
  const wtRaw = worktreePath ?? getSandboxForRequirement(base, reqId)?.worktreePath;
  if (!wtRaw || !fs.existsSync(wtRaw)) return;
  const wt = canonicalRoot(wtRaw);

  const srcItemDir = resolveSafePath(base, `${WORKBENCH_DIR}/items/${reqId}`);
  const dstItemDir = resolveSafePath(wt, `${WORKBENCH_DIR}/items/${reqId}`);
  fs.mkdirSync(dstItemDir, { recursive: true });

  for (const name of ["spec.md", "design.md", "handoff.md", "state.json"]) {
    const srcFile = path.join(srcItemDir, name);
    if (fs.existsSync(srcFile)) {
      const content = readBoundedText(srcFile, 512 * 1024);
      atomicWriteFile(resolveSafePath(wt, `${WORKBENCH_DIR}/items/${reqId}/${name}`), content);
    }
  }

  // Mirror parent requirement's design.md when this is a spawned sub-requirement so handoff references resolve inside the worktree.
  try {
    const bundle = readRequirementBundle(base, reqId);
    const parentId = bundle.state.parentId;
    if (parentId) {
      const parentDesignSrc = resolveSafePath(base, `${WORKBENCH_DIR}/items/${parentId}/design.md`);
      if (fs.existsSync(parentDesignSrc)) {
        const dstParentDir = resolveSafePath(wt, `${WORKBENCH_DIR}/items/${parentId}`);
        fs.mkdirSync(dstParentDir, { recursive: true });
        atomicWriteFile(
          resolveSafePath(wt, `${WORKBENCH_DIR}/items/${parentId}/design.md`),
          readBoundedText(parentDesignSrc, 512 * 1024),
        );
      }
    }
  } catch {
    // Best-effort parent mirror.
  }

  // Mirror attachments as binary copies so relative paths inside the worktree resolve.
  const srcAttachments = path.join(srcItemDir, "attachments");
  if (fs.existsSync(srcAttachments) && fs.lstatSync(srcAttachments).isDirectory()) {
    const dstAttachments = resolveSafePath(wt, `${WORKBENCH_DIR}/items/${reqId}/attachments`);
    fs.mkdirSync(dstAttachments, { recursive: true });
    for (const entry of fs.readdirSync(srcAttachments, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const srcFile = path.join(srcAttachments, entry.name);
      const stat = fs.lstatSync(srcFile);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      atomicWriteBuffer(path.join(dstAttachments, entry.name), fs.readFileSync(srcFile), stat.mode & 0o777);
    }
  }

  // Mirror latest 20 verification evidence files so read-only review inside sandbox can inspect logs.
  const srcEvidence = path.join(srcItemDir, "evidence");
  if (fs.existsSync(srcEvidence) && fs.lstatSync(srcEvidence).isDirectory()) {
    const dstEvidence = resolveSafePath(wt, `${WORKBENCH_DIR}/items/${reqId}/evidence`);
    fs.mkdirSync(dstEvidence, { recursive: true });
    const recentEvidence: Array<{ name: string; srcFile: string; mtimeMs: number; mode: number }> = [];
    for (const entry of fs.readdirSync(srcEvidence, { withFileTypes: true })) {
      if (!entry.isFile() || (!entry.name.endsWith(".json") && !entry.name.endsWith(".log"))) continue;
      const srcFile = path.join(srcEvidence, entry.name);
      const stat = fs.lstatSync(srcFile);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      recentEvidence.push({ name: entry.name, srcFile, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 });
    }
    recentEvidence.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const ev of recentEvidence.slice(0, 20)) {
      const buf = fs.readFileSync(ev.srcFile);
      const bounded = buf.length > MAX_EVIDENCE_BYTES ? buf.subarray(0, MAX_EVIDENCE_BYTES) : buf;
      atomicWriteBuffer(resolveSafePath(wt, `${WORKBENCH_DIR}/items/${reqId}/evidence/${ev.name}`), bounded, ev.mode);
    }
  }
}

export type { SandboxDriftInfo } from "./types.ts";

export interface CreateWorktreeOptions {
  branchPrefix?: "feat" | "fix";
  branchName?: string;
  stackedOnReqId?: string;
  baseRef?: string;
  ignoreSetupFailure?: boolean;
}

const MAX_COPY_FILES = 64;
const MAX_COPY_FILE_BYTES = 2 * 1024 * 1024;
const WORKTREE_SETUP_TIMEOUT_MS = 5 * 60_000;

function isGitIgnoredPath(repoDir: string, relPath: string): boolean {
  try {
    execFileSync("git", ["-C", repoDir, "check-ignore", "-q", "--", relPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function ensureWorktreeLocalExclude(wtDir: string, relPath: string): void {
  withSandboxLockSync(() => {
    try {
      const raw = execFileSync("git", ["-C", wtDir, "rev-parse", "--git-path", "info/exclude"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!raw) return;
      const excludeFile = path.isAbsolute(raw) ? raw : path.resolve(wtDir, raw);
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const current = fs.existsSync(excludeFile) ? readBoundedText(excludeFile, 128 * 1024) : "";
      const entry = `/${relPath.replace(/^\/+/, "")}`;
      const lines = current.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(entry) || lines.includes(relPath)) return;
      const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      atomicWriteFile(excludeFile, `${current}${sep}${entry}\n`);
    } catch {
      // Best-effort local exclude guard.
    }
  });
}

function collectIncludeFileSpecs(base: string, projectMeta: ProjectMetadata | null): string[] {
  const specs: string[] = [];
  const includeFile = path.join(base, ".worktreeinclude");
  if (fs.existsSync(includeFile)) {
    try {
      const stat = fs.lstatSync(includeFile);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        const text = readBoundedText(includeFile, 64 * 1024);
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          specs.push(line);
        }
      }
    } catch {
      // Ignore unreadable .worktreeinclude.
    }
  }
  for (const entry of projectMeta?.worktree?.copyFiles ?? []) {
    const trimmed = entry.trim();
    if (trimmed) specs.push(trimmed);
  }
  return Array.from(new Set(specs)).slice(0, MAX_COPY_FILES);
}

function expandCandidateFilesForInclude(base: string, spec: string): string[] {
  const normalized = spec.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized.includes("..")) return [];
  if (
    normalized === ".git" ||
    normalized.startsWith(".git/") ||
    normalized === ".workbench" ||
    normalized.startsWith(".workbench/") ||
    normalized === ".omp/workbench" ||
    normalized.startsWith(".omp/workbench/")
  ) {
    return [];
  }
  let full: string;
  try {
    full = resolveSafePath(base, normalized);
  } catch {
    return [];
  }
  if (!fs.existsSync(full)) return [];
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) return [];
  if (stat.isFile()) return [normalized];
  if (!stat.isDirectory()) return [];

  const out: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    if (out.length >= MAX_COPY_FILES) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= MAX_COPY_FILES) break;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const childFull = path.join(dir, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      const cstat = fs.lstatSync(childFull);
      if (cstat.isSymbolicLink()) continue;
      if (cstat.isFile()) {
        out.push(childRel);
      } else if (cstat.isDirectory()) {
        walk(childFull, childRel);
      }
    }
  };
  walk(full, normalized);
  return out;
}

/**
 * Copies gitignored local config files listed in `.worktreeinclude` / `project.worktree.copyFiles`
 * into a new worktree. Strictly verifies each file is gitignored so unignored secrets can never be
 * swept into automatic WIP commits.
 */
function copyGitIgnoredLocalConfigs(base: string, wt: string, projectMeta: ProjectMetadata | null): string[] {
  const specs = collectIncludeFileSpecs(base, projectMeta);
  if (specs.length === 0) return [];
  const copied: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    for (const rel of expandCandidateFilesForInclude(base, spec)) {
      if (seen.has(rel) || copied.length >= MAX_COPY_FILES) continue;
      seen.add(rel);
      // Security gate: only copy files confirmed gitignored in the main repo.
      if (!isGitIgnoredPath(base, rel)) continue;
      try {
        const src = resolveSafePath(base, rel);
        const stat = fs.lstatSync(src);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_COPY_FILE_BYTES) continue;
        // Double guard inside the worktree so WIP auto-commits can never stage this file.
        if (!isGitIgnoredPath(wt, rel)) {
          ensureWorktreeLocalExclude(wt, rel);
          if (!isGitIgnoredPath(wt, rel)) continue;
        }
        const dst = resolveSafePath(wt, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        atomicWriteBuffer(dst, fs.readFileSync(src), stat.mode & 0o777);
        copied.push(rel);
      } catch {
        // Skip unreadable or unsafe path.
      }
    }
  }
  return copied;
}

function executeWorktreeSetupScript(
  worktreePath: string,
  script: string,
  timeoutMs = WORKTREE_SETUP_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? "cmd.exe" : "bash";
    const shellArgs = isWin ? ["/d", "/s", "/c", script] : ["-lc", script];
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.WORKBENCH_ROOT;
    delete childEnv.WORKBENCH_REQ_ID;
    delete childEnv.WORKBENCH_RSI_DEPTH;
    delete childEnv.WORKBENCH_HUB_PID;
    delete childEnv.WORKBENCH_OUTPUT_LANGUAGE;

    const child = spawn(shell, shellArgs, {
      cwd: worktreePath,
      detached: !isWin,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    const maxBytes = 16 * 1024;
    let timedOut = false;
    let settled = false;

    const onChunk = (buf: Buffer) => {
      chunks.push(buf);
      collected += buf.length;
      // Keep the tail 16 KB so actual error messages at the end of verbose install logs are never dropped.
      while (collected > maxBytes && chunks.length > 1) {
        const dropped = chunks.shift()!;
        collected -= dropped.length;
      }
      if (collected > maxBytes && chunks.length === 1) {
        chunks[0] = chunks[0]!.subarray(chunks[0]!.length - maxBytes);
        collected = chunks[0]!.length;
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (!isWin && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!timedOut && code === 0) {
        resolve({ ok: true });
        return;
      }
      const tail = sanitizeOutput(Buffer.concat(chunks).toString("utf8").trim(), 1200).text;
      const reason = timedOut
        ? `setupScript 执行超时（>${Math.round(timeoutMs / 1000)}s）`
        : tail || `退出码 ${code ?? "未知"}`;
      resolve({ ok: false, error: reason });
    });
  });
}

export async function createOrReuseWorktree(
  wbRoot: string,
  reqId: string,
  options: CreateWorktreeOptions = {},
): Promise<SandboxRecord> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const existing = getSandboxForRequirement(base, reqId);
  if (existing) {
    if (existing.setupStatus === "failed") {
      if (options.ignoreSetupFailure === true) {
        const skipped = await retryOrIgnoreSandboxSetup(base, reqId, "ignore");
        syncRequirementMirrorToSandbox(base, reqId, skipped.worktreePath);
        return skipped;
      }
      throw new WorkbenchError(
        "execution_failed",
        `沙箱初始化脚本（setupScript）此前执行失败：${existing.setupError ?? "未知错误"}。请先重试脚本或选择忽略继续。`,
        { setupFailed: true, sandbox: existing },
      );
    }
    syncRequirementMirrorToSandbox(base, reqId, existing.worktreePath);
    return existing;
  }

  const snap = await observeGitSnapshot(base);
  if (!snap || !snap.head) {
    throw new WorkbenchError("execution_failed", "目标仓库尚未初始化 Git 提交，无法创建 Worktree 沙箱");
  }

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  let startPoint = options.baseRef?.trim() || "";
  if (!startPoint && options.stackedOnReqId?.trim()) {
    const parentSb = getSandboxForRequirement(base, options.stackedOnReqId.trim());
    if (!parentSb) {
      throw new WorkbenchError("not_found", `堆叠基准需求 ${options.stackedOnReqId} 尚未开启 Worktree 沙箱`);
    }
    startPoint = parentSb.branch;
  }
  if (!startPoint) {
    const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
    const targetMain = await resolveTargetMainRef(base, configuredBase);
    startPoint = targetMain?.oid ?? "HEAD";
  }

  let baseHeadOid = snap.head;
  try {
    baseHeadOid = execFileSync("git", ["-C", base, "rev-parse", "--verify", `${startPoint}^{commit}`], {
      encoding: "utf8",
    }).trim();
  } catch {
    startPoint = "HEAD";
  }

  const projHash = createHash("sha256").update(base, "utf8").digest("hex").slice(0, 8);
  const worktreePath = path.join(worktreesBaseDir(), projHash, reqId);
  const prefix = options.branchPrefix ?? "feat";
  const branch = options.branchName?.trim() || `${prefix}/${reqId.toLowerCase()}`;
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(worktreePath)) {
    try {
      execFileSync("git", ["-C", base, "worktree", "remove", "--force", worktreePath], { stdio: "ignore" });
    } catch {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  }

  execFileSync("git", ["-C", base, "worktree", "add", "-B", branch, worktreePath, startPoint], {
    stdio: "pipe",
  });

  const setupScript = projectMeta?.worktree?.setupScript?.trim() || "";
  if (!setupScript) {
    const mainNodeModules = path.join(base, "node_modules");
    const wtNodeModules = path.join(worktreePath, "node_modules");
    if (fs.existsSync(mainNodeModules) && !fs.existsSync(wtNodeModules)) {
      fs.symlinkSync(mainNodeModules, wtNodeModules, "dir");
    }
  }

  const copiedFiles = copyGitIgnoredLocalConfigs(base, worktreePath, projectMeta);
  syncRequirementMirrorToSandbox(base, reqId, worktreePath);

  let setupStatus: SandboxRecord["setupStatus"];
  let setupError: string | undefined;
  if (setupScript) {
    const setupRes = await executeWorktreeSetupScript(worktreePath, setupScript);
    if (setupRes.ok) {
      setupStatus = "ok";
    } else if (options.ignoreSetupFailure === true) {
      setupStatus = "skipped";
      setupError = setupRes.error;
    } else {
      setupStatus = "failed";
      setupError = setupRes.error;
    }
  }

  const record: SandboxRecord = {
    projectRoot: base,
    requirementId: reqId,
    worktreePath,
    branch,
    baseHead: baseHeadOid,
    ...(setupStatus ? { setupStatus } : {}),
    ...(setupError ? { setupError } : {}),
    ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
    createdAt: Date.now(),
  };
  withSandboxLockSync(() => {
    const all = readSandboxes();
    all[sandboxKey(base, reqId)] = record;
    writeSandboxes(all);
  });
  if (setupStatus === "failed") {
    throw new WorkbenchError(
      "execution_failed",
      `沙箱初始化脚本（setupScript）执行失败：${setupError ?? "未知错误"}。可重试脚本或选择忽略继续。`,
      { setupFailed: true, sandbox: record },
    );
  }
  return record;
}

/** Retries or ignores a failed project worktree `setupScript` on an existing sandbox. */
export async function retryOrIgnoreSandboxSetup(
  wbRoot: string,
  reqId: string,
  mode: "retry" | "ignore",
): Promise<SandboxRecord> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }
  if (mode === "ignore") {
    const updated: SandboxRecord = { ...sandbox, setupStatus: "skipped" };
    delete updated.setupError;
    withSandboxLockSync(() => {
      const all = readSandboxes();
      all[sandboxKey(base, reqId)] = updated;
      writeSandboxes(all);
    });
    return updated;
  }
  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const setupScript = projectMeta?.worktree?.setupScript?.trim() || "";
  if (!setupScript) {
    const updated: SandboxRecord = { ...sandbox, setupStatus: "ok" };
    delete updated.setupError;
    withSandboxLockSync(() => {
      const all = readSandboxes();
      all[sandboxKey(base, reqId)] = updated;
      writeSandboxes(all);
    });
    return updated;
  }
  return withCodeRootLock(
    canonicalRoot(sandbox.worktreePath),
    "write",
    { kind: "sandbox_setup", requirementId: reqId },
    async () => {
      const res = await executeWorktreeSetupScript(sandbox.worktreePath, setupScript);
      const updated: SandboxRecord = res.ok
        ? { ...sandbox, setupStatus: "ok" }
        : { ...sandbox, setupStatus: "failed", setupError: res.error };
      if (res.ok) delete updated.setupError;
      withSandboxLockSync(() => {
        const all = readSandboxes();
        all[sandboxKey(base, reqId)] = updated;
        writeSandboxes(all);
      });
      if (!res.ok) {
        throw new WorkbenchError(
          "execution_failed",
          `沙箱初始化脚本（setupScript）重试失败：${res.error ?? "未知错误"}`,
          { setupFailed: true, sandbox: updated },
        );
      }
      return updated;
    },
  );
}

/**
 * Commits an automatic WIP checkpoint on an isolated sandbox branch whenever dirty code changes exist
 * (excluding .workbench, .omp/workbench, and node_modules). Skips automatically when running in the main workspace.
 */
export async function commitSandboxWipCheckpoint(
  wbRoot: string,
  reqId: string,
  options: { action?: string; runId?: string; status?: string; parentLeaseId?: string } = {},
): Promise<{ committed: boolean; commitHash: string | null; files: string[] }> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    return { committed: false, commitHash: null, files: [] };
  }
  const wt = canonicalRoot(sandbox.worktreePath);
  if (hasInProgressMergeOrRebase(wt)) {
    return { committed: false, commitHash: null, files: [] };
  }

  return withCodeRootLock(
    wt,
    "write",
    { kind: "wip_commit", requirementId: reqId, runId: options.runId },
    () => {
      const readHead = (): string | null => {
        try {
          return execFileSync("git", ["-C", wt, "rev-parse", "--verify", "HEAD"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
        } catch {
          return null;
        }
      };

      const dirtyPaths = listDirtyPathsExcludingNodeModules(wt);
      if (dirtyPaths.length === 0) {
        return { committed: false, commitHash: readHead(), files: [] };
      }

      for (let i = 0; i < dirtyPaths.length; i += 100) {
        const chunk = dirtyPaths.slice(i, i + 100);
        execFileSync("git", ["-C", wt, "--literal-pathspecs", "add", "-A", "--", ...chunk], { stdio: "pipe" });
      }
      try {
        execFileSync("git", ["-C", wt, "reset", "-q", "HEAD", "--", ".workbench", ".omp/workbench", "node_modules"], {
          stdio: "ignore",
        });
      } catch {
        // Ignore when excluded paths were not staged.
      }

      const stagedRaw = execFileSync("git", ["-C", wt, "diff", "--cached", "--name-only", "-z"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const stagedFiles = splitNullStrings(stagedRaw).filter(
        (p) =>
          p &&
          p !== "node_modules" &&
          !p.startsWith("node_modules/") &&
          p !== ".workbench" &&
          !p.startsWith(".workbench/") &&
          p !== ".omp/workbench" &&
          !p.startsWith(".omp/workbench/"),
      );
      if (stagedFiles.length === 0) {
        return { committed: false, commitHash: readHead(), files: [] };
      }

      const actionTag = options.action || "coding";
      const runSuffix = options.runId ? options.runId.slice(-6) : "auto";
      const statusSuffix = options.status && options.status !== "succeeded" ? `, ${options.status}` : "";
      const message = `wip(${reqId}): ${actionTag} checkpoint (${runSuffix}${statusSuffix})`;
      const commitEnv = resolveGitCommitEnv(wt);
      execFileSync("git", ["-C", wt, "-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", message], {
        stdio: "pipe",
        env: commitEnv,
      });
      return { committed: true, commitHash: readHead(), files: stagedFiles };
    },
    { parentLeaseId: options.parentLeaseId },
  );
}

/**
 * Resets an isolated sandbox worktree back to its clean `baseHead` (WB-19 / FLOW §1.5),
 * preserving `.workbench/`, `.omp/workbench/`, `node_modules/`, and gitignored local configs.
 */
export async function resetSandboxToBaseHead(
  wbRoot: string,
  reqId: string,
): Promise<{ reset: boolean; baseHead: string | null }> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    return { reset: false, baseHead: null };
  }
  const wt = canonicalRoot(sandbox.worktreePath);
  return withCodeRootLock(wt, "write", { kind: "sandbox_reset", requirementId: reqId }, () => {
    for (const abortCmd of [
      ["-C", wt, "rebase", "--abort"],
      ["-C", wt, "merge", "--abort"],
    ]) {
      try {
        execFileSync("git", abortCmd, { stdio: "ignore" });
      } catch {
        // Ignore when no rebase/merge is in progress.
      }
    }
    const targetRef = sandbox.baseHead || "HEAD";
    execFileSync("git", ["-C", wt, "reset", "--hard", targetRef], { stdio: "pipe" });
    // Note: intentionally omit `-x` so gitignored local configs copied via .worktreeinclude (e.g. .env) stay intact.
    execFileSync(
      "git",
      ["-C", wt, "clean", "-fd", "-e", ".workbench", "-e", ".omp/workbench", "-e", "node_modules"],
      { stdio: "pipe" },
    );
    syncRequirementMirrorToSandbox(base, reqId, wt);
    return { reset: true, baseHead: targetRef };
  });
}

/**
 * Before the first implement run on an isolated sandbox, safely fast-forwards the branch to latest main
 * ONLY when the worktree is clean, has zero commits ahead of baseHead, and is an ancestor of main (not stacked).
 */
export async function syncCleanSandboxBeforeFirstImplement(
  wbRoot: string,
  reqId: string,
  options: { parentLeaseId?: string } = {},
): Promise<{ synced: boolean; detail?: RequirementDetail }> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    return { synced: false };
  }
  const wt = canonicalRoot(sandbox.worktreePath);
  if (hasInProgressMergeOrRebase(wt)) return { synced: false };
  if (listDirtyPathsExcludingNodeModules(wt).length > 0) return { synced: false };
  const drift = await inspectSandboxDrift(base, reqId, { includeSiblings: false, fetchRemote: false }).catch(() => null);
  if (!drift || drift.aheadCount > 0 || drift.behindCount === 0 || !drift.canAutoSync) {
    return { synced: false };
  }
  const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!isGitAncestor(wt, wtHead, drift.mainHead)) {
    return { synced: false };
  }
  const res = await syncSandboxBase(base, reqId, { fetchRemote: false, parentLeaseId: options.parentLeaseId });
  return { synced: res.synced, detail: res.detail };
}

function splitNullStrings(buf: Buffer): string[] {
  return buf.toString("utf8").split("\0").filter(Boolean);
}

function listDirtyPathsExcludingNodeModules(wt: string): string[] {
  const raw = execFileSync("git", [
    "-C",
    wt,
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--",
    ".",
    ":(exclude).workbench",
    ":(exclude).omp/workbench",
  ]);
  const tokens = splitNullStrings(raw);
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    let origPath = "";
    if (xy[0] === "R" || xy[0] === "C") {
      origPath = tokens[i + 1] ?? "";
      i += 1;
    }
    if (filePath && filePath !== "node_modules" && !filePath.startsWith("node_modules/")) {
      paths.push(filePath);
    }
    if (origPath && origPath !== "node_modules" && !origPath.startsWith("node_modules/")) {
      paths.push(origPath);
    }
  }
  return Array.from(new Set(paths));
}

function isGitAncestor(repoDir: string, ancestor: string, descendant: string): boolean {
  if (!ancestor || !descendant) return false;
  try {
    execFileSync("git", ["-C", repoDir, "merge-base", "--is-ancestor", ancestor, descendant], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function hasInProgressMergeOrRebase(wt: string): boolean {
  for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
    try {
      const p = execFileSync("git", ["-C", wt, "rev-parse", "--git-path", marker], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const abs = path.isAbsolute(p) ? p : path.resolve(wt, p);
      if (fs.existsSync(abs)) return true;
    } catch {
      // Ignore marker check errors on bare/unavailable git paths.
    }
  }
  return false;
}

function resolveEffectiveSandboxBaseRef(base: string, wt: string, sandbox: SandboxRecord, mainHead?: string | null): string {
  let baseRef = sandbox.baseHead ?? "";
  let resolvedMainHead = mainHead ?? "";
  if (!resolvedMainHead) {
    try {
      resolvedMainHead = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      resolvedMainHead = "";
    }
  }
  try {
    if (resolvedMainHead) {
      const mergeBase = execFileSync("git", ["-C", wt, "merge-base", resolvedMainHead, sandbox.branch], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (mergeBase && /^[0-9a-f]{7,64}$/i.test(mergeBase)) {
        if (!baseRef) {
          baseRef = mergeBase;
        } else if (mergeBase !== baseRef && isGitAncestor(base, baseRef, mergeBase)) {
          baseRef = mergeBase;
        }
      }
    }
  } catch {
    if (!baseRef) {
      try {
        baseRef = execFileSync("git", ["-C", base, "merge-base", "HEAD", sandbox.branch], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        baseRef = "";
      }
    }
  }
  return baseRef;
}

/**
 * Reconciles `sandbox.baseHead` and `state.baseline.head` when the agent merges or rebases
 * main commits directly inside an isolated worktree.
 */
export async function reconcileSandboxBaseline(
  wbRoot: string,
  reqId: string,
): Promise<RequirementDetail | null> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) return null;
  const wt = canonicalRoot(sandbox.worktreePath);
  if (hasInProgressMergeOrRebase(wt)) return null;

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
  const targetMain = await resolveTargetMainRef(base, configuredBase);

  let mainHead = targetMain?.oid ?? "";
  let wtHead = "";
  try {
    if (!mainHead) {
      mainHead = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    }
    wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }

  const effectiveBase = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHead);
  if (!effectiveBase) return null;
  if (!isGitAncestor(base, effectiveBase, mainHead) || !isGitAncestor(wt, effectiveBase, wtHead)) {
    return null;
  }

  const detail = getRequirement(base, reqId);
  const sandboxNeedsUpdate =
    sandbox.baseHead !== effectiveBase && (!sandbox.baseHead || isGitAncestor(base, sandbox.baseHead, effectiveBase));
  const canSyncState = detail.state.stage !== "done" && detail.state.stage !== "cancelled";
  const stateBaseHead = detail.state.baseline?.head ?? null;
  const stateNeedsUpdate =
    canSyncState &&
    stateBaseHead !== effectiveBase &&
    (stateBaseHead ? isGitAncestor(base, stateBaseHead, effectiveBase) : sandboxNeedsUpdate);

  if (!sandboxNeedsUpdate && !stateNeedsUpdate) return null;

  if (sandboxNeedsUpdate) {
    withSandboxLockSync(() => {
      const all = readSandboxes();
      const key = sandboxKey(base, reqId);
      if (all[key]) {
        all[key] = { ...all[key]!, baseHead: effectiveBase };
        writeSandboxes(all);
      }
    });
  }

  if (stateNeedsUpdate) {
    const snapAfter = await observeGitSnapshot(wt);
    const updated = await syncRequirementBaseline(base, reqId, {
      baselineHead: effectiveBase,
      baselineFingerprint: snapAfter?.fingerprint ?? "0".repeat(64),
      dirty: snapAfter?.dirty ?? false,
      preserveStage: true,
      summary: `检测到沙箱分支已合并主干提交，基线自动推进至 ${effectiveBase.slice(0, 7)}`,
      currentCodeSnapshotHash: snapAfter?.fingerprint ?? null,
    });
    syncRequirementMirrorToSandbox(base, reqId, wt);
    return updated;
  }

  return detail;
}

function listWorktreeTouchedFiles(wt: string, sinceRef: string): Set<string> {
  return new Set<string>([
    ...splitNullStrings(
      execFileSync("git", [
        "-C", wt, "diff", "--name-only", "-z", "--no-renames", sinceRef,
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ),
    ...splitNullStrings(
      execFileSync("git", [
        "-C", wt, "ls-files", "--others", "-z", "--exclude-standard",
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ).filter((s) => s !== "node_modules" && !s.startsWith("node_modules/")),
  ]);
}

function readStashTip(wt: string): string {
  try {
    return execFileSync("git", ["-C", wt, "rev-parse", "--verify", "refs/stash"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** Inspects whether an isolated worktree has fallen behind main, has hunk-level conflicts, or overlaps with sibling worktrees. */
export async function inspectSandboxDrift(
  wbRoot: string,
  reqId: string,
  options: { includeSiblings?: boolean; fetchRemote?: boolean } = {},
): Promise<SandboxDriftInfo | null> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) return null;
  const wt = canonicalRoot(sandbox.worktreePath);

  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;

  if (options.fetchRemote) {
    const remoteUrl = await getGitRemoteUrl(base);
    if (remoteUrl) {
      const preTarget = await resolveTargetMainRef(base, configuredBase);
      if (preTarget?.baseBranch) {
        await fetchRemoteBranch(base, preTarget.baseBranch);
      }
    }
  }

  const targetMain = await resolveTargetMainRef(base, configuredBase);
  let mainHead = targetMain?.oid ?? "";
  let wtHead = "";
  try {
    if (!mainHead) {
      mainHead = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    }
    wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }

  const effectiveBase = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHead) || wtHead;
  let behindCount = 0;
  let aheadCount = 0;
  try {
    behindCount = Number(
      execFileSync("git", ["-C", base, "rev-list", "--count", `${effectiveBase}..${mainHead}`], {
        encoding: "utf8",
      }).trim(),
    ) || 0;
  } catch {
    behindCount = 0;
  }
  try {
    aheadCount = Number(
      execFileSync("git", ["-C", wt, "rev-list", "--count", `${effectiveBase}..HEAD`], {
        encoding: "utf8",
      }).trim(),
    ) || 0;
  } catch {
    aheadCount = 0;
  }

  const wtFiles = listWorktreeTouchedFiles(wt, effectiveBase);
  const mainFiles = new Set<string>(
    splitNullStrings(
      execFileSync("git", [
        "-C", base, "diff", "--name-only", "-z", "--no-renames", effectiveBase, mainHead,
        "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
      ]),
    ),
  );

  const mainDirty =
    execFileSync("git", ["-C", base, "status", "--porcelain", "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench"], {
      encoding: "utf8",
    }).trim().length > 0;

  const overlapFiles = Array.from(wtFiles).filter((f) => mainFiles.has(f)).sort();
  let driftStatus: SandboxDriftStatus = "up_to_date";
  let conflictFiles: string[] = [];
  let cachedWtTree: string | null = null;

  const getWtTree = async () => {
    if (!cachedWtTree) {
      cachedWtTree = await captureWorkingTreeTreeOid(wt, wtHead);
    }
    return cachedWtTree;
  };

  if (behindCount === 0) {
    driftStatus = "up_to_date";
    conflictFiles = [];
  } else if (overlapFiles.length === 0) {
    driftStatus = "clean_behind";
    conflictFiles = [];
  } else {
    const wtTree = await getWtTree();
    const mt = await inspectMergeTreeConflict(base, {
      baseRef: effectiveBase,
      leftRef: mainHead,
      rightRef: wtTree,
    });
    if (!mt.unavailable) {
      if (mt.clean) {
        driftStatus = "auto_mergeable";
        conflictFiles = [];
      } else {
        driftStatus = "true_conflict";
        conflictFiles = mt.conflictFiles.length > 0 ? mt.conflictFiles : overlapFiles;
      }
    } else {
      driftStatus = "true_conflict";
      conflictFiles = overlapFiles;
    }
  }

  let siblingConflicts: SiblingConflictInfo[] | undefined;
  if (options.includeSiblings !== false) {
    const siblings = listProjectSandboxes(base).filter((sb) => sb.requirementId !== reqId);
    if (siblings.length > 0) {
      const detected: SiblingConflictInfo[] = [];
      for (const sib of siblings) {
        try {
          const sibDetail = getRequirement(base, sib.requirementId);
          if (sibDetail.state.stage === "cancelled") continue;
          if (sibDetail.state.stage === "done" && sibDetail.state.github?.pr?.state === "merged") continue;
          const sibWt = canonicalRoot(sib.worktreePath);
          const sibHead = execFileSync("git", ["-C", sibWt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          const sibBase = resolveEffectiveSandboxBaseRef(base, sibWt, sib, mainHead) || sibHead;
          const sibFiles = listWorktreeTouchedFiles(sibWt, sibBase);
          const sibOverlap = Array.from(wtFiles).filter((f) => sibFiles.has(f)).sort();
          if (sibOverlap.length === 0) continue;

          let commonBase = effectiveBase;
          try {
            const mb = execFileSync("git", ["-C", base, "merge-base", wtHead, sibHead], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            }).trim();
            if (/^[0-9a-f]{7,64}$/i.test(mb)) commonBase = mb;
          } catch {
            // Fallback to effectiveBase.
          }
          const wtTree = await getWtTree();
          const sibTree = await captureWorkingTreeTreeOid(sibWt, sibHead);
          const sibMt = await inspectMergeTreeConflict(base, {
            baseRef: commonBase,
            leftRef: wtTree,
            rightRef: sibTree,
          });
          const sibConflicts = sibMt.unavailable
            ? sibOverlap
            : sibMt.clean
              ? []
              : sibMt.conflictFiles.length > 0
                ? sibMt.conflictFiles
                : sibOverlap;
          detected.push({
            requirementId: sib.requirementId,
            title: sibDetail.state.title,
            branch: sib.branch,
            stage: sibDetail.state.stage,
            conflictFiles: sibConflicts,
            overlapFiles: sibOverlap,
            autoMergeable: !sibMt.unavailable && sibMt.clean,
          });
        } catch {
          // Skip inaccessible sibling sandbox.
        }
      }
      if (detected.length > 0) {
        siblingConflicts = detected;
      }
    }
  }

  return {
    requirementId: reqId,
    branch: sandbox.branch,
    baseBranch: targetMain?.baseBranch ?? configuredBase ?? "main",
    baseHead: effectiveBase,
    mainHead,
    targetRef: targetMain?.refName,
    remoteAheadCount: targetMain?.remoteAheadCount ?? 0,
    behindCount,
    aheadCount,
    mainDirty,
    driftStatus,
    overlapFiles,
    conflictFiles,
    canAutoSync: behindCount > 0 && conflictFiles.length === 0,
    ...(siblingConflicts ? { siblingConflicts } : {}),
  };
}

/**
 * Safely fast-forwards/merges an isolated worktree to the latest main target
 * when there are no hunk-level conflicts (clean_behind or auto_mergeable),
 * preserving uncommitted WIP edits via 2-way read-tree or temporary stash/pop.
 */
export async function syncSandboxBase(
  wbRoot: string,
  reqId: string,
  options: { fetchRemote?: boolean; parentLeaseId?: string } = {},
): Promise<{
  synced: boolean;
  upToDate: boolean;
  reopenedForReverify?: boolean;
  conflictFiles: string[];
  drift: SandboxDriftInfo;
  detail: RequirementDetail;
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }
  const wt = canonicalRoot(sandbox.worktreePath);
  return withCodeRootLock(
    wt,
    "write",
    { kind: "sandbox_sync", requirementId: reqId },
    async () => {
    if (hasInProgressMergeOrRebase(wt)) {
      throw new WorkbenchError("revision_conflict", "沙箱当前存在未完成的 merge/rebase，请先完成或中止后再同步主干");
    }
    const drift = await inspectSandboxDrift(base, reqId, {
      includeSiblings: false,
      fetchRemote: options.fetchRemote !== false,
    });
    if (!drift) {
      throw new WorkbenchError("execution_failed", "无法检查沙箱基线状态");
    }
    if (drift.behindCount === 0) {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      return { synced: true, upToDate: true, conflictFiles: [], drift, detail };
    }
    if (drift.conflictFiles.length > 0 || !drift.canAutoSync) {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      return { synced: false, upToDate: false, conflictFiles: drift.conflictFiles, drift, detail };
    }

    const preDetail = getRequirement(base, reqId);
    const isDone = preDetail.state.stage === "done";
    const preSnap = isDone ? await observeGitSnapshot(wt) : null;
    const preMatchedAcceptance =
      isDone &&
      matchesAcceptedOrCleanSyncSnapshot(
        preSnap?.fingerprint,
        preDetail.state.acceptance?.codeSnapshotHash,
        sandbox,
      ).matched;

    const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const dirtyPaths = listDirtyPathsExcludingNodeModules(wt);
    const wtDirty = dirtyPaths.length > 0;
    const isLinearFastForward = isGitAncestor(wt, wtHead, drift.mainHead);

    if (drift.aheadCount === 0 && drift.overlapFiles.length === 0 && isLinearFastForward) {
      execFileSync("git", ["-C", wt, "read-tree", "-m", "-u", wtHead, drift.mainHead], { stdio: "pipe" });
      execFileSync("git", ["-C", wt, "reset", "--soft", drift.mainHead], { stdio: "pipe" });
    } else {
      let createdStash = false;
      if (wtDirty) {
        const beforeStash = readStashTip(wt);
        execFileSync(
          "git",
          ["-C", wt, "stash", "push", "-u", "-m", `wb-sync-wip-${reqId}`, "--", ...dirtyPaths],
          { stdio: "pipe" },
        );
        const afterStash = readStashTip(wt);
        createdStash = Boolean(afterStash && afterStash !== beforeStash);
      }

      try {
        if (drift.aheadCount === 0 && isLinearFastForward) {
          execFileSync("git", ["-C", wt, "merge", "--ff-only", drift.mainHead], { stdio: "pipe" });
        } else {
          execFileSync("git", ["-C", wt, "merge", "--no-edit", drift.mainHead], { stdio: "pipe" });
        }
      } catch {
        try {
          execFileSync("git", ["-C", wt, "merge", "--abort"], { stdio: "ignore" });
        } catch {
          // Ignore abort cleanup error.
        }
        if (createdStash) {
          try {
            execFileSync("git", ["-C", wt, "stash", "pop"], { stdio: "ignore" });
          } catch {
            // Leave stash intact if pop fails.
          }
        }
        throw new WorkbenchError("revision_conflict", "合并主干时产生 Git 冲突，请派发 Agent 处理冲突");
      }

      if (createdStash) {
        try {
          execFileSync("git", ["-C", wt, "stash", "pop"], { stdio: "pipe" });
        } catch {
          throw new WorkbenchError("revision_conflict", "主干已合并，但恢复工作区暂存改动时发生冲突，请派发 Agent 处理冲突");
        }
      }
    }

    const snapAfter = await observeGitSnapshot(wt);
    const keepDoneCleanSync =
      isDone &&
      preMatchedAcceptance &&
      drift.driftStatus === "clean_behind" &&
      drift.overlapFiles.length === 0 &&
      Boolean(snapAfter?.fingerprint);
    const reopenedForReverify = isDone && !keepDoneCleanSync;

    withSandboxLockSync(() => {
      const all = readSandboxes();
      const key = sandboxKey(base, reqId);
      if (all[key]) {
        all[key] = {
          ...all[key]!,
          baseHead: drift.mainHead,
          ...(keepDoneCleanSync && snapAfter?.fingerprint
            ? {
                lastCleanSyncFingerprint: snapAfter.fingerprint,
                ...(preDetail.state.acceptance?.codeSnapshotHash
                  ? { lastCleanSyncAcceptedHash: preDetail.state.acceptance.codeSnapshotHash }
                  : {}),
              }
            : { lastCleanSyncFingerprint: undefined, lastCleanSyncAcceptedHash: undefined }),
        };
        writeSandboxes(all);
      }
    });

    const overlapSummary =
      drift.overlapFiles.length > 0
        ? `（涉及同文件自动三路合并：${drift.overlapFiles.slice(0, 5).join("、")}）`
        : "（同步前代码已偏离验收快照）";
    const autoMergeHint = drift.driftStatus === "auto_mergeable" ? "（含同文件自动三路合并）" : "";
    const detail = await syncRequirementBaseline(base, reqId, {
      baselineHead: drift.mainHead,
      baselineFingerprint: snapAfter?.fingerprint ?? "0".repeat(64),
      dirty: snapAfter?.dirty ?? false,
      preserveStage: keepDoneCleanSync,
      reopenToCoding: reopenedForReverify,
      eventKind: "sandbox_synced",
      summary: keepDoneCleanSync
        ? `已完成需求在无文件重叠状态下同步主干至 ${drift.mainHead.slice(0, 7)}（落后 ${drift.behindCount} 个提交已合并，可直接交付 PR 或合入主干）`
        : reopenedForReverify
          ? `已完成需求同步主干至 ${drift.mainHead.slice(0, 7)}${overlapSummary}，已退回编码阶段（保留方案批准），请复跑验证并重新验收`
          : `沙箱基线已自动同步至主干 ${drift.mainHead.slice(0, 7)}（落后 ${drift.behindCount} 个提交已合并${autoMergeHint}，请复跑验证）`,
      currentCodeSnapshotHash: snapAfter?.fingerprint ?? null,
    });
    syncRequirementMirrorToSandbox(base, reqId, wt);
    const nextDrift =
      (await inspectSandboxDrift(base, reqId, { includeSiblings: true, fetchRemote: false })) ?? {
        ...drift,
        behindCount: 0,
        baseHead: drift.mainHead,
        driftStatus: "up_to_date" as const,
        overlapFiles: [],
        conflictFiles: [],
        canAutoSync: false,
      };
    return {
      synced: true,
      upToDate: false,
      ...(reopenedForReverify ? { reopenedForReverify: true } : {}),
      conflictFiles: [],
      drift: nextDrift,
      detail,
    };
    },
    { parentLeaseId: options.parentLeaseId },
  );
}

/**
 * Computes an optimal merge order across active sandboxes in a project using pairwise `git merge-tree`
 * so parallel PRs minimize cascading merge conflicts.
 */
export async function recommendSandboxMergeOrder(
  wbRoot: string,
  options: { fetchRemote?: boolean } = {},
): Promise<MergeOrderRecommendation> {
  const base = canonicalRoot(wbRoot);
  const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
  const configuredBase = projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch;
  if (options.fetchRemote) {
    const remoteUrl = await getGitRemoteUrl(base);
    if (remoteUrl) {
      const pre = await resolveTargetMainRef(base, configuredBase);
      if (pre?.baseBranch) await fetchRemoteBranch(base, pre.baseBranch);
    }
  }
  const targetMain = await resolveTargetMainRef(base, configuredBase);
  const mainHead = targetMain?.oid ?? "";
  const baseBranch = targetMain?.baseBranch ?? configuredBase ?? "main";

  const sandboxes = Object.values(readSandboxes()).filter((sb) => sb.projectRoot === base);
  interface Candidate {
    sb: SandboxRecord;
    detail: RequirementDetail;
    drift: SandboxDriftInfo;
    wtFiles: Set<string>;
    wtTree: string;
    wtHead: string;
  }
  const candidates: Candidate[] = [];
  for (const sb of sandboxes) {
    try {
      const detail = getRequirement(base, sb.requirementId);
      if (detail.state.stage === "cancelled") continue;
      if (detail.completion?.status === "complete") continue;
      if (detail.state.stage === "done" &&
          (detail.state.github?.pr?.state === "merged" || detail.state.deliverySettlement?.landedCommit)) {
        continue;
      }
      const drift = await inspectSandboxDrift(base, sb.requirementId, { includeSiblings: false, fetchRemote: false });
      if (!drift) continue;
      const wt = canonicalRoot(sb.worktreePath);
      const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const wtFiles = listWorktreeTouchedFiles(wt, drift.baseHead);
      const wtTree = await captureWorkingTreeTreeOid(wt, wtHead);
      candidates.push({ sb, detail, drift, wtFiles, wtTree, wtHead });
    } catch {
      // Ignore stale or unreadable sandbox entries.
    }
  }

  const pairConflicts = new Map<string, Set<string>>();
  const pairAutoMerge = new Map<string, Set<string>>();
  for (const c of candidates) {
    pairConflicts.set(c.sb.requirementId, new Set());
    pairAutoMerge.set(c.sb.requirementId, new Set());
  }

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      const overlap = Array.from(a.wtFiles).filter((f) => b.wtFiles.has(f));
      if (overlap.length === 0) continue;
      let commonBase = a.drift.baseHead;
      try {
        const mb = execFileSync("git", ["-C", base, "merge-base", a.wtHead, b.wtHead], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (/^[0-9a-f]{7,64}$/i.test(mb)) commonBase = mb;
      } catch {
        // Use baseHead fallback.
      }
      const mt = await inspectMergeTreeConflict(base, {
        baseRef: commonBase,
        leftRef: a.wtTree,
        rightRef: b.wtTree,
      });
      if (!mt.unavailable && mt.clean) {
        pairAutoMerge.get(a.sb.requirementId)!.add(b.sb.requirementId);
        pairAutoMerge.get(b.sb.requirementId)!.add(a.sb.requirementId);
      } else {
        pairConflicts.get(a.sb.requirementId)!.add(b.sb.requirementId);
        pairConflicts.get(b.sb.requirementId)!.add(a.sb.requirementId);
      }
    }
  }

  const stageRank = (s: string) => (s === "done" ? 0 : s === "coding" ? 1 : 2);

  const entries = candidates.map<MergeOrderEntry>((c) => {
    const conflictsWith = Array.from(pairConflicts.get(c.sb.requirementId) ?? []).sort();
    const autoWith = Array.from(pairAutoMerge.get(c.sb.requirementId) ?? []).sort();
    const reason: MergeOrderEntry["reason"] =
      c.drift.conflictFiles.length > 0
        ? "main_conflict"
        : conflictsWith.length > 0
          ? "sibling_conflict"
          : c.drift.driftStatus === "auto_mergeable" || autoWith.length > 0
            ? "auto_mergeable"
            : "clean_leaf";
    return {
      requirementId: c.sb.requirementId,
      title: c.detail.state.title,
      stage: c.detail.state.stage,
      branch: c.sb.branch,
      aheadCount: c.drift.aheadCount,
      behindCount: c.drift.behindCount,
      driftStatus: c.drift.driftStatus,
      conflictFiles: c.drift.conflictFiles,
      overlapFiles: c.drift.overlapFiles,
      touchedFilesCount: c.wtFiles.size,
      conflictsWithSiblings: conflictsWith,
      autoMergeableSiblings: autoWith,
      pr: c.detail.state.github?.pr ?? null,
      reason,
    };
  });

  entries.sort((a, b) => {
    const aHasMainConflict = a.conflictFiles.length > 0 ? 1 : 0;
    const bHasMainConflict = b.conflictFiles.length > 0 ? 1 : 0;
    if (aHasMainConflict !== bHasMainConflict) return aHasMainConflict - bHasMainConflict;
    const stageDiff = stageRank(a.stage) - stageRank(b.stage);
    if (stageDiff !== 0) return stageDiff;
    if (a.conflictsWithSiblings.length !== b.conflictsWithSiblings.length) {
      return a.conflictsWithSiblings.length - b.conflictsWithSiblings.length;
    }
    if (a.touchedFilesCount !== b.touchedFilesCount) {
      return a.touchedFilesCount - b.touchedFilesCount;
    }
    return a.requirementId.localeCompare(b.requirementId);
  });

  return {
    generatedAt: Date.now(),
    baseBranch,
    mainHead,
    ordered: entries,
  };
}

/**
 * Automatically cascade-syncs remaining non-conflicting sandboxes after one sandbox is merged/applied to main.
 * When `options.cleanOnly` is true (FLOW §4.3 post-merge linkage), only clean zero-edit sibling sandboxes
 * are fast-forwarded automatically; active sandboxes with local commits or dirty edits stay untouched and
 * are reported with `status: "drifted"` (or `"conflict"`) for gentle drift notification.
 */
export async function cascadeSyncProjectSandboxes(
  wbRoot: string,
  mergedReqId?: string,
  options: { cleanOnly?: boolean } = {},
): Promise<CascadeSyncItemResult[]> {
  const base = canonicalRoot(wbRoot);
  const siblings = listProjectSandboxes(base).filter((sb) => sb.requirementId !== mergedReqId);
  const results: CascadeSyncItemResult[] = [];
  for (const sb of siblings) {
    try {
      const detail = getRequirement(base, sb.requirementId);
      if (detail.state.stage === "cancelled") continue;
      if (detail.state.stage === "done" && detail.state.github?.pr?.state === "merged") continue;
      const drift = await inspectSandboxDrift(base, sb.requirementId, { includeSiblings: false, fetchRemote: false });
      if (!drift) continue;
      if (drift.behindCount === 0) {
        results.push({ requirementId: sb.requirementId, status: "up_to_date", behindCount: 0, driftStatus: drift.driftStatus });
        continue;
      }
      if (options.cleanOnly === true) {
        const wt = fs.existsSync(sb.worktreePath) ? canonicalRoot(sb.worktreePath) : "";
        const dirtyCount = wt ? listDirtyPathsExcludingNodeModules(wt).length : 0;
        let isLinearBase = false;
        if (wt) {
          try {
            const wtHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
            isLinearBase = isGitAncestor(wt, wtHead, drift.mainHead);
          } catch {
            isLinearBase = false;
          }
        }
        const hasLocalChanges = drift.aheadCount > 0 || dirtyCount > 0 || !isLinearBase;
        if (hasLocalChanges) {
          results.push({
            requirementId: sb.requirementId,
            status: drift.conflictFiles.length > 0 ? "conflict" : "drifted",
            behindCount: drift.behindCount,
            driftStatus: drift.driftStatus,
            ...(drift.conflictFiles.length > 0 ? { conflictFiles: drift.conflictFiles } : {}),
          });
          continue;
        }
      }
      if (!drift.canAutoSync) {
        results.push({
          requirementId: sb.requirementId,
          status: "conflict",
          behindCount: drift.behindCount,
          driftStatus: drift.driftStatus,
          conflictFiles: drift.conflictFiles,
        });
        continue;
      }
      const synced = await syncSandboxBase(base, sb.requirementId, { fetchRemote: false });
      results.push({
        requirementId: sb.requirementId,
        status: synced.synced ? "synced" : "conflict",
        behindCount: drift.behindCount,
        driftStatus: drift.driftStatus,
        ...(synced.conflictFiles.length > 0 ? { conflictFiles: synced.conflictFiles } : {}),
      });
    } catch (err) {
      results.push({
        requirementId: sb.requirementId,
        status: "error",
        behindCount: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

/** Transitions a requirement (`done`) into `coding` for Agent conflict resolution without losing approval. */
export async function prepareSandboxConflictResolution(
  wbRoot: string,
  reqId: string,
): Promise<RequirementDetail> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  const codeRoot = sandbox ? sandbox.worktreePath : base;
  const snap = await observeGitSnapshot(codeRoot);
  const detail = await prepareRequirementForConflictSync(base, reqId, {
    currentCodeSnapshotHash: snap?.fingerprint ?? null,
  });
  if (sandbox) {
    syncRequirementMirrorToSandbox(base, reqId, sandbox.worktreePath);
  }
  return detail;
}

export async function applySandboxToMain(
  wbRoot: string,
  reqId: string,
): Promise<{
  appliedFiles: string[];
  deletedFiles: string[];
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = getSandboxForRequirement(base, reqId);
  if (!sandbox) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }

  const wt = canonicalRoot(sandbox.worktreePath);
  const wtSnap = await observeGitSnapshot(wt);
  const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
  if (detail.state.stage !== "done" || !detail.state.acceptance) {
    throw new WorkbenchError(
      "acceptance_gate_failed",
      `需求 ${reqId} 尚未完成人工最终验收（当前阶段：${detail.state.stage}），禁止应用沙箱改动`,
    );
  }
  const snapshotMatch = matchesAcceptedOrCleanSyncSnapshot(
    wtSnap?.fingerprint,
    detail.state.acceptance.codeSnapshotHash,
    sandbox,
  );
  if (!wtSnap || !snapshotMatch.matched) {
    throw new WorkbenchError(
      "acceptance_gate_failed",
      `需求 ${reqId} 的沙箱代码在验收后发生了变更，请重新打开需求验证并验收后再应用`,
    );
  }

  const mainSnap = await observeGitSnapshot(base);
  let baseRef = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainSnap?.head ?? null);
  if (!baseRef) {
    if (!mainSnap?.head) {
      throw new WorkbenchError("execution_failed", "无法确定主仓库与沙箱的分叉基准提交");
    }
    baseRef = mainSnap.head;
  }

  const diffTracked = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMT", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );

  const untracked = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "ls-files", "--others", "-z", "--exclude-standard",
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  ).filter((s) => s !== "node_modules" && !s.startsWith("node_modules/"));

  const deleted = splitNullStrings(
    execFileSync("git", [
      "-C", wt, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );

  const appliedFiles = Array.from(new Set([...diffTracked, ...untracked]));

  const copyPlan: Array<{ rel: string; dest: string; bytes: Buffer; mode: number }> = [];
  for (const rel of appliedFiles) {
    const safeSrc = resolveSafePath(wt, rel);
    const srcStat = fs.lstatSync(safeSrc);
    if (srcStat.isSymbolicLink()) {
      throw new WorkbenchError("symlink_not_allowed", `禁止通过沙箱应用符号链接文件: ${rel}`);
    }
    if (!srcStat.isFile()) continue;
    const safeDest = resolveSafePath(base, rel);
    copyPlan.push({
      rel,
      dest: safeDest,
      bytes: fs.readFileSync(safeSrc),
      mode: srcStat.mode & 0o777,
    });
  }

  const deletePlan: Array<{ rel: string; dest: string }> = [];
  for (const rel of deleted) {
    const safeDest = resolveSafePath(base, rel);
    if (fs.existsSync(safeDest)) {
      const destStat = fs.lstatSync(safeDest);
      if (destStat.isSymbolicLink()) {
        throw new WorkbenchError("symlink_not_allowed", `拒绝删除主仓库中的符号链接: ${rel}`);
      }
      if (destStat.isFile()) {
        deletePlan.push({ rel, dest: safeDest });
      }
    }
  }

  const mainTouched = new Set<string>();
  const mainDiff = splitNullStrings(
    execFileSync("git", [
      "-C", base, "diff", "--name-only", "-z", "--no-renames", baseRef,
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );
  for (const f of mainDiff) mainTouched.add(f);
  const mainUntracked = splitNullStrings(
    execFileSync("git", [
      "-C", base, "ls-files", "--others", "-z", "--exclude-standard",
      "--", ".", ":(exclude).workbench", ":(exclude).omp/workbench",
    ]),
  );
  for (const f of mainUntracked) mainTouched.add(f);
  const conflicts = [...appliedFiles, ...deleted].filter((f) => mainTouched.has(f));
  if (conflicts.length > 0) {
    throw new WorkbenchError(
      "revision_conflict",
      `主仓库在沙箱分叉后也修改了相同文件，请手工处理冲突: ${conflicts.slice(0, 10).join(", ")}`,
    );
  }

  for (const item of copyPlan) {
    atomicWriteBuffer(item.dest, item.bytes, item.mode);
  }
  for (const item of deletePlan) {
    fs.rmSync(item.dest, { force: true });
  }

  // Copying files is not a landed Git delivery. Retain the only durable copy until
  // a committed target landing can be verified by the normal delivery flow.
  const project = getProjectStatus(base).project;
  const configuredTarget = (project?.github?.defaultBaseBranch ?? project?.gitee?.defaultBaseBranch)?.trim();
  await recordDeliverySettlement(base, reqId, {
    settlement: {
      acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
      targetBranch: configuredTarget || await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false }),
      landedCommit: null, landedAt: null,
      mainSync: "pending", sandboxCleanup: "pending",
      reason: "沙箱文件已复制到主目录，但尚未提交到主干；已保留沙箱",
    },
  });
  const cascadeResults: CascadeSyncItemResult[] = [];

  const allTouched = [...appliedFiles, ...deleted];
  const touchesWeb = allTouched.some((f) => f.startsWith("src/web/"));
  const touchesBackend = allTouched.some(
    (f) => f.startsWith("src/server/") || f.startsWith("src/hub/") || f.startsWith("src/core/"),
  );
  return { appliedFiles, deletedFiles: deleted, touchesWeb, touchesBackend, cascadeResults };
}

function registeredSandbox(base: string, reqId: string): SandboxRecord | null {
  return readSandboxes()[sandboxKey(base, reqId)] ?? null;
}

function withSandboxDeliveryLocks<T>(
  base: string, sandbox: SandboxRecord | null, kind: string, reqId: string, run: () => Promise<T>,
): Promise<T> {
  const wt = sandbox && fs.existsSync(sandbox.worktreePath) ? canonicalRoot(sandbox.worktreePath) : null;
  const roots = wt && wt !== base ? [base, wt].sort() : [base];
  return withCodeRootLock(roots[0]!, "write", { kind, requirementId: reqId }, () =>
    roots[1] ? withCodeRootLock(roots[1], "write", { kind, requirementId: reqId }, run) : run(),
  );
}

function resolveCommit(base: string, ref: string): string | null {
  try {
    const oid = execFileSync("git", ["-C", base, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

/** Require the accepted state of each changed business path, including deletions
 * and modes. Unrelated target paths may advance independently. Git 2.38 supports
 * these diffs; no newer merge-tree --merge-base option is needed. */
function businessDeltaIsDelivered(base: string, source: string, baseRef: string | null | undefined, landedCommit: string): boolean {
  if (!baseRef || !/^[0-9a-f]{40,64}$/i.test(baseRef)) return false;
  try {
    const changed = splitNullStrings(execFileSync("git", [
      "-C", base, "diff", "--name-only", "--no-renames", "-z", baseRef, source, "--", ".",
      ":(exclude).workbench", ":(exclude).omp/workbench", ":(exclude)node_modules",
    ], { stdio: ["ignore", "pipe", "ignore"] }));
    return treesMatchAtPaths(base, source, landedCommit, changed);
  } catch {
    return false;
  }
}

function treesMatchAtPaths(base: string, source: string, landed: string, paths: string[]): boolean {
  for (let i = 0; i < paths.length; i += 100) {
    try {
      execFileSync("git", [
        "-C", base, "diff", "--quiet", source, landed, "--",
        ...paths.slice(i, i + 100).map((file) => `:(literal)${file}`),
      ], { stdio: "ignore" });
    } catch {
      return false;
    }
  }
  return true;
}

/** Capture actual files, not the sandbox index, without staging or committing
 * user work. Unlike drift's best-effort snapshot, failures must reject cleanup. */
function captureBusinessWorkingTree(wt: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-delivery-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, "index") };
  try {
    execFileSync("git", ["-C", wt, "read-tree", "HEAD"], { env, stdio: "pipe" });
    execFileSync("git", [
      "-C", wt, "add", "-A", "--", ".",
      ":(exclude).workbench", ":(exclude).omp/workbench", ":(exclude)node_modules",
    ], { env, stdio: "pipe" });
    return execFileSync("git", ["-C", wt, "write-tree"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Squash merges and applied uncommitted work can land without sandbox ancestry.
 * Every current dirty business path must also match, including baseline reversions. */
function sandboxContentIsDelivered(base: string, sandbox: SandboxRecord, landedCommit: string): boolean {
  const head = resolveCommit(
    fs.existsSync(sandbox.worktreePath) ? sandbox.worktreePath : base,
    fs.existsSync(sandbox.worktreePath) ? "HEAD" : `refs/heads/${sandbox.branch}`,
  );
  if (!head) return !fs.existsSync(sandbox.worktreePath);
  const branchHead = resolveCommit(base, `refs/heads/${sandbox.branch}`);
  if (branchHead && branchHead !== head && !isGitAncestor(base, branchHead, landedCommit)) return false;
  const dirty = fs.existsSync(sandbox.worktreePath) ? listDirtyPathsExcludingNodeModules(sandbox.worktreePath) : [];
  if (dirty.length === 0) {
    return isGitAncestor(base, head, landedCommit) ||
      businessDeltaIsDelivered(base, head, sandbox.baseHead, landedCommit);
  }
  try {
    const tree = captureBusinessWorkingTree(sandbox.worktreePath);
    return businessDeltaIsDelivered(base, tree, sandbox.baseHead, landedCommit) &&
      treesMatchAtPaths(base, tree, landedCommit, dirty);
  } catch {
    return false;
  }
}

function cleanupSandboxWorktree(
  base: string, reqId: string, sandbox: SandboxRecord,
  options: { discard?: boolean; landedCommit?: string | null } = {},
): void {
  const exists = fs.existsSync(sandbox.worktreePath);
  const wt = exists ? canonicalRoot(sandbox.worktreePath) : sandbox.worktreePath;
  if (!options.discard) {
    if (exists && hasInProgressMergeOrRebase(wt)) {
      throw new WorkbenchError("revision_conflict", "沙箱仍有进行中的合并，已保留沙箱");
    }
    const landed = options.landedCommit ?? resolveCommit(base, "HEAD");
    if (!landed || !sandboxContentIsDelivered(base, sandbox, landed)) {
      throw new WorkbenchError("revision_conflict", "沙箱仍有未确认交付的独有改动，已保留沙箱与分支");
    }
  }
  // --force permits only generated/ignored local files after the business-data
  // checks above. Never fall back to recursive deletion when Git refuses removal.
  if (exists) {
    execFileSync("git", ["-C", base, "worktree", "remove", "--force", wt], { stdio: "pipe" });
  } else {
    execFileSync("git", ["-C", base, "worktree", "prune"], { stdio: "pipe" });
  }
  if (resolveCommit(base, `refs/heads/${sandbox.branch}`)) {
    execFileSync("git", ["-C", base, "branch", "-D", "--", sandbox.branch], { stdio: "pipe" });
  }
  withSandboxLockSync(() => {
    const all = readSandboxes();
    delete all[sandboxKey(base, reqId)];
    writeSandboxes(all);
  });
}

async function settleSandboxCleanup(
  base: string, reqId: string, settlement: DeliverySettlement, sandbox: SandboxRecord | null,
): Promise<{ detail: RequirementDetail; cleanedSandbox: boolean }> {
  let cleanedSandbox = false;
  if (settlement.landedCommit && settlement.landedAt) {
    try {
      if (sandbox) {
        cleanupSandboxWorktree(base, reqId, sandbox, { landedCommit: settlement.landedCommit });
        cleanedSandbox = true;
      }
      settlement = { ...settlement, sandboxCleanup: sandbox ? "complete" : "not_required" };
    } catch (err) {
      const reason = sanitizeOutput(err instanceof Error ? err.message : String(err), 600).text;
      settlement = {
        ...settlement, sandboxCleanup: "pending",
        reason: [settlement.reason, `沙箱清理失败：${reason}`].filter(Boolean).join("；"),
      };
    }
  }
  const detail = await recordDeliverySettlement(base, reqId, { settlement });
  return { detail, cleanedSandbox };
}

/**
 * Inspects whether a sandbox worktree has undelivered unique commits or uncommitted business changes (WB-20 / FLOW §4.3).
 */
export function inspectSandboxUnsavedWork(
  wbRoot: string,
  reqId: string,
): { hasSandbox: boolean; hasUnsavedWork: boolean; aheadCount: number; dirtyFiles: string[]; branch: string | null } {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  if (!sandbox) {
    return { hasSandbox: false, hasUnsavedWork: false, aheadCount: 0, dirtyFiles: [], branch: null };
  }
  const exists = fs.existsSync(sandbox.worktreePath);
  const wt = exists ? canonicalRoot(sandbox.worktreePath) : base;
  const headRef = exists ? "HEAD" : `refs/heads/${sandbox.branch}`;
  const dirtyFiles = exists ? listDirtyPathsExcludingNodeModules(wt) : [];
  let aheadCount = 0;
  let aheadUnknown = false;
  if (!sandbox.baseHead) {
    aheadUnknown = true;
  } else {
    try {
      aheadCount =
        Number(
          execFileSync("git", ["-C", wt, "rev-list", "--count", `${sandbox.baseHead}..${headRef}`], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim(),
        ) || 0;
    } catch {
      aheadUnknown = true;
    }
  }
  return {
    hasSandbox: true,
    hasUnsavedWork: aheadUnknown || aheadCount > 0 || dirtyFiles.length > 0,
    aheadCount,
    dirtyFiles,
    branch: sandbox.branch,
  };
}

/**
 * Safe sandbox cleanup when cancelling a requirement (WB-20 / FLOW §4.3):
 * automatically removes clean sandboxes with zero undelivered work, while RETAINING worktree & branch
 * when unique commits or local edits exist (unless `options.discard === true`).
 */
export function cleanupSandboxOnCancel(
  wbRoot: string,
  reqId: string,
  options: { discard?: boolean } = {},
): { cleaned: boolean; retained: boolean; aheadCount: number; dirtyFiles: string[]; branch: string | null } {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  if (!sandbox) {
    return { cleaned: false, retained: false, aheadCount: 0, dirtyFiles: [], branch: null };
  }
  const info = inspectSandboxUnsavedWork(base, reqId);
  if (info.hasUnsavedWork && options.discard !== true) {
    return {
      cleaned: false,
      retained: true,
      aheadCount: info.aheadCount,
      dirtyFiles: info.dirtyFiles,
      branch: info.branch,
    };
  }
  cleanupSandboxWorktree(base, reqId, sandbox, { discard: options.discard });
  return {
    cleaned: true,
    retained: false,
    aheadCount: info.aheadCount,
    dirtyFiles: info.dirtyFiles,
    branch: info.branch,
  };
}

/** Explicitly discards a requirement's worktree sandbox and branch (e.g. after inspecting a cancelled sandbox). */
export function discardSandboxWorktree(wbRoot: string, reqId: string): { discarded: boolean; branch: string | null } {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  if (!sandbox) return { discarded: false, branch: null };
  const branch = sandbox.branch;
  cleanupSandboxWorktree(base, reqId, sandbox, { discard: true });
  return { discarded: true, branch };
}

async function requireLocalDeliveryTarget(base: string): Promise<string> {
  const project = getProjectStatus(base).project;
  const targetBranch = (project?.github?.defaultBaseBranch ?? project?.gitee?.defaultBaseBranch)?.trim() ||
    await resolveDefaultBaseBranch(base, "origin", { allowCurrentBranch: false });
  const currentBranch = execFileSync("git", ["-C", base, "branch", "--show-current"], { encoding: "utf8" }).trim();
  if (!targetBranch || currentBranch !== targetBranch || !resolveCommit(base, `refs/heads/${targetBranch}`)) {
    throw new WorkbenchError("invalid_transition", "无法确认主目录位于目标主干分支，请先配置目标分支并切回该分支，已保留现状");
  }
  return currentBranch;
}

/**
 * One-click local main integration for an accepted sandbox requirement (WB-20 / FLOW §4.2 & §4.3):
 * 1. Verifies acceptance state and exact content-tree OID match (rejecting stale/altered trees).
 * 2. Detects drift/conflict against local main (connecting to conflict-resolve flow on true conflicts).
 * 3. Squashes all WIP checkpoint commits + uncommitted non-workbench edits into 1 clean commit, verifying tree stability.
 * 4. Fast-forwards or cleanly merges onto local main, confirms the commit landed on main HEAD BEFORE cleaning up sandbox.
 * 5. Persists `DeliveryRecord`, cleans up sandbox, and cascade-syncs clean sibling sandboxes (reporting dirty siblings as drifted).
 */
export async function mergeSandboxToMain(
  wbRoot: string,
  reqId: string,
  options: { commitMessage?: string; note?: string; expectedRevision?: number } = {},
): Promise<{
  detail: RequirementDetail;
  delivery: NonNullable<RequirementDetail["state"]["delivery"]>;
  squashedCount: number;
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  const sandbox = registeredSandbox(base, reqId);
  const existing = getRequirement(base, reqId);
  if (options.expectedRevision !== undefined && existing.state.revision !== options.expectedRevision) {
    throw new WorkbenchError("revision_conflict", `版本冲突：期望 revision=${options.expectedRevision}，实际 revision=${existing.state.revision}`);
  }
  if (existing.completion?.status === "complete" && !sandbox && existing.state.delivery) {
    const files = existing.state.delivery.files;
    return {
      detail: existing, delivery: existing.state.delivery, squashedCount: 0,
      touchesWeb: files.some((f) => f.startsWith("src/web/")),
      touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
      cascadeResults: [],
    };
  }
  const previous = existing.state.deliverySettlement;
  if (existing.state.stage === "done" && existing.state.acceptance && existing.state.delivery &&
      previous?.acceptedAt === existing.state.acceptance.acceptedAt &&
      previous.mode === "local_merge" && previous.landedCommit && previous.landedAt) {
    return withSandboxDeliveryLocks(base, sandbox, "deliver_merge", reqId, async () => {
      const branch = await requireLocalDeliveryTarget(base);
      const synced = branch === previous.targetBranch && isGitAncestor(base, previous.landedCommit!, "HEAD");
      const settlement: DeliverySettlement = {
        ...previous, mainSync: synced ? "complete" : "pending",
        reason: synced ? null : "主目录尚未位于包含交付提交的目标分支，已保留现状",
      };
      await recordDeliverySettlement(base, reqId, { settlement });
      const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox);
      const files = existing.state.delivery!.files;
      return {
        detail: settled.detail, delivery: existing.state.delivery!, squashedCount: 0,
        touchesWeb: files.some((f) => f.startsWith("src/web/")),
        touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
        cascadeResults: synced ? await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true }) : [],
      };
    });
  }
  if (!sandbox || !fs.existsSync(sandbox.worktreePath)) {
    throw new WorkbenchError("not_found", `未找到需求 ${reqId} 的活跃 Worktree 沙箱`);
  }
  const wt = canonicalRoot(sandbox.worktreePath);

  return withSandboxDeliveryLocks(base, sandbox, "deliver_merge", reqId, async () => {
      const wtSnap = await observeGitSnapshot(wt);
      const detail = getRequirement(base, reqId, { currentCodeSnapshotHash: wtSnap?.fingerprint ?? null });
      if (options.expectedRevision !== undefined && detail.state.revision !== options.expectedRevision) {
        throw new WorkbenchError(
          "revision_conflict",
          `版本冲突：期望 revision=${options.expectedRevision}，实际 revision=${detail.state.revision}`,
        );
      }
      if (detail.state.stage !== "done" || !detail.state.acceptance) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          `需求 ${reqId} 尚未完成人工最终验收（当前阶段：${detail.state.stage}），禁止合入主干`,
        );
      }
      const snapshotMatch = matchesAcceptedOrCleanSyncSnapshot(
        wtSnap?.fingerprint,
        detail.state.acceptance.codeSnapshotHash,
        sandbox,
      );
      if (!wtSnap || !snapshotMatch.matched) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          `需求 ${reqId} 的沙箱代码内容树在验收后发生了变更，请重新验证受影响条件并确认后再合入主干`,
          { requiresReverify: true },
        );
      }

      const currentBranch = await requireLocalDeliveryTarget(base);
      const landedHead = resolveCommit(base, "HEAD");
      // Resume a merge/file-copy that landed before its bookkeeping completed.
      // Squash commits can deliver content without merging the sandbox ancestry.
      if (landedHead && sandboxContentIsDelivered(base, sandbox, landedHead)) {
        const files = Array.from(listWorktreeTouchedFiles(wt, sandbox.baseHead || landedHead));
        const delivery = {
          deliveredAt: Date.now(), commitHash: landedHead, shortHash: landedHead.slice(0, 7),
          commitMessage: options.commitMessage?.trim() || buildSuggestedCommitMessage(reqId, detail.state.title, detail.specMarkdown, files),
          files, branch: currentBranch,
          ...(options.note?.trim() ? { note: options.note.trim() } : {}),
        };
        const delivered = await recordLocalDelivery(base, reqId, {
          delivery, expectedRevision: options.expectedRevision,
        });
        const settlement: DeliverySettlement = {
          acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
          targetBranch: currentBranch, landedCommit: landedHead, landedAt: delivery.deliveredAt,
          mainSync: "complete", sandboxCleanup: "pending", reason: null,
        };
        await recordDeliverySettlement(base, reqId, { settlement, expectedRevision: delivered.state.revision });
        const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox);
        return {
          detail: settled.detail, delivery, squashedCount: 0,
          touchesWeb: files.some((f) => f.startsWith("src/web/")),
          touchesBackend: files.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
          cascadeResults: await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true }),
        };
      }

      const drift = await inspectSandboxDrift(base, reqId, { includeSiblings: false, fetchRemote: false });
      if (drift && drift.conflictFiles.length > 0) {
        throw new WorkbenchError(
          "revision_conflict",
          `沙箱分支与本地主干存在真实合并冲突（${drift.conflictFiles.slice(0, 6).join("、")}），请先同步主干并消解冲突后重新验证`,
          { conflictFiles: drift.conflictFiles, needsConflictResolve: true },
        );
      }
      if (drift && drift.behindCount > 0) {
        throw new WorkbenchError(
          "acceptance_gate_failed",
          "本地主干基线在验收后已前进，请先同步主干并重新验证确认后再合入主干",
          { requiresReverify: true, needsSyncBase: true },
        );
      }
      if (drift?.mainDirty) {
        const mainDirtyPaths = listDirtyPathsExcludingNodeModules(base);
        const wtFiles = listWorktreeTouchedFiles(wt, drift.baseHead);
        const overlap = mainDirtyPaths.filter((p) => wtFiles.has(p));
        if (overlap.length > 0) {
          throw new WorkbenchError(
            "revision_conflict",
            `主仓库存在未提交改动且与当前需求文件重叠（${overlap.slice(0, 6).join("、")}），请先清理主仓库后再合入`,
            { conflictFiles: overlap },
          );
        }
      }

      const mainHeadBefore = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const mainBranchRaw = execFileSync("git", ["-C", base, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const mainBranch = mainBranchRaw && mainBranchRaw !== "HEAD" ? mainBranchRaw : null;
      if (!mainBranch) {
        throw new WorkbenchError("invalid_transition", "主仓库当前处于 detached HEAD 状态，请先切回目标分支后再合入");
      }
      if (drift?.baseBranch && !drift.baseBranch.includes("/") && mainBranch !== drift.baseBranch) {
        throw new WorkbenchError(
          "invalid_transition",
          `主仓库当前分支为 ${mainBranch}，与目标基线分支 ${drift.baseBranch} 不一致，请切换后再合入`,
        );
      }
      const baseRef = resolveEffectiveSandboxBaseRef(base, wt, sandbox, mainHeadBefore) || sandbox.baseHead || mainHeadBefore;

      const commitMessage =
        options.commitMessage?.trim() ||
        buildSuggestedCommitMessage(
          detail.state.id,
          detail.state.title,
          detail.specMarkdown,
          detail.acceptanceSnapshot?.git.files.map((f) => f.path),
        );

      // Squash all WIP commits + uncommitted edits into 1 clean commit on sandbox branch.
      const squashed = await squashBranchCommitsToSingleCommit(wt, baseRef, commitMessage);
      if (
        squashed.beforeFingerprint &&
        squashed.afterFingerprint &&
        squashed.beforeFingerprint !== squashed.afterFingerprint
      ) {
        if (squashed.origHead) {
          try {
            execFileSync("git", ["-C", wt, "reset", "--soft", squashed.origHead], { stdio: "ignore" });
          } catch {
            // Ignore rollback error.
          }
        }
        throw new WorkbenchError(
          "acceptance_gate_failed",
          "压缩提交后文件树与验收快照不一致，已取消合入，请重新验证受影响条件",
          { requiresReverify: true },
        );
      }

      // Integrate squashed commit onto local main checkout.
      const canFastForward = isGitAncestor(base, mainHeadBefore, squashed.commitHash);
      const mergeEnv = resolveGitCommitEnv(base);
      try {
        if (canFastForward) {
          execFileSync("git", ["-C", base, "merge", "--ff-only", sandbox.branch], { stdio: "pipe", env: mergeEnv });
        } else {
          execFileSync("git", ["-C", base, "merge", "--no-edit", sandbox.branch], { stdio: "pipe", env: mergeEnv });
        }
      } catch (err) {
        try {
          execFileSync("git", ["-C", base, "merge", "--abort"], { stdio: "ignore" });
        } catch {
          // Ignore abort cleanup.
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new WorkbenchError(
          "revision_conflict",
          `合入本地主干时发生合并冲突，请先执行「同步主干 / 解决冲突」流程后再合入：${sanitizeOutput(msg, 300).text}`,
          { needsConflictResolve: true },
        );
      }

      // Confirm landed commit is actually reachable on main HEAD before removing the sandbox!
      const mainHeadAfter = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (!isGitAncestor(base, squashed.commitHash, mainHeadAfter)) {
        throw new WorkbenchError("execution_failed", "未能确认交付提交已落地到主干，已保留沙箱以防改动丢失");
      }
      const shortHash = execFileSync("git", ["-C", base, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
      const delivery = {
        deliveredAt: Date.now(),
        commitHash: mainHeadAfter,
        shortHash: shortHash || mainHeadAfter.slice(0, 7),
        commitMessage,
        files: squashed.files,
        branch: mainBranch,
        ...(options.note?.trim() ? { note: options.note.trim() } : {}),
      };

      const postSnap = await observeGitSnapshot(base);
      const deliveredDetail = await recordLocalDelivery(base, reqId, {
        delivery,
        expectedRevision: options.expectedRevision,
        currentCodeSnapshotHash: postSnap?.fingerprint ?? null,
      });

      // Persist verified landing BEFORE attempting any destructive cleanup.
      const settlement: DeliverySettlement = {
        acceptedAt: detail.state.acceptance.acceptedAt, mode: "local_merge",
        targetBranch: mainBranch, landedCommit: mainHeadAfter, landedAt: delivery.deliveredAt,
        mainSync: "complete", sandboxCleanup: "pending", reason: null,
      };
      await recordDeliverySettlement(base, reqId, {
        settlement, expectedRevision: deliveredDetail.state.revision,
        currentCodeSnapshotHash: postSnap?.fingerprint ?? null,
      });
      const { detail: updatedDetail } = await settleSandboxCleanup(base, reqId, settlement, sandbox);
      const cascadeResults = await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true });

      const touchesWeb = squashed.files.some((f) => f.startsWith("src/web/"));
      const touchesBackend = squashed.files.some(
        (f) =>
          f.startsWith("src/server/") ||
          f.startsWith("src/hub/") ||
          f.startsWith("src/core/") ||
          f.startsWith("src/cli/") ||
          f.startsWith("src/mcp/"),
      );

      return {
        detail: updatedDetail,
        delivery,
        squashedCount: squashed.squashedCount,
        touchesWeb,
        touchesBackend,
        cascadeResults,
      };
  });
}

export type SandboxPrSyncDeps = GitHubCommandDeps & {
  giteeDeps?: GiteeApiDeps;
  giteeToken?: string | null;
  fetchRemoteBranch?: typeof fetchRemoteBranch;
  fetchAndFastForwardBranch?: typeof fetchAndFastForwardBranch;
};

/** Provider-aware, resumable PR wrap-up. A closed PR is never landing proof. */
export async function syncSandboxPrAndCleanup(
  wbRoot: string,
  reqId: string,
  options: { forceCleanup?: boolean } = {},
  deps?: SandboxPrSyncDeps,
): Promise<{
  detail: RequirementDetail;
  pr: NonNullable<NonNullable<RequirementDetail["state"]["github"]>["pr"]>;
  cleanedSandbox: boolean;
  mainUpdated: boolean;
  mainSyncReason: string | null;
  mainSyncReasonRef?: StructuredMessageRef | null;
  touchesWeb: boolean;
  touchesBackend: boolean;
  cascadeResults?: CascadeSyncItemResult[];
}> {
  assertRequirementId(reqId);
  const base = canonicalRoot(wbRoot);
  return withSandboxDeliveryLocks(base, registeredSandbox(base, reqId), "deliver_pr_sync", reqId, async () => {
    const current = getRequirement(base, reqId);
    const repo = current.state.github?.repo;
    const existingPr = current.state.github?.pr;
    if (!repo || !existingPr) throw new WorkbenchError("not_found", `需求 ${reqId} 尚未创建关联的 PR`);
    const isGitee = current.state.github?.provider === "gitee" || /gitee\.com/i.test(existingPr.url);
    const token = (deps?.giteeToken ?? deps?.giteeDeps?.token ?? process.env.GITEE_ACCESS_TOKEN ?? "").trim();
    if (isGitee && !token) throw new WorkbenchError("invalid_input", "尚未配置 Gitee 私人令牌 (Access Token)");
    const latestPr = isGitee
      ? await viewGiteePr({ repo, prNumber: existingPr.number, token: token! }, deps?.giteeDeps)
      : await viewGitHubPr({ root: base, repo, prNumber: existingPr.number }, deps);
    let detail = await recordRequirementGitHubSync(base, reqId, {
      prPatch: latestPr,
      ...(!isGitee && latestPr.state === "merged" && current.state.github?.issue ? { issuePatch: { state: "closed" } } : {}),
      eventKind: "github_pr_synced",
      summary: `同步 ${isGitee ? "Gitee" : "GitHub"} PR #${latestPr.number} 状态：${latestPr.state}`,
      detail: latestPr.url,
    });
    const sandbox = registeredSandbox(base, reqId);
    let cleanedSandbox = false;
    let mainUpdated = false;
    let mainSyncReason: string | null = null;
    let mainSyncReasonRef: StructuredMessageRef | null = null;
    let cascadeResults: CascadeSyncItemResult[] | undefined;
    if (latestPr.state === "merged" && current.state.stage === "done" && current.state.acceptance &&
        !(current.completion?.status === "complete" && !sandbox)) {
      const targetBranch = latestPr.baseBranch || "main";
      const previous = current.state.deliverySettlement;
      let settlement: DeliverySettlement = previous?.acceptedAt === current.state.acceptance.acceptedAt && previous.mode === "pr"
        ? { ...previous, targetBranch, reason: null }
        : {
          acceptedAt: current.state.acceptance.acceptedAt, mode: "pr", targetBranch,
          landedCommit: null, landedAt: null, mainSync: "pending",
          sandboxCleanup: sandbox ? "pending" : "not_required", reason: null,
        };
      try {
        // Fetch independently of main's cleanliness: the remote can prove landing
        // even when the local checkout must be left untouched.
        const fetched = await (deps?.fetchRemoteBranch ?? fetchRemoteBranch)(base, targetBranch, "origin");
        const remoteHead = resolveCommit(base, `refs/remotes/origin/${targetBranch}`);
        if (!fetched.ok || !remoteHead) throw new Error(fetched.error || "无法获取目标分支以确认 PR 交付提交");
        const mergeCommit = latestPr.mergeCommit && /^[0-9a-f]{40,64}$/i.test(latestPr.mergeCommit)
          ? resolveCommit(base, latestPr.mergeCommit) : null;
        const acceptedHash = current.state.acceptance.codeSnapshotHash;
        const deliveredCommit = current.state.delivery?.prNumber === latestPr.number &&
            current.state.delivery.deliveredAt >= current.state.acceptance.acceptedAt &&
            await computeSelectedFilesContentTreeFingerprint(base, [], current.state.delivery.commitHash) === acceptedHash
          ? resolveCommit(base, current.state.delivery.commitHash) : null;
        const sandboxSnap = sandbox && fs.existsSync(sandbox.worktreePath)
          ? await observeGitSnapshot(sandbox.worktreePath) : null;
        const sandboxAccepted = sandbox && sandboxSnap && matchesAcceptedOrCleanSyncSnapshot(
          sandboxSnap.fingerprint, acceptedHash, sandbox,
        ).matched;
        const sandboxHead = sandboxAccepted && sandboxSnap &&
            await computeSelectedFilesContentTreeFingerprint(base, [], sandboxSnap.head) === sandboxSnap.fingerprint
          ? sandboxSnap.head : null;
        const acceptedBase = readRequirementBundle(base, reqId).acceptanceSnapshot?.git.baselineHead ??
          current.state.baseline?.head ?? sandbox?.baseHead ?? null;
        const candidate = mergeCommit && isGitAncestor(base, mergeCommit, remoteHead) ? mergeCommit : remoteHead;
        const proof = (
          await computeSelectedFilesContentTreeFingerprint(base, [], candidate) === acceptedHash ||
          (deliveredCommit && businessDeltaIsDelivered(base, deliveredCommit, acceptedBase, candidate)) ||
          (sandboxHead && businessDeltaIsDelivered(base, sandboxHead, sandbox?.baseHead ?? acceptedBase, candidate))
        ) ? candidate : null;
        if (!settlement.landedCommit && proof) {
          settlement = { ...settlement, landedCommit: proof, landedAt: latestPr.mergedAt ?? Date.now() };
        }
        if (!settlement.landedCommit || !settlement.landedAt) throw new Error("PR 已标记合并，但尚无可验证的目标分支落地提交");
        await recordDeliverySettlement(base, reqId, { settlement });
        const beforeHead = resolveCommit(base, "HEAD");
        const ff = await (deps?.fetchAndFastForwardBranch ?? fetchAndFastForwardBranch)(base, targetBranch, "origin");
        const afterHead = resolveCommit(base, "HEAD");
        mainUpdated = ff.updated && beforeHead !== afterHead;
        const branch = execFileSync("git", ["-C", base, "branch", "--show-current"], { encoding: "utf8" }).trim();
        const synced = ff.reason === null && branch === targetBranch && !!afterHead &&
          isGitAncestor(base, remoteHead, afterHead) && isGitAncestor(base, settlement.landedCommit, afterHead);
        mainSyncReasonRef = synced ? null : ff.reasonRef ?? null;
        mainSyncReason = synced ? null : ff.reason ?? "主目录尚未同步到目标交付提交";
        settlement = { ...settlement, mainSync: synced ? "complete" : "pending", reason: synced ? null : mainSyncReason };
      } catch (err) {
        mainSyncReason = sanitizeOutput(err instanceof Error ? err.message : String(err), 600).text;
        settlement = { ...settlement, mainSync: "pending", reason: mainSyncReason };
      }
      // Even failed syncs are durable, and cleanup can resume with no directory.
      await recordDeliverySettlement(base, reqId, { settlement });
      const settled = await settleSandboxCleanup(base, reqId, settlement, sandbox);
      detail = settled.detail;
      cleanedSandbox = settled.cleanedSandbox;
      if (detail.state.deliverySettlement?.mainSync === "complete") {
        cascadeResults = await cascadeSyncProjectSandboxes(base, reqId, { cleanOnly: true });
      }
    } else if (latestPr.state === "closed" && options.forceCleanup && sandbox) {
      // This is the existing explicit user discard, not successful delivery.
      cleanupSandboxWorktree(base, reqId, sandbox, { discard: true });
      cleanedSandbox = true;
    }
    const touchedFiles = current.state.delivery?.files ??
      readRequirementBundle(base, reqId).acceptanceSnapshot?.git.files.map((f) => f.path) ?? [];
    const remaining = registeredSandbox(base, reqId);
    const snapshot = await observeGitSnapshot(remaining && fs.existsSync(remaining.worktreePath) ? remaining.worktreePath : base);
    detail = getRequirement(base, reqId, { currentCodeSnapshotHash: snapshot?.fingerprint ?? null });
    return {
      detail, pr: latestPr, cleanedSandbox, mainUpdated, mainSyncReason, mainSyncReasonRef,
      touchesWeb: touchedFiles.some((f) => f.startsWith("src/web/")),
      touchesBackend: touchedFiles.some((f) => /^(src\/(server|hub|core|cli|mcp)\/)/.test(f)),
      ...(cascadeResults ? { cascadeResults } : {}),
    };
  });
}
