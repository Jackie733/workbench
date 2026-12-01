import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalRoot } from "../fs.ts";
import { MAX_ACCEPTANCE_DIFF_BYTES, type ChangedFile, type CommitInfo, type DiffEvidenceStatus, type GitObservation, type UiMessageParams } from "../types.ts";
import { EXCLUDE_PATHSPECS, execGit, parsePorcelainZ, resolveGitToplevel } from "./commands.ts";
import { observeGitSnapshot } from "./snapshot.ts";

const DEFAULT_MAX_DIFF_BYTES = MAX_ACCEPTANCE_DIFF_BYTES;

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** Files whose patch body the existing renderer deliberately omits (binary payloads, oversized untracked files). */
export function detectOmittedDiffContent(diff: string): { binaryFiles: string[]; omittedFiles: string[] } {
  const binary = new Set<string>();
  const omitted = new Set<string>();
  let currentFile = "";
  for (const line of diff.split("\n")) {
    const gitHeader = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (gitHeader) {
      currentFile = gitHeader[2]!;
      continue;
    }
    if (/^\+\[untracked file \d+ bytes omitted\]$/.test(line) && currentFile) {
      omitted.add(currentFile);
      continue;
    }
    const binaryHeader = /^Binary files (?:\/dev\/null|a\/(\S+)) and (?:\/dev\/null|b\/(\S+)) differ$/.exec(line);
    if (binaryHeader) {
      binary.add(binaryHeader[1] ?? binaryHeader[2] ?? currentFile);
    }
  }
  return { binaryFiles: [...binary].filter(Boolean).sort(), omittedFiles: [...omitted].sort() };
}

/** Parses `git diff --name-status -z` output: status, then one (or two for R/C) NUL-terminated paths. */
function parseNameStatusZ(buf: Buffer): Array<{ status: string; path: string }> {
  const tokens = buf.toString("utf8").split("\0");
  const out: Array<{ status: string; path: string }> = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i] ?? "";
    i += 1;
    if (!status) continue;
    const code = status[0]!;
    if (code === "R" || code === "C") {
      const newPath = tokens[i + 1] ?? "";
      i += 2;
      if (newPath) out.push({ status: code, path: newPath });
      continue;
    }
    const filePath = tokens[i] ?? "";
    i += 1;
    if (filePath) out.push({ status: code, path: filePath });
  }
  return out;
}

function formatUntrackedDiff(base: string, relPath: string): string {
  const full = path.join(base, relPath);
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) return "";
    if (stat.size > 64 * 1024) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[untracked file ${stat.size} bytes omitted]\n`;
    }
    const bytes = fs.readFileSync(full);
    if (bytes.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`;
    }
    const content = bytes.toString("utf8");
    const lines = content.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const body = lines.map((line) => `+${line}`).join("\n");
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.max(1, lines.length)} @@\n${body}\n`;
  } catch {
    return "";
  }
}

/** Collects current git snapshot, changed files, commits since baseline, and unified diff. */
export async function observeGitChanges(
  root: string,
  options: { sinceHead?: string | null; maxDiffBytes?: number } = {},
): Promise<GitObservation> {
  const base = canonicalRoot(root);
  const capturedAt = Date.now();
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const empty = (
    overrides: Partial<GitObservation>,
  ): GitObservation => ({
    isGitRepo: true,
    head: "",
    fingerprint: null,
    dirty: false,
    files: [],
    filesScope: "none",
    diff: "",
    diffBytes: 0,
    diffTruncated: false,
    diffStatus: "unavailable",
    diffReason: null,
    binaryFiles: [],
    omittedFiles: [],
    baselineRequested: options.sinceHead ?? null,
    baselineHead: null,
    baselineAvailable: false,
    commits: [],
    capturedAt,
    ...overrides,
  });

  const snapshot = await observeGitSnapshot(base);
  if (!snapshot) {
    return empty({
      isGitRepo: false,
      diffReason: "代码根目录不是 Git 仓库，无法采集评审 Diff",
      diffReasonKey: "core.diff.notGitRepo",
    });
  }

  const statusRes = await execGit(base, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]);
  const entries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const sinceHead = options.sinceHead && /^[0-9a-f]{7,64}$/i.test(options.sinceHead) ? options.sinceHead : null;
  let validBaseRef: string | null = null;
  if (sinceHead) {
    const verify = await execGit(base, ["rev-parse", "--verify", `${sinceHead}^{commit}`]);
    if (verify.code === 0) validBaseRef = verify.stdout.toString("utf8").trim();
  }

  if (sinceHead && !validBaseRef) {
    return empty({
      head: snapshot.head,
      fingerprint: snapshot.fingerprint,
      dirty: snapshot.dirty,
      diffReason: `验收基线 ${sinceHead.slice(0, 12)} 在当前仓库中不可用，无法生成基线相对 Diff`,
      diffReasonKey: "core.diff.baselineUnavailable",
      diffReasonParams: { head: sinceHead.slice(0, 12) },
    });
  }

  const files = new Map<string, ChangedFile>();
  if (validBaseRef) {
    const nameRes = await execGit(base, [
      "diff",
      "--name-status",
      "-z",
      validBaseRef,
      "--",
      ".",
      ...EXCLUDE_PATHSPECS,
    ]);
    if (nameRes.code === 0) {
      for (const entry of parseNameStatusZ(nameRes.stdout)) {
        files.set(entry.path, { path: entry.path, status: entry.status, staged: false, unstaged: false });
      }
    }
  }
  for (const entry of entries) {
    const staged = entry.xy[0] !== " " && entry.xy[0] !== "?";
    const unstaged = entry.xy[1] !== " ";
    const existing = files.get(entry.path);
    if (existing) {
      files.set(entry.path, { ...existing, staged, unstaged });
    } else {
      files.set(entry.path, {
        path: entry.path,
        status: entry.xy === "??" ? "??" : entry.xy.trim() || "M",
        staged,
        unstaged,
      });
    }
  }
  const fileList = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));

  let diffChunks: string[] = [];
  let diffReason: string | null = null;
  let diffReasonKey: string | undefined;
  let diffReasonParams: UiMessageParams | undefined;
  if (validBaseRef) {
    const diffRes = await execGit(base, ["diff", validBaseRef, "--", ".", ...EXCLUDE_PATHSPECS]);
    if (diffRes.code === 0) {
      const text = diffRes.stdout.toString("utf8");
      if (text) diffChunks.push(text);
    } else {
      diffReason = "基线相对 diff 生成失败，评审证据不完整";
      diffReasonKey = "core.diff.baselineDiffFailed";
    }
  } else if (snapshot.head) {
    const diffRes = await execGit(base, ["diff", "HEAD", "--", ".", ...EXCLUDE_PATHSPECS]);
    if (diffRes.code === 0) {
      const text = diffRes.stdout.toString("utf8");
      if (text) diffChunks.push(text);
    } else {
      diffReason = "工作区 diff 生成失败，评审证据不完整";
      diffReasonKey = "core.diff.worktreeDiffFailed";
    }
  } else {
    const cachedRes = await execGit(base, ["diff", "--cached", "--", ".", ...EXCLUDE_PATHSPECS]);
    if (cachedRes.code === 0) {
      const text = cachedRes.stdout.toString("utf8");
      if (text) diffChunks.push(text);
    } else {
      diffReason = "暂存区 diff 生成失败，评审证据不完整";
      diffReasonKey = "core.diff.cachedDiffFailed";
    }
  }

  const gitRoot = entries.some((entry) => entry.xy === "??") ? await resolveGitToplevel(base) : base;
  for (const entry of entries) {
    if (entry.xy === "??") {
      const patch = formatUntrackedDiff(gitRoot, entry.path);
      if (patch) diffChunks.push(patch);
    }
  }

  const combinedDiff = diffChunks.join(diffChunks.length > 1 ? "\n" : "");
  const boundedDiff = truncateUtf8(combinedDiff, maxDiffBytes);
  const omitted = detectOmittedDiffContent(boundedDiff.text);

  // If sinceHead was provided and differs from HEAD, include commit history since baseline.
  const commits: CommitInfo[] = [];
  if (validBaseRef && snapshot.head && validBaseRef !== snapshot.head) {
    const logRes = await execGit(base, [
      "log",
      "--format=%H%x00%h%x00%an%x00%ct%x00%s",
      "-n",
      "30",
      `${validBaseRef}..HEAD`,
    ]);
    if (logRes.code === 0) {
      for (const line of logRes.stdout.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const [hash = "", shortHash = "", author = "", ts = "0", ...subjectParts] = line.split("\0");
        commits.push({
          hash,
          shortHash,
          author,
          at: Number(ts) * 1000,
          subject: subjectParts.join("\0"),
        });
      }
    }
  }

  const diffText = diffReason ? "" : boundedDiff.text;
  const diffStatus: DiffEvidenceStatus = diffReason ? "unavailable" : diffText ? "captured" : "empty";

  return {
    isGitRepo: true,
    head: snapshot.head,
    fingerprint: snapshot.fingerprint,
    dirty: snapshot.dirty,
    files: fileList,
    filesScope: validBaseRef ? "baseline-relative" : "worktree",
    diff: diffText,
    diffBytes: Buffer.byteLength(diffText, "utf8"),
    diffTruncated: diffStatus === "captured" ? boundedDiff.truncated : false,
    diffStatus,
    diffReason,
    ...(diffReasonKey ? { diffReasonKey } : {}),
    ...(diffReasonParams ? { diffReasonParams } : {}),
    binaryFiles: diffStatus === "captured" ? omitted.binaryFiles : [],
    omittedFiles: diffStatus === "captured" ? omitted.omittedFiles : [],
    baselineRequested: sinceHead,
    baselineHead: validBaseRef,
    baselineAvailable: sinceHead ? validBaseRef !== null : true,
    commits,
    capturedAt,
  };
}

/** Captures an exact bounded incremental diff from `fromCommit` to the current working tree (excluding .workbench). */
export async function observeIncrementalDiff(
  root: string,
  fromCommit: string,
  maxDiffBytes = 48 * 1024,
): Promise<{ ok: boolean; files: string[]; diff: string; truncated: boolean }> {
  const base = canonicalRoot(root);
  if (!fromCommit || !/^[0-9a-f]{7,64}$/i.test(fromCommit)) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const verify = await execGit(base, ["rev-parse", "--verify", `${fromCommit}^{commit}`]);
  if (verify.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const incExcludes = [...EXCLUDE_PATHSPECS, ":(exclude)node_modules"];
  const nameRes = await execGit(base, [
    "diff",
    "--name-only",
    "-z",
    fromCommit,
    "--",
    ".",
    ...incExcludes,
  ]);
  const diffRes = await execGit(base, ["diff", "--no-color", fromCommit, "--", ".", ...incExcludes]);
  if (diffRes.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const files = new Set<string>(
    nameRes.code === 0
      ? nameRes.stdout
          .toString("utf8")
          .split("\0")
          .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"))
      : [],
  );
  const chunks: string[] = [];
  const baseDiff = diffRes.stdout.toString("utf8");
  if (baseDiff) chunks.push(baseDiff);

  const statusRes = await execGit(base, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]);
  const entries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  const untracked = entries.filter(
    (e) => e.xy === "??" && e.path && e.path !== "node_modules" && !e.path.startsWith("node_modules/"),
  );
  if (untracked.length > 0) {
    const gitRoot = await resolveGitToplevel(base);
    for (const entry of untracked) {
      files.add(entry.path);
      const patch = formatUntrackedDiff(gitRoot, entry.path);
      if (patch) chunks.push(patch);
    }
  }
  const combined = chunks.join(chunks.length > 1 ? "\n" : "");
  const bounded = truncateUtf8(combined, maxDiffBytes);
  return {
    ok: true,
    files: Array.from(files).sort(),
    diff: bounded.text,
    truncated: bounded.truncated,
  };
}
