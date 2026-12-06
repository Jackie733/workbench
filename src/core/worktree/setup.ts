import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "../code_lock.ts";
import { getProjectStatus } from "../engine.ts";
import { WorkbenchError } from "../errors.ts";
import { atomicWriteBuffer, atomicWriteFile, canonicalRoot, readBoundedText, resolveSafePath } from "../fs.ts";
import { observeGitSnapshot, resolveGitCommitEnv, resolveTargetMainRef } from "../git.ts";
import {
  getSandboxForRequirement,
  readSandboxes,
  sandboxKey,
  withSandboxLockSync,
  writeSandboxes,
  type SandboxRecord,
} from "../sandbox.ts";
import { isProjectInitialized } from "../store.ts";
import { type ProjectMetadata, type RequirementDetail } from "../types.ts";
import { assertRequirementId, sanitizeOutput } from "../validate.ts";
import { inspectSandboxDrift, syncSandboxBase } from "./drift.ts";
import { hasInProgressMergeOrRebase, isGitAncestor, listDirtyPathsExcludingNodeModules, splitNullStrings, syncRequirementMirrorToSandbox, worktreesBaseDir } from "./shared.ts";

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

function batchFilterGitIgnoredPaths(repoDir: string, relPaths: string[]): Set<string> {
  if (relPaths.length === 0) return new Set();
  try {
    const input = `${relPaths.join("\0")}\0`;
    const out = execFileSync("git", ["-C", repoDir, "check-ignore", "--stdin", "-z"], {
      input,
      stdio: ["pipe", "pipe", "ignore"],
    });
    return new Set(out.toString("utf8").split("\0").filter(Boolean));
  } catch (err) {
    // git check-ignore exits 1 when none of the paths are ignored; stdout may still be empty.
    const stdout = (err as { stdout?: Buffer | string })?.stdout;
    if (stdout && stdout.length > 0) {
      const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
      return new Set(text.split("\0").filter(Boolean));
    }
    return new Set();
  }
}

function ensureWorktreeLocalExcludeBatch(wt: string, relPaths: string[]): void {
  if (relPaths.length === 0) return;
  withSandboxLockSync(() => {
    try {
      const excludeRel = execFileSync("git", ["-C", wt, "rev-parse", "--git-path", "info/exclude"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!excludeRel) return;
      const excludeFile = path.isAbsolute(excludeRel) ? excludeRel : path.resolve(wt, excludeRel);
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const current = fs.existsSync(excludeFile) ? readBoundedText(excludeFile, 128 * 1024) : "";
      const existingLines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
      const additions: string[] = [];
      for (const relPath of relPaths) {
        const entry = `/${relPath.replace(/^\/+/, "")}`;
        if (!existingLines.has(entry) && !existingLines.has(relPath)) {
          existingLines.add(entry);
          additions.push(entry);
        }
      }
      if (additions.length === 0) return;
      const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      atomicWriteFile(excludeFile, `${current}${sep}${additions.join("\n")}\n`, { durable: false });
    } catch {
      // Best-effort local exclude guard.
    }
  });
}

/**
 * Copies gitignored local config files listed in `.worktreeinclude` / `project.worktree.copyFiles`
 * into a new worktree. Strictly verifies each file is gitignored so unignored secrets can never be
 * swept into automatic WIP commits.
 */
function copyGitIgnoredLocalConfigs(base: string, wt: string, projectMeta: ProjectMetadata | null): string[] {
  const specs = collectIncludeFileSpecs(base, projectMeta);
  if (specs.length === 0) return [];
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    for (const rel of expandCandidateFilesForInclude(base, spec)) {
      if (seen.has(rel) || candidates.length >= MAX_COPY_FILES * 2) continue;
      seen.add(rel);
      candidates.push(rel);
    }
  }
  if (candidates.length === 0) return [];

  // Batched security gate: 1 git check-ignore call for the entire candidate list on base.
  const ignoredInBase = batchFilterGitIgnoredPaths(base, candidates);
  const validCandidates: Array<{ rel: string; src: string; mode: number }> = [];
  for (const rel of candidates) {
    if (validCandidates.length >= MAX_COPY_FILES) break;
    if (!ignoredInBase.has(rel)) continue;
    try {
      const src = resolveSafePath(base, rel);
      const stat = fs.lstatSync(src);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_COPY_FILE_BYTES) continue;
      validCandidates.push({ rel, src, mode: stat.mode & 0o777 });
    } catch {
      // Skip unreadable or unsafe path.
    }
  }
  if (validCandidates.length === 0) return [];

  // Double guard inside the worktree in 1 batched check-ignore + 1 batched info/exclude update.
  let ignoredInWt = batchFilterGitIgnoredPaths(wt, validCandidates.map((c) => c.rel));
  const missingInWt = validCandidates.filter((c) => !ignoredInWt.has(c.rel)).map((c) => c.rel);
  if (missingInWt.length > 0) {
    ensureWorktreeLocalExcludeBatch(wt, missingInWt);
    ignoredInWt = batchFilterGitIgnoredPaths(wt, validCandidates.map((c) => c.rel));
  }

  const copied: string[] = [];
  for (const item of validCandidates) {
    if (!ignoredInWt.has(item.rel)) continue;
    try {
      const dst = resolveSafePath(wt, item.rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        // L4 APFS / CoW reflink fast clone on supported filesystems (macOS APFS, Linux Btrfs/XFS).
        fs.copyFileSync(item.src, dst, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(dst, item.mode);
      } catch {
        atomicWriteBuffer(dst, fs.readFileSync(item.src), { mode: item.mode, durable: false });
      }
      copied.push(item.rel);
    } catch {
      // Skip unreadable or unsafe path.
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

const prewarmingSandboxes = new Set<string>();

/**
 * L4 Background Worktree Pre-Warming: asynchronously creates the isolated Git worktree while the human
 * is reviewing a submitted design, so clicking "Approve" enters coding instantaneously.
 * Strictly skips when worktree isolation is disabled or when a custom `setupScript` is configured
 * (so setup failures/retries remain surfaced deterministically on explicit approval).
 */
export function prewarmWorktreeInBackground(wbRoot: string, reqId: string, branchPrefix: "feat" | "fix" = "feat"): void {
  let base: string;
  try {
    assertRequirementId(reqId);
    base = canonicalRoot(wbRoot);
  } catch {
    return;
  }
  const key = sandboxKey(base, reqId);
  if (prewarmingSandboxes.has(key)) return;
  if (getSandboxForRequirement(base, reqId)) return;
  try {
    const projectMeta = isProjectInitialized(base) ? getProjectStatus(base).project : null;
    if (projectMeta?.worktree?.enabled === false) return;
    if (projectMeta?.worktree?.setupScript?.trim()) return;
  } catch {
    return;
  }
  prewarmingSandboxes.add(key);
  void createOrReuseWorktree(base, reqId, { branchPrefix })
    .catch(() => {
      // Strictly best-effort background pre-warm; never disrupts design completion.
    })
    .finally(() => {
      prewarmingSandboxes.delete(key);
    });
}
