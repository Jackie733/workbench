import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withCodeRootLock } from "../code_lock.ts";
import { atomicWriteBuffer, atomicWriteFile, canonicalRoot, readBoundedText, resolveSafePath, resolveSafeSubpath } from "../fs.ts";
import { execGit } from "../git/commands.ts";
import { getSandboxForRequirement, readSandboxes, sandboxKey, type SandboxRecord } from "../sandbox.ts";
import { isProjectInitialized, readRequirementStateOnly } from "../store.ts";
import { MAX_EVIDENCE_BYTES, WORKBENCH_DIR } from "../types.ts";
import { assertRequirementId } from "../validate.ts";

function mirrorFileIfChanged(
  srcFile: string,
  dstFile: string,
  options: { maxBytes?: number; mode?: number; isText?: boolean } = {},
): void {
  let srcStat: fs.Stats;
  try {
    srcStat = fs.lstatSync(srcFile);
  } catch {
    return;
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) return;
  const expectedSize = options.maxBytes ? Math.min(srcStat.size, options.maxBytes) : srcStat.size;
  try {
    const dstStat = fs.lstatSync(dstFile);
    if (
      !dstStat.isSymbolicLink() &&
      dstStat.isFile() &&
      dstStat.size === expectedSize &&
      Math.trunc(dstStat.mtimeMs) === Math.trunc(srcStat.mtimeMs)
    ) {
      return;
    }
  } catch {
    // Destination does not exist yet.
  }
  if (options.isText) {
    const content = readBoundedText(srcFile, options.maxBytes ?? 512 * 1024);
    atomicWriteFile(dstFile, content, { durable: false });
  } else if (!options.maxBytes || srcStat.size <= options.maxBytes) {
    try {
      fs.copyFileSync(srcFile, dstFile, fs.constants.COPYFILE_FICLONE);
      if (options.mode !== undefined) fs.chmodSync(dstFile, options.mode);
    } catch {
      atomicWriteBuffer(dstFile, fs.readFileSync(srcFile), { mode: options.mode, durable: false });
    }
  } else {
    const buf = fs.readFileSync(srcFile);
    const bounded = buf.subarray(0, options.maxBytes);
    atomicWriteBuffer(dstFile, bounded, { mode: options.mode, durable: false });
  }
  try {
    fs.utimesSync(dstFile, srcStat.atime, srcStat.mtime);
  } catch {
    // Best-effort mtime preservation for incremental skipping.
  }
}

function resolveHubDataDir(): string {
  const custom = process.env.WORKBENCH_HUB_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".workbench-hub");
}

export function worktreesBaseDir(): string {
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
      mirrorFileIfChanged(srcFile, resolveSafeSubpath(dstItemDir, wt, name), { maxBytes: 512 * 1024, isText: true });
    }
  }

  // Mirror parent requirement's design.md when this is a spawned sub-requirement so handoff references resolve inside the worktree.
  try {
    const state = readRequirementStateOnly(base, reqId, { verifiedBase: base });
    const parentId = state.parentId;
    if (parentId) {
      const parentDesignSrc = resolveSafePath(base, `${WORKBENCH_DIR}/items/${parentId}/design.md`);
      if (fs.existsSync(parentDesignSrc)) {
        const dstParentDir = resolveSafePath(wt, `${WORKBENCH_DIR}/items/${parentId}`);
        fs.mkdirSync(dstParentDir, { recursive: true });
        mirrorFileIfChanged(parentDesignSrc, resolveSafeSubpath(dstParentDir, wt, "design.md"), {
          maxBytes: 512 * 1024,
          isText: true,
        });
      }
    }
  } catch {
    // Best-effort parent mirror.
  }

  // Mirror attachments as binary copies so relative paths inside the worktree resolve.
  const srcAttachments = path.join(srcItemDir, "attachments");
  if (fs.existsSync(srcAttachments) && fs.lstatSync(srcAttachments).isDirectory()) {
    const dstAttachments = resolveSafeSubpath(dstItemDir, wt, "attachments");
    fs.mkdirSync(dstAttachments, { recursive: true });
    for (const entry of fs.readdirSync(srcAttachments, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const srcFile = path.join(srcAttachments, entry.name);
      const stat = fs.lstatSync(srcFile);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      mirrorFileIfChanged(srcFile, path.join(dstAttachments, entry.name), { mode: stat.mode & 0o777 });
    }
  }

  // Mirror latest 20 verification evidence files so read-only review inside sandbox can inspect logs.
  const srcEvidence = path.join(srcItemDir, "evidence");
  if (fs.existsSync(srcEvidence) && fs.lstatSync(srcEvidence).isDirectory()) {
    const dstEvidence = resolveSafeSubpath(dstItemDir, wt, "evidence");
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
      mirrorFileIfChanged(ev.srcFile, resolveSafeSubpath(dstEvidence, wt, ev.name), {
        maxBytes: MAX_EVIDENCE_BYTES,
        mode: ev.mode,
      });
    }
  }
}


export function splitNullStrings(buf: Buffer): string[] {
  return buf.toString("utf8").split("\0").filter(Boolean);
}

export function listDirtyPathsExcludingNodeModules(wt: string): string[] {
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

export function isGitAncestor(repoDir: string, ancestor: string, descendant: string): boolean {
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

export function hasInProgressMergeOrRebase(wt: string): boolean {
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

export function resolveEffectiveSandboxBaseRef(base: string, wt: string, sandbox: SandboxRecord, mainHead?: string | null): string {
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

export function registeredSandbox(base: string, reqId: string): SandboxRecord | null {
  return readSandboxes()[sandboxKey(base, reqId)] ?? null;
}

export function withSandboxDeliveryLocks<T>(
  base: string, sandbox: SandboxRecord | null, kind: string, reqId: string, run: () => Promise<T>,
): Promise<T> {
  const wt = sandbox && fs.existsSync(sandbox.worktreePath) ? canonicalRoot(sandbox.worktreePath) : null;
  const roots = wt && wt !== base ? [base, wt].sort() : [base];
  return withCodeRootLock(roots[0]!, "write", { kind, requirementId: reqId }, () =>
    roots[1] ? withCodeRootLock(roots[1], "write", { kind, requirementId: reqId }, run) : run(),
  );
}

export function resolveCommit(base: string, ref: string): string | null {
  try {
    const oid = execFileSync("git", ["-C", base, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

export async function isGitAncestorAsync(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  const res = await execGit(repoDir, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return res.code === 0;
}

export async function hasInProgressMergeOrRebaseAsync(wt: string): Promise<boolean> {
  const results = await Promise.all(
    ["MERGE_HEAD", "rebase-merge", "rebase-apply"].map(async (marker) => {
      try {
        const res = await execGit(wt, ["rev-parse", "--git-path", marker]);
        if (res.code !== 0) return false;
        const p = res.stdout.toString("utf8").trim();
        if (!p) return false;
        const abs = path.isAbsolute(p) ? p : path.resolve(wt, p);
        return fs.existsSync(abs);
      } catch {
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

export async function listDirtyPathsExcludingNodeModulesAsync(wt: string): Promise<string[]> {
  const res = await execGit(wt, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--",
    ".",
    ":(exclude).workbench",
    ":(exclude).omp/workbench",
  ]);
  if (res.code !== 0) return [];
  const tokens = splitNullStrings(res.stdout);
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

export async function resolveEffectiveSandboxBaseRefAsync(
  base: string,
  wt: string,
  sandbox: SandboxRecord,
  mainHead?: string | null,
): Promise<string> {
  let baseRef = sandbox.baseHead ?? "";
  let resolvedMainHead = mainHead ?? "";
  if (!resolvedMainHead) {
    const headRes = await execGit(base, ["rev-parse", "HEAD"]);
    resolvedMainHead = headRes.code === 0 ? headRes.stdout.toString("utf8").trim() : "";
  }
  if (resolvedMainHead) {
    const mbRes = await execGit(wt, ["merge-base", resolvedMainHead, sandbox.branch]);
    if (mbRes.code === 0) {
      const mergeBase = mbRes.stdout.toString("utf8").trim();
      if (mergeBase && /^[0-9a-f]{7,64}$/i.test(mergeBase)) {
        if (!baseRef) {
          baseRef = mergeBase;
        } else if (mergeBase !== baseRef && (await isGitAncestorAsync(base, baseRef, mergeBase))) {
          baseRef = mergeBase;
        }
      }
      return baseRef;
    }
  }
  if (!baseRef) {
    const mbRes = await execGit(base, ["merge-base", "HEAD", sandbox.branch]);
    if (mbRes.code === 0) {
      baseRef = mbRes.stdout.toString("utf8").trim();
    }
  }
  return baseRef;
}
