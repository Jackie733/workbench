import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import {
  WORKBENCH_DIR,
  type AgentAction,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalResolutionStatus,
  type ApprovalRiskLevel,
  type ExecutionAutonomyMode,
  type HarnessId,
  type PendingApprovalItem,
} from "../core/types.ts";
import { isSafeText, sanitizeOutput } from "../core/validate.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";
import { classifyToolName } from "./stream_adapters.ts";

export interface ApprovalRunContext {
  runId: string;
  root: string; // canonical projectRoot
  codeRoot: string; // canonical cwd（Worktree 或主仓）
  requirementId: string; // Thread 运行为空串 ""
  threadId?: string;
  action: AgentAction;
  isDesignReview: boolean;
  permissionPolicy: RunPermissionPolicy; // "read_only" | "active_review" | "write"
  harness: HarnessId;
  screenshotOutDir?: string | null; // .workbench/tmp/screenshots/<id>
  /** 来自 .workbench/project.json 的 verification.fastCommand / fullCommand / worktree.previewCommand */
  allowedVerificationCommands?: string[];
  /** 运行自治档位：sandbox_auto（默认，沙箱内零打扰）| full_auto（全托管免打扰）| cautious（严格白名单） */
  autonomyMode?: ExecutionAutonomyMode;
}

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  toolName: string;
  title?: string;
  command?: string;
  paths?: string[];
  rawInput?: unknown;
  cwd?: string;
}

export interface ApprovalEvaluationResult {
  allowed: boolean;
  tier: "L1" | "L2" | "L3";
  resolution: ApprovalResolutionStatus;
  approvalId?: string;
  ruleKey: string;
  reason?: string;
}

export interface ApprovalResolvedPayload {
  approvalId: string;
  runId: string;
  root: string;
  requirementId: string;
  threadId?: string;
  resolution: ApprovalResolutionStatus;
  source: "policy_l2" | "human" | "run_cleanup";
  decision?: ApprovalDecision;
  ruleKey: string;
  reason?: string;
  waitingApprovalCount: number;
  resolvedAt: number;
  /** 本次审批在服务端实际联动结算的全部 approvalId（含主请求及完整风险集获准的同运行兄弟项）。 */
  resolvedApprovalIds?: string[];
}

export interface ApprovalBrokerHooks {
  onPendingCountChanged?: (runId: string, nextCount: number, prevCount: number) => void;
  onRequested?: (item: PendingApprovalItem, waitingApprovalCount: number) => void;
  onResolved?: (payload: ApprovalResolvedPayload) => void;
  onPolicyDenied?: (
    ctx: ApprovalRunContext,
    info: { ruleKey: string; reason: string; toolName: string; summary: string },
  ) => void;
}

export interface ResolveApprovalInput {
  runId: string;
  approvalId: string;
  decision: ApprovalDecision;
  reason?: string;
  root?: string;
}

interface PendingEntry {
  item: PendingApprovalItem;
  resolve: (result: ApprovalEvaluationResult) => void;
  settled: boolean;
  ruleKeys: string[];
}

interface ResolvedRecord {
  runId: string;
  root: string;
  resolution: ApprovalResolutionStatus;
}

interface NormalizedRunContext extends ApprovalRunContext {
  canonRoot: string;
  canonCodeRoot: string;
  canonScreenshotOutDir: string | null;
  canonItemDirs: string[];
  normalizedAllowedCommands: string[];
  allowedReadRoots: string[];
  allowedWriteRoots: string[];
  effectiveAutonomyMode: ExecutionAutonomyMode;
  isWorktreeIsolated: boolean;
}

interface HighRiskClassification {
  ruleKey: string;
  riskLevel: ApprovalRiskLevel;
  reason: string;
}

const MAX_RECENTLY_RESOLVED = 500;
const MAX_PENDING_PATHS = 16;

const SOVEREIGN_WB_SUBCOMMANDS = new Set(["accept", "approve", "reject", "deliver", "merge"]);
const READONLY_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "search",
  "grep",
  "grep_search",
  "find",
  "find_by_name",
  "glob",
  "ls",
  "list",
  "list_dir",
  "fetch",
  "web_fetch",
  "web_search",
  "search_web",
  "think",
  "thought",
]);

const SAFE_READONLY_BINS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "find",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "fd",
  "tree",
  "stat",
  "file",
  "which",
  "type",
  "echo",
  "printf",
  "env",
  "printenv",
  "true",
  "false",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "date",
  "uname",
  "id",
  "whoami",
  "sort",
  "uniq",
  "cut",
  "tr",
  "awk",
  "diff",
  "jq",
  "nl",
  "tac",
  "rev",
  "comm",
  "paste",
  "column",
  "strings",
  "hexdump",
  "od",
  "sha256sum",
  "sha1sum",
  "sha512sum",
  "md5sum",
  "shasum",
  "cksum",
  "test",
  "[",
]);

const EXACT_FALLBACK_BINS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "eval",
  "exec",
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
]);

const FIND_READONLY_VALUE_PREDICATES = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-type",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-ctime",
  "-atime",
  "-mmin",
  "-perm",
  "-user",
  "-group",
]);

const MAX_GLOB_EXPANSION = 256;

const SAFE_GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "describe",
  "blame",
  "shortlog",
  "merge-base",
  "symbolic-ref",
  "for-each-ref",
  "name-rev",
  "check-ignore",
]);

const SAFE_DEV_CHECK_BINS = new Set([
  "tsc",
  "eslint",
  "biome",
  "vitest",
  "jest",
  "pytest",
  "playwright",
  "bunx",
]);

const ACTIVE_REVIEW_MUTATING_GIT = new Set([
  "apply",
  "commit",
  "reset",
  "restore",
  "clean",
  "rebase",
  "merge",
  "cherry-pick",
  "stash",
  "add",
  "rm",
  "mv",
  "am",
]);

const SHELL_WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "command", "time", "stdbuf"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** 将静态 $HOME / ${HOME} 展开为当前用户主目录；其它动态变量原样保留以继续触发不确定范围检查。 */
function expandStaticHomeVar(rawPath: string): string {
  const home = os.homedir();
  if (rawPath === "$HOME" || rawPath === "${HOME}") return home;
  if (rawPath.startsWith("$HOME/")) return path.join(home, rawPath.slice(6));
  if (rawPath.startsWith("${HOME}/")) return path.join(home, rawPath.slice(8));
  return rawPath;
}

/**
 * 规范化目标路径：去除 file:// URI 前缀、展开 ~ 与静态 $HOME、基于 cwd 解析相对路径，
 * 并沿最近存在祖先执行 fs.realpathSync 展开符号链接，防止目录遍历与符号链接逃逸。
 */
export function canonicalizeTargetPath(rawPath: string, cwd: string): string {
  let cleaned = rawPath.trim();
  if (!cleaned) return path.resolve(cwd);
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//, ""));
    }
  }
  cleaned = expandStaticHomeVar(cleaned);
  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }
  const abs = path.resolve(cwd, cleaned);
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * 非递归 unlink（如普通 rm 删软链）的路径规范化：仅对父目录展开符号链接，不跟随末尾软链本身，
 * 避免 `rm /tmp/foo/node_modules` 误报为修改主仓目标目录；同时 `rm escape/passwd` 仍解析到 `/etc/passwd`。
 */
function canonicalizeUnlinkTargetPath(rawPath: string, cwd: string): string {
  let cleaned = expandStaticHomeVar(rawPath.trim());
  if (!cleaned) return path.resolve(cwd);
  if (cleaned === "~") cleaned = os.homedir();
  else if (cleaned.startsWith("~/")) cleaned = path.join(os.homedir(), cleaned.slice(2));
  const abs = path.resolve(cwd, cleaned);
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      const realParent = canonicalizeTargetPath(path.dirname(abs), cwd);
      return path.join(realParent, path.basename(abs));
    }
  } catch {
    // Non-existent target falls through to standard canonicalization.
  }
  return canonicalizeTargetPath(rawPath, cwd);
}

/** 宿主高敏感凭据路径（L0 硬拒绝，任何自治档位或本轮全信任均不可绕过）。 */
function isSensitiveCredentialPath(canonTarget: string): boolean {
  const home = canonicalizeTargetPath(os.homedir(), os.homedir());
  const sensitiveDirs = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
    path.join(home, ".netrc"),
  ];
  return sensitiveDirs.some((dir) => isCanonPathWithin(canonTarget, dir));
}

/** Zero-syscall containment check for already-canonicalized paths. */
function isCanonPathWithin(canonTarget: string, canonAllowed: string): boolean {
  const rel = path.relative(canonAllowed, canonTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPathWithin(targetPath: string, allowedRoot: string, cwd: string): boolean {
  const canonTarget = canonicalizeTargetPath(targetPath, cwd);
  const canonAllowed = canonicalizeTargetPath(allowedRoot, cwd);
  return isCanonPathWithin(canonTarget, canonAllowed);
}

export function isGitMetadataPath(canonTarget: string, roots: string[]): boolean {
  const segments = canonTarget.split(path.sep);
  if (segments.includes(".git")) return true;
  for (const root of roots) {
    if (!root) continue;
    const gitRoot = path.join(root, ".git");
    const rel = path.relative(gitRoot, canonTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function baseCommandName(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  const idx = trimmed.lastIndexOf("/");
  return (idx >= 0 ? trimmed.slice(idx + 1) : trimmed).toLowerCase();
}

/** 轻量词法切分：尊重单/双引号与反斜杠转义。 */
export function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  const pushCurrent = () => {
    if (hasToken || cur.length > 0) {
      tokens.push(cur);
      cur = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      pushCurrent();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  pushCurrent();
  return tokens;
}

/**
 * 轻量确定性命令切分器：
 * - 尊重单/双引号，按顶层 `&&`、`||`、`;`、`|`、`\n` 拆分子命令；
 * - 递归提取 `$(...)` 与反引号内嵌子命令；
 * - 递归展开 `sh -c "..."` / `bash -lc "..."` 内层命令；
 * - 返回扁平的独立子命令列表。
 */
export function splitShellSegments(command: string): string[] {
  const out: string[] = [];
  const visit = (raw: string, depth: number) => {
    if (depth > 6) return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    const topSegments: string[] = [];
    const embedded: string[] = [];
    const pendingHeredocs: Array<{ delim: string; stripTabs: boolean }> = [];
    let cur = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    const flush = () => {
      const seg = cur.trim();
      if (seg) topSegments.push(seg);
      cur = "";
    };

    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      const next = trimmed[i + 1] ?? "";
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        cur += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        cur += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        cur += ch;
        continue;
      }
      if (!inSingle && !inDouble && ch === "<" && next === "<" && trimmed[i + 2] !== "<") {
        // 识别 <<EOF / <<'EOF' / <<"EOF" / <<-EOF，后续换行将跳过 heredoc 正文，防止脚本内容被拆成独立 shell 命令。
        const rest = trimmed.slice(i + 2);
        const hm = /^(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_.-]*))/.exec(rest);
        if (hm) {
          const delim = hm[2] ?? hm[3] ?? hm[4] ?? "";
          if (delim) {
            pendingHeredocs.push({ delim, stripTabs: hm[1] === "-" });
            cur += trimmed.slice(i, i + 2 + hm[0].length);
            i += 1 + hm[0].length;
            continue;
          }
        }
      }
      if (!inSingle && ch === "$" && next === "(") {
        // 提取 $(...) 内部命令
        let parenDepth = 1;
        let j = i + 2;
        let inner = "";
        let innerSingle = false;
        let innerDouble = false;
        let innerEsc = false;
        while (j < trimmed.length && parenDepth > 0) {
          const c = trimmed[j]!;
          if (innerEsc) {
            inner += c;
            innerEsc = false;
          } else if (c === "\\" && !innerSingle) {
            inner += c;
            innerEsc = true;
          } else if (c === "'" && !innerDouble) {
            innerSingle = !innerSingle;
            inner += c;
          } else if (c === '"' && !innerSingle) {
            innerDouble = !innerDouble;
            inner += c;
          } else if (!innerSingle && !innerDouble && c === "(") {
            parenDepth += 1;
            inner += c;
          } else if (!innerSingle && !innerDouble && c === ")") {
            parenDepth -= 1;
            if (parenDepth > 0) inner += c;
          } else {
            inner += c;
          }
          j += 1;
        }
        if (inner.trim()) embedded.push(inner.trim());
        cur += trimmed.slice(i, j);
        i = j - 1;
        continue;
      }
      if (!inSingle && ch === "`") {
        let j = i + 1;
        let inner = "";
        let innerEsc = false;
        while (j < trimmed.length) {
          const c = trimmed[j]!;
          if (innerEsc) {
            inner += c;
            innerEsc = false;
          } else if (c === "\\") {
            innerEsc = true;
          } else if (c === "`") {
            break;
          } else {
            inner += c;
          }
          j += 1;
        }
        if (inner.trim()) embedded.push(inner.trim());
        cur += trimmed.slice(i, Math.min(trimmed.length, j + 1));
        i = j;
        continue;
      }
      if (!inSingle && !inDouble) {
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          flush();
          i += 1;
          continue;
        }
        if (ch === "\n") {
          flush();
          if (pendingHeredocs.length > 0) {
            // 逐个消耗本行声明的 heredoc 正文，直到遇到匹配结束标记行。
            let cursor = i + 1;
            while (pendingHeredocs.length > 0 && cursor <= trimmed.length) {
              const hd = pendingHeredocs.shift()!;
              while (cursor <= trimmed.length) {
                const nextNl = trimmed.indexOf("\n", cursor);
                const line = nextNl === -1 ? trimmed.slice(cursor) : trimmed.slice(cursor, nextNl);
                const normalizedLine = hd.stripTabs ? line.replace(/^\t+/, "") : line;
                cursor = nextNl === -1 ? trimmed.length + 1 : nextNl + 1;
                if (normalizedLine === hd.delim) break;
              }
            }
            i = Math.min(trimmed.length, cursor) - 1;
          }
          continue;
        }
        if (ch === ";" || ch === "|") {
          flush();
          continue;
        }
        const prev = i > 0 ? trimmed[i - 1]! : "";
        if (ch === "&" && next !== "&" && next !== ">" && prev !== ">" && prev !== "<") {
          flush();
          continue;
        }
      }
      cur += ch;
    }
    flush();

    for (const seg of topSegments) {
      const unwrapped = unwrapShellDashC(seg);
      if (unwrapped !== null) {
        visit(unwrapped, depth + 1);
      } else {
        out.push(seg);
      }
    }
    for (const sub of embedded) {
      visit(sub, depth + 1);
    }
  };

  visit(command, 0);
  return out;
}

/** 若子段为 `bash -lc "..."` / `sh -c "..."`，返回内层脚本；否则返回 null。 */
function unwrapShellDashC(segment: string): string | null {
  const stripped = stripCommandPrefixes(tokenizeShellSegment(segment));
  if (stripped.length < 3) return null;
  const bin = baseCommandName(stripped[0]!);
  if (!SHELL_INTERPRETERS.has(bin)) return null;
  let i = 1;
  while (i < stripped.length) {
    const arg = stripped[i]!;
    if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"))) {
      if (i + 1 === stripped.length - 1) {
        return stripped[i + 1]!;
      }
      return null;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  return null;
}

/**
 * 若整条命令仅由单个 shell 解释器 `-c` / `-lc` 包装（无顶层管道、串联、重定向或命令替换），
 * 返回其内层脚本文本；否则返回 null。用于两阶段 Codex 审批范围比对。
 */
export function unwrapSingleShellWrapper(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && (ch === "`" || (ch === "$" && next === "("))) {
      return null;
    }
    if (!inSingle && !inDouble) {
      if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === ">" || ch === "<") {
        return null;
      }
    }
  }
  if (inSingle || inDouble || escaped) return null;
  const tokens = tokenizeShellSegment(trimmed);
  if (tokens.length < 3) return null;
  const bin = baseCommandName(tokens[0]!);
  if (!SHELL_INTERPRETERS.has(bin)) return null;
  for (let i = 1; i < tokens.length - 1; i += 1) {
    const arg = tokens[i]!;
    if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return null;
    if (arg === "-c" || arg.includes("c")) {
      return i + 1 === tokens.length - 1 ? tokens[i + 1]! : null;
    }
  }
  return null;
}

function isCommandLookupTokens(tokens: string[]): boolean {
  if (tokens.length === 0 || baseCommandName(tokens[0]!) !== "command") return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) break;
    if (/^-[a-zA-Z]*[vV][a-zA-Z]*$/.test(arg)) return true;
  }
  return false;
}

/** 剥离前置 `FOO=1` 环境变量与 `timeout`/`env`/`nice`/`nohup`/`command` 等包装前缀。 */
function stripCommandPrefixes(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const bin = baseCommandName(tok);
    if (!SHELL_WRAPPERS.has(bin)) break;
    if (bin === "command" && isCommandLookupTokens(tokens.slice(idx))) {
      break;
    }
    idx += 1;
    if (bin === "env") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
          idx += 2;
        } else if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          idx += 1;
        } else {
          break;
        }
      }
    } else if (bin === "timeout") {
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const arg = tokens[idx]!;
        if (arg === "-k" || arg === "-s" || arg === "--kill-after" || arg === "--signal") {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      // 跳过 duration 参数（如 10s / 30）
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx]!)) {
        idx += 1;
      }
    } else if (bin === "nice") {
      if (idx < tokens.length && (tokens[idx] === "-n" || tokens[idx] === "--adjustment")) {
        idx += 2;
      } else if (idx < tokens.length && /^-\d+$/.test(tokens[idx]!)) {
        idx += 1;
      }
    } else if (bin === "stdbuf") {
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const arg = tokens[idx]!;
        if (arg === "-i" || arg === "-o" || arg === "-e") idx += 2;
        else idx += 1;
      }
    } else if (bin === "command" || bin === "time") {
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        idx += 1;
      }
    }
  }
  return tokens.slice(idx);
}

/** 解析 git 真实子命令及子命令之后的参数（跳过 -C / -c / --git-dir 等全局参数）。 */
function parseGitSubcommand(tokens: string[]): { subcommand: string; args: string[] } | null {
  if (tokens.length === 0 || baseCommandName(tokens[0]!) !== "git") return null;
  let i = 1;
  while (i < tokens.length) {
    const arg = tokens[i]!;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    return { subcommand: arg.toLowerCase(), args: tokens.slice(i + 1) };
  }
  return null;
}

/** 解析 `wb` 或 `bun [run] .../cli/index.ts` 的子命令。 */
function parseWbSubcommand(tokens: string[]): { subcommand: string; args: string[] } | null {
  if (tokens.length === 0) return null;
  const bin = baseCommandName(tokens[0]!);
  if (bin === "wb") {
    const rest = tokens.slice(1);
    const sub = rest.find((tok) => !tok.startsWith("-")) ?? "";
    const subIdx = sub ? rest.indexOf(sub) : -1;
    return { subcommand: sub.toLowerCase(), args: subIdx >= 0 ? rest.slice(subIdx + 1) : [] };
  }
  if (bin === "bun" || bin === "node") {
    let idx = 1;
    if (tokens[idx] === "run") idx += 1;
    const entry = tokens[idx] ?? "";
    if (/(?:^|\/)src\/cli\/index\.ts$/i.test(entry) || /(?:^|\/)wb(?:\.ts|\.js)?$/i.test(entry)) {
      const rest = tokens.slice(idx + 1);
      const sub = rest.find((tok) => !tok.startsWith("-")) ?? "";
      const subIdx = sub ? rest.indexOf(sub) : -1;
      return { subcommand: sub.toLowerCase(), args: subIdx >= 0 ? rest.slice(subIdx + 1) : [] };
    }
  }
  return null;
}

/** 检测原始命令中是否存在 `curl|sh`、`wget|bash` 等远端下载直管道执行。 */
function hasDownloadPipeExec(command: string): boolean {
  // 对 `bash -lc "..."` 也进行展开检测
  const check = (text: string, depth: number): boolean => {
    if (depth > 4) return false;
    const pipeChains: string[][] = [];
    let curChain: string[] = [];
    let cur = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    const flushPart = () => {
      const s = cur.trim();
      if (s) curChain.push(s);
      cur = "";
    };
    const flushChain = () => {
      flushPart();
      if (curChain.length > 0) pipeChains.push(curChain);
      curChain = [];
    };

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      const next = text[i + 1] ?? "";
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        cur += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        cur += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        cur += ch;
        continue;
      }
      if (!inSingle && !inDouble) {
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          flushChain();
          i += 1;
          continue;
        }
        if (ch === ";" || ch === "\n") {
          flushChain();
          continue;
        }
        if (ch === "|") {
          flushPart();
          continue;
        }
      }
      cur += ch;
    }
    flushChain();

    for (const chain of pipeChains) {
      if (chain.length === 1) {
        const inner = unwrapShellDashC(chain[0]!);
        if (inner && check(inner, depth + 1)) return true;
        continue;
      }
      for (let i = 0; i < chain.length - 1; i += 1) {
        const left = stripCommandPrefixes(tokenizeShellSegment(chain[i]!));
        const right = stripCommandPrefixes(tokenizeShellSegment(chain[i + 1]!));
        const leftBin = baseCommandName(left[0] ?? "");
        const rightBin = baseCommandName(right[0] ?? "");
        const rightSecond = baseCommandName(right[1] ?? "");
        if (
          (leftBin === "curl" || leftBin === "wget") &&
          (SHELL_INTERPRETERS.has(rightBin) ||
            (rightBin === "sudo" && SHELL_INTERPRETERS.has(rightSecond)))
        ) {
          return true;
        }
      }
    }
    return false;
  };
  return check(command, 0);
}

/** 提取子命令段中的输出重定向写入目标路径（忽略 fd 重定向 `2>&1` 和 `/dev/null`）。 */
function extractRedirectionTargets(segment: string): { targets: string[]; tokensWithoutRedirects: string[] } {
  const targets: string[] = [];
  const rawTokens = tokenizeShellSegment(segment);
  const cleaned: string[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    // 忽略纯文件描述符重定向如 2>&1、1>&2、>&2、&>
    if (/^\d*>&\d+$/.test(tok) || /^\d*<&-?$/.test(tok)) {
      continue;
    }
    // 独立重定向操作符：`>`, `>>`, `1>`, `2>`, `&>`, `&>>`, `>|`
    if (/^(?:\d*|&)>>?\|?$/.test(tok)) {
      const next = rawTokens[i + 1];
      if (next && !next.startsWith("&") && next !== "/dev/null") {
        targets.push(next);
      }
      i += 1;
      continue;
    }
    // 紧贴重定向目标：`>file`, `>>file`, `2>file`, `&>file`
    const inlineMatch = /^(?:\d*|&)>>?\|?(.+)$/.exec(tok);
    if (inlineMatch) {
      const target = inlineMatch[1]!.trim();
      if (target && !target.startsWith("&") && target !== "/dev/null") {
        targets.push(target);
      }
      continue;
    }
    cleaned.push(tok);
  }

  // 检查 tee 写入目标
  const stripped = stripCommandPrefixes(cleaned);
  if (baseCommandName(stripped[0] ?? "") === "tee") {
    for (const arg of stripped.slice(1)) {
      if (!arg.startsWith("-") && arg !== "/dev/null") {
        targets.push(arg);
      }
    }
  }

  return { targets, tokensWithoutRedirects: cleaned };
}

function computeOutsideDirHint(canonTarget: string): string {
  const dir = path.dirname(canonTarget);
  const parts = dir.split(path.sep).filter(Boolean);
  if (parts.length === 0) return "/";
  return "/" + parts.slice(0, 2).join("/");
}

function isLocalhostUrl(token: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|\?|$)/i.test(token);
}

function isSafeCurlCommand(tokens: string[]): boolean {
  let sawUrl = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "-o" || arg === "--output" || arg === "-O" || arg === "--remote-name") {
      return false;
    }
    if (arg.startsWith("-")) {
      // 跳过带参的常规只读选项值
      if (
        arg === "-H" ||
        arg === "--header" ||
        arg === "-X" ||
        arg === "--request" ||
        arg === "-m" ||
        arg === "--max-time" ||
        arg === "--connect-timeout" ||
        arg === "-w" ||
        arg === "--write-out" ||
        arg === "-A" ||
        arg === "--user-agent"
      ) {
        i += 1;
      }
      continue;
    }
    if (/^https?:\/\//i.test(arg)) {
      if (!isLocalhostUrl(arg)) return false;
      sawUrl = true;
    } else if (/^[a-z]+:\/\//i.test(arg)) {
      return false;
    } else if (/^(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(arg)) {
      sawUrl = true;
    } else {
      return false;
    }
  }
  return sawUrl;
}

function parseRmFlagsAndTargets(tokens: string[]): { recursive: boolean; force: boolean; targets: string[] } {
  let recursive = false;
  let force = false;
  let endOfOpts = false;
  const targets: string[] = [];
  for (const arg of tokens.slice(1)) {
    if (!endOfOpts && arg === "--") {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && arg.startsWith("--")) {
      if (arg === "--recursive") recursive = true;
      if (arg === "--force") force = true;
      continue;
    }
    if (!endOfOpts && arg.startsWith("-") && arg.length > 1) {
      if (arg.includes("r") || arg.includes("R")) recursive = true;
      if (arg.includes("f")) force = true;
      continue;
    }
    targets.push(arg);
  }
  return { recursive, force, targets };
}

function isBroadDeleteTarget(target: string): boolean {
  const t = target.trim();
  return (
    t === "." ||
    t === "./" ||
    t === ".." ||
    t === "../" ||
    t === "*" ||
    t === "/" ||
    t === "~" ||
    t === "~/" ||
    t === "src" ||
    t === "./src" ||
    t === "src/"
  );
}

function isSovereignSegment(tokens: string[]): boolean {
  const git = parseGitSubcommand(tokens);
  if (git && git.subcommand === "push") return true;
  const wb = parseWbSubcommand(tokens);
  if (wb && SOVEREIGN_WB_SUBCOMMANDS.has(wb.subcommand)) return true;
  return false;
}

// 搜索表达式和选项值不代表访问路径；表达式文件与搜索目录必须参与范围校验。
function extractSearchReadTargets(bin: string, args: string[]): { paths: string[]; uncertain: boolean } {
  const paths: string[] = [];
  let uncertain = false;
  let hasExpression = false;
  let positionalOnly = false;
  let searchPathCount = 0;
  const valueOptions = new Set([
    "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count",
    "--include", "--exclude", "--exclude-dir",
    ...(bin === "rg" ? [
      "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "--type-add", "--type-clear",
      "--max-depth", "--max-filesize", "--encoding", "--color", "--colors", "--sort", "--sortr",
    ] : []),
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!positionalOnly && arg === "--") { positionalOnly = true; continue; }
    if (!positionalOnly && arg.startsWith("-")) {
      const option = arg.split("=", 1)[0]!;
      if (["-e", "--regexp", "-f", "--file"].includes(option) || /^-[ef].+/.test(arg)) {
        const file = option === "-f" || option === "--file" || arg.startsWith("-f");
        const value = /^-[ef].+/.test(arg) ? arg.slice(2)
          : arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
        hasExpression = true;
        if (!value) uncertain = true;
        else if (file) paths.push(value);
      } else if (bin !== "rg" && ["--color", "--colour", "-T", "--initial-tab"].includes(option)) {
        // GNU grep 的颜色值只能用等号附加；-T 也不消费后续参数。
        // rg 的 --color / -T 则有必需参数，必须按命令分别解释。
      } else if (valueOptions.has(option)) {
        if (!arg.includes("=") && args[++i] === undefined) uncertain = true;
      } else if (/^-[ABCm]\d+$/.test(arg)) {
        // Attached numeric context/count flags like -A18 / -B2 / -C3 / -m5
      } else if (![
        "--files", "--hidden", "--no-ignore", "--no-ignore-vcs", "--follow", "--line-number",
        "--no-line-number", "--with-filename", "--no-filename", "--files-with-matches",
        "--files-without-match", "--count", "--count-matches", "--only-matching", "--quiet",
        "--ignore-case", "--smart-case", "--case-sensitive", "--fixed-strings", "--word-regexp",
        "--line-regexp", "--invert-match", "--recursive", "--dereference-recursive", "--text",
        "--extended-regexp", "--perl-regexp", "--basic-regexp", "--multiline", "--vimgrep",
        "--heading", "--no-heading", "--stats", "--trim",
      ].includes(arg) && !/^-[nNHhilsScovqwxrRIFaUzEPGLMbkp0]+$/.test(arg)) {
        uncertain = true;
      }
      continue;
    }
    if (!hasExpression && !args.includes("--files")) { hasExpression = true; continue; }
    paths.push(arg);
    searchPathCount++;
  }
  // rg（含 --files）及递归 grep 在省略目标时读取当前目录。
  if (searchPathCount === 0 && (bin === "rg" || args.some((arg) =>
    arg === "--recursive" || arg === "--dereference-recursive" || /^-[^-]*[rR]/.test(arg)))) paths.push(".");
  return { paths, uncertain };
}

interface ReadonlyCommandAnalysis {
  readTargets: string[];
  writeTargets: string[];
  uncertainRead: boolean;
  uncertainWrite: boolean;
  mutating: boolean;
  unsafeOption: boolean;
}

const SORT_VALUE_LONG_OPTS = new Set([
  "--key",
  "--buffer-size",
  "--field-separator",
  "--temporary-directory",
  "--batch-size",
  "--parallel",
  "--sort",
]);
const SORT_BOOL_LONG_OPTS = new Set([
  "--ignore-leading-blanks",
  "--dictionary-order",
  "--ignore-case",
  "--general-numeric-sort",
  "--human-numeric-sort",
  "--ignore-nonprinting",
  "--month-sort",
  "--numeric-sort",
  "--random-sort",
  "--reverse",
  "--version-sort",
  "--check",
  "--merge",
  "--stable",
  "--unique",
  "--zero-terminated",
  "--debug",
  "--help",
  "--version",
]);
const SORT_SHORT_VALUE_FLAGS = new Set(["k", "S", "t", "T"]);
const SORT_SHORT_BOOL_FLAGS = new Set(["b", "d", "f", "g", "i", "M", "h", "n", "R", "r", "V", "c", "C", "m", "s", "u", "z"]);

const UNIQ_VALUE_LONG_OPTS = new Set(["--skip-fields", "--skip-chars", "--check-chars"]);
const UNIQ_OPTIONAL_VALUE_LONG_OPTS = new Set(["--all-repeated", "--group"]);
const UNIQ_BOOL_LONG_OPTS = new Set(["--count", "--repeated", "--ignore-case", "--unique", "--zero-terminated", "--help", "--version"]);
const UNIQ_SHORT_VALUE_FLAGS = new Set(["f", "s", "w"]);
const UNIQ_SHORT_BOOL_FLAGS = new Set(["c", "d", "D", "i", "u", "z"]);

function analyzeSortArgs(args: string[]): ReadonlyCommandAnalysis {
  const readTargets: string[] = [];
  const writeTargets: string[] = [];
  let uncertainRead = false;
  let uncertainWrite = false;
  let unsafeOption = false;
  let positionalOnly = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!positionalOnly && arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const opt = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
      if (opt === "--output") {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (!val || /[$`*?{}]/.test(val)) uncertainWrite = true;
        else if (val !== "/dev/null") writeTargets.push(val);
      } else if (opt === "--compress-program") {
        unsafeOption = true;
        if (inlineVal === undefined) i += 1;
      } else if (opt === "--files0-from") {
        // --files0-from 从清单文件或标准输入间接地读取目标文件列表，无法仅从命令行可靠判定完整读取范围
        uncertainRead = true;
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val && val !== "-" && !/[$`*?{}]/.test(val)) readTargets.push(val);
      } else if (opt === "--random-source") {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (!val || /[$`*?{}]/.test(val)) uncertainRead = true;
        else if (val !== "-") readTargets.push(val);
      } else if (SORT_VALUE_LONG_OPTS.has(opt)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val === undefined) uncertainRead = true;
      } else if (opt === "--check") {
        // `--check` 与 `--check=silent|quiet|diagnose-first` 均不消耗后续参数
      } else if (SORT_BOOL_LONG_OPTS.has(opt) && inlineVal === undefined) {
        // 纯布尔开关
      } else {
        uncertainRead = true;
      }
      continue;
    }
    if (!positionalOnly && arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (ch === "o") {
          const val = j + 1 < arg.length ? arg.slice(j + 1) : args[++i];
          if (!val || /[$`*?{}]/.test(val)) uncertainWrite = true;
          else if (val !== "/dev/null") writeTargets.push(val);
          break;
        }
        if (SORT_SHORT_VALUE_FLAGS.has(ch)) {
          if (j + 1 < arg.length) break;
          if (args[++i] === undefined) uncertainRead = true;
          break;
        }
        if (SORT_SHORT_BOOL_FLAGS.has(ch)) continue;
        uncertainRead = true;
        break;
      }
      continue;
    }
    if (arg === "-") continue;
    if (/[$`*?{}]/.test(arg)) uncertainRead = true;
    readTargets.push(arg);
  }

  return { readTargets, writeTargets, uncertainRead, uncertainWrite, mutating: false, unsafeOption };
}

function analyzeUniqArgs(args: string[]): ReadonlyCommandAnalysis {
  const readTargets: string[] = [];
  const writeTargets: string[] = [];
  let uncertainRead = false;
  let uncertainWrite = false;
  let positionalOnly = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!positionalOnly && arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const opt = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
      if (UNIQ_VALUE_LONG_OPTS.has(opt)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val === undefined) uncertainRead = true;
      } else if (UNIQ_OPTIONAL_VALUE_LONG_OPTS.has(opt)) {
        // 可选等号参数，不消耗后续位置参数
      } else if (UNIQ_BOOL_LONG_OPTS.has(opt) && inlineVal === undefined) {
        // 纯布尔开关
      } else {
        uncertainRead = true;
      }
      continue;
    }
    if (!positionalOnly && arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (UNIQ_SHORT_VALUE_FLAGS.has(ch)) {
          if (j + 1 < arg.length) break;
          if (args[++i] === undefined) uncertainRead = true;
          break;
        }
        if (UNIQ_SHORT_BOOL_FLAGS.has(ch)) continue;
        uncertainRead = true;
        break;
      }
      continue;
    }
    positionals.push(arg);
  }

  if (positionals.length >= 1) {
    const input = positionals[0]!;
    if (input !== "-") {
      if (/[$`*?{}]/.test(input)) uncertainRead = true;
      readTargets.push(input);
    }
  }
  if (positionals.length >= 2) {
    const output = positionals[1]!;
    if (/[$`*?{}]/.test(output)) uncertainWrite = true;
    else if (output !== "/dev/null") writeTargets.push(output);
  }
  if (positionals.length > 2) {
    uncertainWrite = true;
  }

  return { readTargets, writeTargets, uncertainRead, uncertainWrite, mutating: false, unsafeOption: false };
}

function analyzeSedScript(script: string): {
  readTargets: string[];
  writeTargets: string[];
  uncertainRead: boolean;
  uncertainWrite: boolean;
  mutating: boolean;
  unsafeOption: boolean;
} {
  const readTargets: string[] = [];
  const writeTargets: string[] = [];
  let uncertainRead = false;
  let uncertainWrite = false;
  let mutating = false;
  let unsafeOption = false;

  const len = script.length;
  let i = 0;
  let braceDepth = 0;

  const skipWs = () => {
    while (i < len && (script[i] === " " || script[i] === "\t")) i += 1;
  };

  const scanUntilDelim = (delim: string, allowCharClass: boolean): boolean => {
    let inBracket = false;
    let bracketStart = -1;
    while (i < len) {
      const ch = script[i]!;
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (allowCharClass) {
        if (!inBracket && ch === "[") {
          inBracket = true;
          bracketStart = i;
          i += 1;
          continue;
        }
        if (inBracket) {
          if (ch === "[" && (script[i + 1] === ":" || script[i + 1] === "." || script[i + 1] === "=")) {
            const closeMarker = script[i + 1]!;
            const closeIdx = script.indexOf(`${closeMarker}]`, i + 2);
            if (closeIdx >= 0) {
              i = closeIdx + 2;
              continue;
            }
          }
          if (ch === "]" && i > bracketStart + 1 && !(i === bracketStart + 2 && script[bracketStart + 1] === "^")) {
            inBracket = false;
          }
          i += 1;
          continue;
        }
      }
      if (ch === delim) {
        i += 1;
        return true;
      }
      if (ch === "\n") {
        return false;
      }
      i += 1;
    }
    return false;
  };

  const readFilenameToLineEnd = (): string => {
    skipWs();
    const start = i;
    while (i < len && script[i] !== "\n") i += 1;
    let trimmed = script.slice(start, i).trim();
    if (braceDepth > 0 && trimmed.endsWith("}")) {
      trimmed = trimmed.replace(/}+$/, "").trim();
    }
    return trimmed;
  };

  const recordWriteFilename = (trimmed: string) => {
    if (!trimmed || /[$`*?{}]/.test(trimmed) || trimmed.includes(";")) {
      uncertainWrite = true;
      const firstPart = trimmed.split(/[;}\s]/, 1)[0]?.trim();
      if (firstPart && firstPart !== "/dev/null" && !/[$`*?{}]/.test(firstPart)) {
        writeTargets.push(firstPart);
      }
      return;
    }
    if (trimmed !== "/dev/null") {
      writeTargets.push(trimmed);
    }
  };

  const consumeSingleAddress = (): boolean => {
    skipWs();
    if (i >= len) return false;
    const ch = script[i]!;
    if (ch >= "0" && ch <= "9") {
      while (i < len && script[i]! >= "0" && script[i]! <= "9") i += 1;
      if (i < len && script[i] === "~") {
        i += 1;
        while (i < len && script[i]! >= "0" && script[i]! <= "9") i += 1;
      }
      return true;
    }
    if (ch === "$") {
      i += 1;
      return true;
    }
    if (ch === "+" || ch === "~") {
      i += 1;
      while (i < len && script[i]! >= "0" && script[i]! <= "9") i += 1;
      return true;
    }
    if (ch === "/") {
      i += 1;
      if (!scanUntilDelim("/", true)) {
        uncertainWrite = true;
        i = len;
        return false;
      }
      while (i < len && (script[i] === "I" || script[i] === "M" || script[i] === "i" || script[i] === "m")) {
        i += 1;
      }
      return true;
    }
    if (ch === "\\" && i + 1 < len) {
      const delim = script[i + 1]!;
      i += 2;
      if (!scanUntilDelim(delim, true)) {
        uncertainWrite = true;
        i = len;
        return false;
      }
      while (i < len && (script[i] === "I" || script[i] === "M" || script[i] === "i" || script[i] === "m")) {
        i += 1;
      }
      return true;
    }
    return false;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = script[i]!;
    if (ch === ";" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < len && script[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
      i += 1;
      continue;
    }

    if (consumeSingleAddress()) {
      skipWs();
      if (i < len && script[i] === ",") {
        i += 1;
        if (!consumeSingleAddress()) {
          uncertainWrite = true;
          break;
        }
      }
    }

    skipWs();
    while (i < len && script[i] === "!") {
      i += 1;
      skipWs();
    }
    if (i >= len) break;

    const cmd = script[i]!;
    if (cmd === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (cmd === "}" || cmd === ";" || cmd === "\n" || cmd === "\r") {
      continue;
    }
    i += 1;

    if (cmd === "w" || cmd === "W") {
      recordWriteFilename(readFilenameToLineEnd());
      continue;
    }

    if (cmd === "e" || cmd === "E") {
      mutating = true;
      unsafeOption = true;
      uncertainWrite = true;
      while (i < len && script[i] !== "\n") i += 1;
      continue;
    }

    if (cmd === "r" || cmd === "R") {
      const trimmed = readFilenameToLineEnd();
      if (trimmed && trimmed !== "/dev/null" && !/[$`*?{}]/.test(trimmed) && !trimmed.includes(";")) {
        readTargets.push(trimmed);
      } else {
        uncertainRead = true;
      }
      continue;
    }

    if (cmd === "s") {
      if (i >= len || script[i] === "\n") {
        uncertainWrite = true;
        break;
      }
      const delim = script[i]!;
      i += 1;
      if (!scanUntilDelim(delim, true) || !scanUntilDelim(delim, false)) {
        uncertainWrite = true;
        break;
      }
      while (i < len) {
        const fc = script[i]!;
        if (fc === ";" || fc === "\n" || fc === "\r" || fc === "}") break;
        if (fc === " " || fc === "\t") {
          i += 1;
          continue;
        }
        if (fc === "w" || fc === "W") {
          i += 1;
          recordWriteFilename(readFilenameToLineEnd());
          break;
        }
        if (fc === "e" || fc === "E") {
          mutating = true;
          unsafeOption = true;
          uncertainWrite = true;
          i += 1;
          continue;
        }
        if ((fc >= "0" && fc <= "9") || "gpiImM".includes(fc)) {
          i += 1;
          continue;
        }
        uncertainWrite = true;
        i += 1;
      }
      continue;
    }

    if (cmd === "y") {
      if (i >= len || script[i] === "\n") {
        uncertainWrite = true;
        break;
      }
      const delim = script[i]!;
      i += 1;
      if (!scanUntilDelim(delim, false) || !scanUntilDelim(delim, false)) {
        uncertainWrite = true;
        break;
      }
      continue;
    }

    if (cmd === "a" || cmd === "i" || cmd === "c") {
      while (i < len) {
        if (script[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (script[i] === "\n") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T" || cmd === "q" || cmd === "Q" || cmd === "l" || cmd === "v") {
      while (i < len && script[i] !== ";" && script[i] !== "}" && script[i] !== "\n") i += 1;
      continue;
    }

    if ("dDgGhHnNpPxz=F".includes(cmd)) {
      continue;
    }

    uncertainWrite = true;
  }

  return { readTargets, writeTargets, uncertainRead, uncertainWrite, mutating, unsafeOption };
}

function analyzeSedArgs(args: string[]): ReadonlyCommandAnalysis {
  const readTargets: string[] = [];
  const writeTargets: string[] = [];
  let uncertainRead = false;
  let uncertainWrite = false;
  let mutating = false;
  let unsafeOption = false;
  let hasExplicitScript = false;
  let positionalOnly = false;
  const scripts: string[] = [];
  const positionalArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!positionalOnly && arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const opt = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
      const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
      if (opt === "--in-place") {
        mutating = true;
        unsafeOption = true;
      } else if (opt === "--expression") {
        hasExplicitScript = true;
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val === undefined) uncertainWrite = true;
        else scripts.push(val);
      } else if (opt === "--file") {
        hasExplicitScript = true;
        uncertainWrite = true;
        unsafeOption = true;
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (!val || /[$`*?{}]/.test(val)) uncertainRead = true;
        else if (val !== "-") readTargets.push(val);
      } else if (opt === "--line-length") {
        if (inlineVal === undefined && args[++i] === undefined) uncertainRead = true;
      } else if (
        opt === "--quiet" ||
        opt === "--silent" ||
        opt === "--regexp-extended" ||
        opt === "--posix" ||
        opt === "--separate" ||
        opt === "--unbuffered" ||
        opt === "--null-data" ||
        opt === "--binary" ||
        opt === "--sandbox" ||
        opt === "--follow-symlinks" ||
        opt === "--debug" ||
        opt === "--help" ||
        opt === "--version"
      ) {
        // 纯只读布尔选项
      } else {
        uncertainWrite = true;
      }
      continue;
    }
    if (!positionalOnly && arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (ch === "i") {
          mutating = true;
          unsafeOption = true;
          break;
        }
        if (ch === "e") {
          hasExplicitScript = true;
          const rest = arg.slice(j + 1);
          const val = rest.length > 0 ? rest : args[++i];
          if (val === undefined) uncertainWrite = true;
          else scripts.push(val);
          break;
        }
        if (ch === "f") {
          hasExplicitScript = true;
          uncertainWrite = true;
          unsafeOption = true;
          const rest = arg.slice(j + 1);
          const val = rest.length > 0 ? rest : args[++i];
          if (!val || /[$`*?{}]/.test(val)) uncertainRead = true;
          else if (val !== "-") readTargets.push(val);
          break;
        }
        if (ch === "l") {
          const rest = arg.slice(j + 1);
          if (rest.length === 0 && args[++i] === undefined) uncertainRead = true;
          break;
        }
        if ("nrEsuzbcVh".includes(ch)) {
          continue;
        }
        uncertainWrite = true;
      }
      continue;
    }
    positionalArgs.push(arg);
  }

  let inputFiles = positionalArgs;
  if (!hasExplicitScript && positionalArgs.length > 0) {
    scripts.push(positionalArgs[0]!);
    inputFiles = positionalArgs.slice(1);
  }

  for (const file of inputFiles) {
    if (file === "-") continue;
    if (/[$`*?{}]/.test(file)) uncertainRead = true;
    readTargets.push(file);
    if (mutating && !file.startsWith("-")) {
      writeTargets.push(file);
    }
  }

  for (const script of scripts) {
    const res = analyzeSedScript(script);
    readTargets.push(...res.readTargets);
    writeTargets.push(...res.writeTargets);
    if (res.uncertainRead) uncertainRead = true;
    if (res.uncertainWrite) uncertainWrite = true;
    if (res.mutating) mutating = true;
    if (res.unsafeOption) unsafeOption = true;
  }

  return { readTargets, writeTargets, uncertainRead, uncertainWrite, mutating, unsafeOption };
}

function analyzeGitCommand(tokens: string[], executionCwd: string): ReadonlyCommandAnalysis | null {
  if (tokens.length === 0 || baseCommandName(tokens[0]!) !== "git") return null;
  let gitCwd = executionCwd;
  let i = 1;
  while (i < tokens.length) {
    const arg = tokens[i]!;
    if (arg === "-C") {
      const dir = tokens[++i];
      if (dir) gitCwd = path.resolve(gitCwd, dir);
      i += 1;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      gitCwd = path.resolve(gitCwd, arg.slice(2));
      i += 1;
      continue;
    }
    if (arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return null;
  const subcommand = tokens[i]!.toLowerCase();
  const subArgs = tokens.slice(i + 1);

  const writeTargets: string[] = [];
  let uncertainWrite = false;
  let positionalOnly = false;
  const recordGitWrite = (val: string) => {
    if (!val || /[$`*?{}]/.test(val)) {
      uncertainWrite = true;
      return;
    }
    if (val === "/dev/null") return;
    writeTargets.push(path.isAbsolute(val) || val.startsWith("~") ? val : path.resolve(gitCwd, val));
  };

  for (let j = 0; j < subArgs.length; j += 1) {
    const arg = subArgs[j]!;
    if (!positionalOnly && arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (positionalOnly) continue;

    if (arg === "--output") {
      const val = subArgs[++j];
      if (!val) uncertainWrite = true;
      else recordGitWrite(val);
      continue;
    }
    if (arg.startsWith("--output=")) {
      const val = arg.slice("--output=".length);
      if (!val) uncertainWrite = true;
      else recordGitWrite(val);
      continue;
    }
    if (subcommand === "format-patch" || subcommand === "archive") {
      if (arg === "-o" || arg === "--output-directory") {
        const val = subArgs[++j];
        if (!val) uncertainWrite = true;
        else recordGitWrite(val);
        continue;
      }
      if (arg.startsWith("--output-directory=")) {
        const val = arg.slice("--output-directory=".length);
        if (!val) uncertainWrite = true;
        else recordGitWrite(val);
        continue;
      }
      if (arg.startsWith("-o") && arg.length > 2) {
        recordGitWrite(arg.slice(2));
        continue;
      }
    }
  }

  if (writeTargets.length > 0 || uncertainWrite) {
    return {
      readTargets: [],
      writeTargets,
      uncertainRead: false,
      uncertainWrite,
      mutating: false,
      unsafeOption: false,
    };
  }
  return null;
}

function analyzeSpecialReadonlyCommand(bin: string, args: string[], tokens?: string[], executionCwd?: string): ReadonlyCommandAnalysis | null {
  if (bin === "sort") return analyzeSortArgs(args);
  if (bin === "uniq") return analyzeUniqArgs(args);
  if (bin === "sed") return analyzeSedArgs(args);
  if (bin === "git" && tokens && executionCwd) return analyzeGitCommand(tokens, executionCwd);
  if (bin === "tree") {
    const writeTargets: string[] = [];
    let uncertainWrite = false;
    let positionalOnly = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!positionalOnly && arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (!positionalOnly && arg === "-o") {
        const val = args[++i];
        if (!val || /[$`*?{}]/.test(val)) uncertainWrite = true;
        else if (val !== "/dev/null") writeTargets.push(val);
      } else if (!positionalOnly && arg.startsWith("-o") && arg.length > 2) {
        const val = arg.slice(2);
        if (/[$`*?{}]/.test(val)) uncertainWrite = true;
        else if (val !== "/dev/null") writeTargets.push(val);
      }
    }
    if (writeTargets.length > 0 || uncertainWrite) {
      return { readTargets: [], writeTargets, uncertainRead: false, uncertainWrite, mutating: false, unsafeOption: false };
    }
    return null;
  }
  if (bin === "find") {
    const writeTargets: string[] = [];
    let uncertainRead = false;
    let uncertainWrite = false;
    let mutating = false;
    let unsafeOption = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "-delete") {
        mutating = true;
        unsafeOption = true;
      } else if (arg === "-fprint" || arg === "-fprint0" || arg === "-fls" || arg === "-fprintf") {
        const val = args[++i];
        if (!val || /[$`*?{}]/.test(val)) uncertainWrite = true;
        else if (val !== "/dev/null") writeTargets.push(val);
        if (arg === "-fprintf") i += 1;
      } else if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
        uncertainRead = true;
        unsafeOption = true;
      }
    }
    if (mutating || unsafeOption || writeTargets.length > 0 || uncertainWrite) {
      return { readTargets: [], writeTargets, uncertainRead, uncertainWrite, mutating, unsafeOption };
    }
    return null;
  }
  if (bin === "fd") {
    if (args.some((arg) => arg === "-x" || arg === "--exec" || arg === "-X" || arg === "--exec-batch")) {
      return { readTargets: [], writeTargets: [], uncertainRead: true, uncertainWrite: false, mutating: false, unsafeOption: true };
    }
    return null;
  }
  if (bin === "wc") {
    let positionalOnly = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!positionalOnly && arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (!positionalOnly && (arg === "--files0-from" || arg.startsWith("--files0-from="))) {
        return { readTargets: [], writeTargets: [], uncertainRead: true, uncertainWrite: false, mutating: false, unsafeOption: false };
      }
    }
    return null;
  }
  if (bin === "file") {
    let positionalOnly = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!positionalOnly && arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (
        !positionalOnly &&
        (arg === "--files-from" || arg.startsWith("--files-from=") || arg === "-f" || arg.startsWith("-f"))
      ) {
        return { readTargets: [], writeTargets: [], uncertainRead: true, uncertainWrite: false, mutating: false, unsafeOption: false };
      }
    }
    return null;
  }
  if (bin === "awk" || bin === "gawk" || bin === "mawk") {
    if (args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--include" || arg.startsWith("--include="))) {
      return { readTargets: [], writeTargets: [], uncertainRead: false, uncertainWrite: false, mutating: true, unsafeOption: true };
    }
    return null;
  }
  return null;
}

function isActiveReviewMutatingSegment(
  segment: string,
  tokens: string[],
  writeTargets: string[],
  ctx: NormalizedRunContext,
  cwd: string,
  flags?: { hasUncertainWrite?: boolean; hasMutatingFlag?: boolean },
): boolean {
  if (flags?.hasUncertainWrite || flags?.hasMutatingFlag) return true;
  const bin = baseCommandName(tokens[0] ?? "");
  const git = parseGitSubcommand(tokens);
  if (git) {
    if (ACTIVE_REVIEW_MUTATING_GIT.has(git.subcommand)) return true;
    if (git.subcommand === "checkout") {
      if (git.args.includes("--") || git.args.includes(".") || git.args.length > 0) {
        return true;
      }
    }
    if (git.subcommand === "branch" && git.args.some((a) => /^-[dDmM]$/.test(a) || a === "--delete" || a === "--move")) {
      return true;
    }
    if (git.subcommand === "tag" && git.args.some((a) => a === "-d" || a === "--delete")) {
      return true;
    }
  }

  if (bin === "patch") return true;
  if (bin === "sed" && tokens.slice(1).some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="))) {
    return true;
  }
  if (bin === "perl" && tokens.slice(1).some((a) => /^-[a-zA-Z]*i/.test(a))) {
    return true;
  }
  if (bin === "rm") {
    const { targets } = parseRmFlagsAndTargets(tokens);
    if (targets.length === 0) return true;
    const tmpDir = canonicalizeTargetPath(os.tmpdir(), cwd);
    for (const target of targets) {
      const inScreenshot = ctx.canonScreenshotOutDir
        ? isPathWithin(target, ctx.canonScreenshotOutDir, cwd)
        : false;
      const inTmp = isPathWithin(target, tmpDir, cwd) || isPathWithin(target, "/tmp", cwd);
      if (!inScreenshot && !inTmp) {
        return true;
      }
    }
  }
  if (bin === "mv" || bin === "cp" || bin === "touch" || bin === "truncate" || bin === "dd" || bin === "install") {
    const nonFlagArgs = tokens.slice(1).flatMap((arg) => {
      if (bin === "mv" && arg.startsWith("--target-directory=")) return [arg.slice("--target-directory=".length)];
      if (bin === "mv" && arg.startsWith("-t") && arg.length > 2) return [arg.slice(2)];
      return arg.startsWith("-") ? [] : [arg];
    });
    const destinations = bin === "mv" ? nonFlagArgs : nonFlagArgs.slice(-1);
    if (destinations.length === 0) return true;
    for (const dest of destinations) {
      const inRepo =
        isPathWithin(dest, ctx.canonCodeRoot, cwd) ||
        isPathWithin(dest, ctx.canonRoot, cwd);
      const inScreenshot = ctx.canonScreenshotOutDir
        ? isPathWithin(dest, ctx.canonScreenshotOutDir, cwd)
        : false;
      if (inRepo && !inScreenshot) return true;
    }
  }

  for (const target of writeTargets) {
    const inRepo =
      isPathWithin(target, ctx.canonCodeRoot, cwd) ||
      isPathWithin(target, ctx.canonRoot, cwd);
    const inScreenshot = ctx.canonScreenshotOutDir
      ? isPathWithin(target, ctx.canonScreenshotOutDir, cwd)
      : false;
    if (inRepo && !inScreenshot) {
      return true;
    }
  }

  // 防御性检查 node/bun 内联代码直接写仓库（仅在检测到明显写文件 API 时拦截）
  if ((bin === "node" || bin === "bun") && tokens.includes("-e")) {
    if (/\b(?:writeFileSync|writeFile|appendFileSync|rmSync|unlinkSync|renameSync)\b/.test(segment)) {
      if (!ctx.canonScreenshotOutDir || !segment.includes(ctx.canonScreenshotOutDir)) {
        return true;
      }
    }
  }

  return false;
}

function classifyHighRiskSegment(
  tokens: string[],
  redirTargets: string[],
  ctx: NormalizedRunContext,
): HighRiskClassification | null {
  const bin = baseCommandName(tokens[0] ?? "");
  const roots = [ctx.canonCodeRoot, ctx.canonRoot];

  // 1. 显式篡改 .git 目录
  for (const target of redirTargets) {
    const canon = canonicalizeTargetPath(target, ctx.canonCodeRoot);
    if (isGitMetadataPath(canon, roots)) {
      return {
        ruleKey: "cmd:git_dir_tamper",
        riskLevel: "high",
        reason: "命令试图直接修改或覆写 Git 元数据目录（.git）",
      };
    }
  }
  if (bin === "rm" || bin === "mv" || bin === "cp" || bin === "chmod" || bin === "chown" || bin === "sed" || bin === "perl" || bin === "truncate") {
    for (const arg of tokens.slice(1)) {
      if (arg.startsWith("-")) continue;
      if (arg === ".git" || arg.startsWith(".git/") || arg.includes("/.git/") || arg.endsWith("/.git")) {
        return {
          ruleKey: "cmd:git_dir_tamper",
          riskLevel: "high",
          reason: "命令试图直接删除或篡改 Git 元数据目录（.git）",
        };
      }
      const canon = canonicalizeTargetPath(arg, ctx.canonCodeRoot);
      if (isGitMetadataPath(canon, roots)) {
        return {
          ruleKey: "cmd:git_dir_tamper",
          riskLevel: "high",
          reason: "命令试图直接删除或篡改 Git 元数据目录（.git）",
        };
      }
    }
  }

  // 2. 提权或破坏性系统命令
  if (bin === "sudo" || bin === "su" || bin === "dd" || bin === "mkfs" || bin.startsWith("mkfs.")) {
    return {
      ruleKey: "cmd:privilege_or_pipe_exec",
      riskLevel: "high",
      reason: `命中高危提权或底层破坏性命令（${bin}）`,
    };
  }
  if (bin === "chmod") {
    const args = tokens.slice(1);
    const hasRecursive = args.some((a) => a === "-R" || a === "--recursive" || /^-[a-zA-Z]*R/.test(a));
    const has777 = args.some((a) => a === "777" || a === "0777" || a === "a+rwx");
    if (hasRecursive && has777) {
      return {
        ruleKey: "cmd:privilege_or_pipe_exec",
        riskLevel: "high",
        reason: "命中高危权限放开命令（chmod -R 777）",
      };
    }
  }

  // 3. rm -rf 或递归删宽路径
  if (bin === "rm") {
    const { recursive, force, targets } = parseRmFlagsAndTargets(tokens);
    if ((recursive && force) || (recursive && targets.some(isBroadDeleteTarget))) {
      return {
        ruleKey: "cmd:rm_rf",
        riskLevel: "high",
        reason: "命中高危强制递归删除命令（rm -rf）",
      };
    }
  }

  // 4. git reset --hard / git checkout -- / git restore / git clean -f
  const git = parseGitSubcommand(tokens);
  if (git) {
    if (git.subcommand === "reset" && git.args.some((a) => a === "--hard")) {
      return {
        ruleKey: "cmd:git_reset_hard",
        riskLevel: "high",
        reason: "命中高危代码库重置命令（git reset --hard）",
      };
    }
    if (git.subcommand === "checkout" && (git.args.includes("--") || git.args.includes("."))) {
      return {
        ruleKey: "cmd:git_checkout_discard",
        riskLevel: "high",
        reason: "命中丢弃工作区改动的命令（git checkout --）",
      };
    }
    if (git.subcommand === "restore") {
      const stagedOnly =
        git.args.some((a) => a === "--staged" || a === "-S") &&
        !git.args.some((a) => a === "--worktree" || a === "-W");
      if (!stagedOnly) {
        return {
          ruleKey: "cmd:git_checkout_discard",
          riskLevel: "high",
          reason: "命中丢弃工作区改动的命令（git restore）",
        };
      }
    }
    if (git.subcommand === "clean" && git.args.some((a) => a === "--force" || /^-[a-zA-Z]*f/.test(a))) {
      return {
        ruleKey: "cmd:git_checkout_discard",
        riskLevel: "high",
        reason: "命中强制清理未跟踪文件的命令（git clean -f）",
      };
    }
  }

  // 5. 重定向目标越界检查
  const allowedWriteRoots = getAllowedWriteRoots(ctx);
  const tmpDir = canonicalizeTargetPath(os.tmpdir(), ctx.canonCodeRoot);
  for (const target of redirTargets) {
    const canon = canonicalizeTargetPath(target, ctx.canonCodeRoot);
    const inAllowed = allowedWriteRoots.some((r) => isPathWithin(canon, r, ctx.canonCodeRoot));
    const inTmp = isPathWithin(canon, tmpDir, ctx.canonCodeRoot) || isPathWithin(canon, "/tmp", ctx.canonCodeRoot);
    if (!inAllowed && !inTmp) {
      if (
        ctx.action === "design" &&
        (isPathWithin(canon, ctx.canonCodeRoot, ctx.canonCodeRoot) ||
          isPathWithin(canon, ctx.canonRoot, ctx.canonCodeRoot))
      ) {
        return {
          ruleKey: "write:design_outside_item",
          riskLevel: "medium",
          reason: "设计阶段命令试图向当前需求目录之外的仓库路径写入输出",
        };
      }
      return {
        ruleKey: `write:outside:${computeOutsideDirHint(canon)}`,
        riskLevel: "high",
        reason: `命令输出重定向越界，目标路径超出允许工作区：${canon}`,
      };
    }
  }

  return null;
}

function matchesAllowedVerificationCommand(
  segment: string,
  allowedCommands: string[],
  options?: { exactOnly?: boolean },
): boolean {
  const norm = normalizeWhitespace(segment);
  if (!norm) return false;
  for (const allowed of allowedCommands) {
    if (!allowed) continue;
    if (norm === allowed) return true;
    if (!options?.exactOnly && norm.startsWith(`${allowed} `)) {
      return true;
    }
  }
  return false;
}

function isStrictReadOnlyCommandSegment(
  tokens: string[],
  flags: { hasUnsafeOption?: boolean; hasUncertainWrite?: boolean; hasMutatingFlag?: boolean },
  writeTargets: string[],
): boolean {
  if (tokens.length === 0) return true;
  if (flags.hasUnsafeOption || flags.hasUncertainWrite || flags.hasMutatingFlag || writeTargets.length > 0) {
    return false;
  }
  if (isCommandLookupTokens(tokens)) {
    return true;
  }
  const bin = baseCommandName(tokens[0]!);
  if (SAFE_READONLY_BINS.has(bin) || bin === "cd") {
    return true;
  }
  if (
    bin === "sed" &&
    !tokens.slice(1).some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="))
  ) {
    return true;
  }
  const git = parseGitSubcommand(tokens);
  if (git) {
    if (SAFE_GIT_READ_SUBCOMMANDS.has(git.subcommand)) return true;
    if (
      git.subcommand === "branch" &&
      !git.args.some((a) => /^-[dDmMf]$/.test(a) || a === "--delete" || a === "--move" || a === "--force")
    ) {
      return true;
    }
    if (git.subcommand === "tag" && !git.args.some((a) => a === "-d" || a === "--delete")) {
      return true;
    }
  }
  return false;
}

function isSafeCommandSegment(
  segment: string,
  tokens: string[],
  ctx: NormalizedRunContext,
  flags?: { hasUnsafeOption?: boolean; hasUncertainWrite?: boolean; hasMutatingFlag?: boolean },
): boolean {
  if (tokens.length === 0) return true;
  if (flags?.hasUnsafeOption || flags?.hasUncertainWrite || flags?.hasMutatingFlag) {
    return false;
  }
  if (matchesAllowedVerificationCommand(segment, ctx.normalizedAllowedCommands)) {
    return true;
  }

  // wb 非主权命令（主权命令已在 L2 拦截）
  const wb = parseWbSubcommand(tokens);
  if (wb && !SOVEREIGN_WB_SUBCOMMANDS.has(wb.subcommand)) {
    return true;
  }

  if (isCommandLookupTokens(tokens)) {
    return true;
  }

  const bin = baseCommandName(tokens[0]!);
  if (SAFE_READONLY_BINS.has(bin)) return true;

  // Shell 环境内建与目录切换（cd 目标路径由 evaluate 逐段校验，越界目录会在上层触发 read:outside）
  if (bin === "export" || bin === "unset" || bin === "local" || bin === "cd") {
    return true;
  }

  // sed 非原地修改视为只读过滤
  if (
    bin === "sed" &&
    !tokens.slice(1).some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="))
  ) {
    return true;
  }

  if (SAFE_DEV_CHECK_BINS.has(bin)) return true;

  const git = parseGitSubcommand(tokens);
  if (git) {
    if (SAFE_GIT_READ_SUBCOMMANDS.has(git.subcommand)) return true;
    if (
      git.subcommand === "branch" &&
      !git.args.some((a) => /^-[dDmMf]$/.test(a) || a === "--delete" || a === "--move" || a === "--force")
    ) {
      return true;
    }
    if (git.subcommand === "tag" && !git.args.some((a) => a === "-d" || a === "--delete")) {
      return true;
    }
  }

  const sub = (tokens[1] ?? "").toLowerCase();
  if (bin === "bun" && (sub === "test" || sub === "run" || sub === "--version" || sub === "-v")) {
    return true;
  }
  if ((bin === "npm" || bin === "pnpm" || bin === "yarn") && (sub === "test" || sub === "run")) {
    return true;
  }
  if (bin === "cargo" && (sub === "test" || sub === "check")) {
    return true;
  }
  if (bin === "go" && (sub === "test" || sub === "vet")) {
    return true;
  }

  // 本地 127.0.0.1 / localhost 探测 curl
  if (bin === "curl" && isSafeCurlCommand(tokens)) {
    return true;
  }

  const isSandboxAuto = ctx.effectiveAutonomyMode !== "cautious";

  // 运行沙箱内脚本的 node/bun；在 sandbox_auto / full_auto 下同时放行内联求值脚本（bun -e / node -e）与常见构建工具，
  // 写越界、.git 篡改与 active_review 源码修改仍由前序 L0/高危规则严格守门。
  if ((bin === "node" || bin === "bun") && tokens.length >= 2) {
    const scriptArg = tokens.slice(1).find((a) => !a.startsWith("-"));
    const hasEval = tokens.slice(1).some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print");
    if (isSandboxAuto && (hasEval || scriptArg === "-")) {
      return true;
    }
    if (scriptArg && !hasEval) {
      const inSandbox =
        isPathWithin(scriptArg, ctx.canonCodeRoot, ctx.canonCodeRoot) ||
        isPathWithin(scriptArg, ctx.canonRoot, ctx.canonCodeRoot);
      if (inSandbox) return true;
    }
  }

  if (isSandboxAuto && (bin === "npx" || bin === "tsx" || bin === "make")) {
    return true;
  }

  // sandbox_auto / full_auto 编码阶段：沙箱内常规文件操作（目标路径、.git 与 rm -rf 均已在 Priority 2 严格校验）自动放行，0 弹窗
  if (
    isSandboxAuto &&
    ctx.permissionPolicy === "write" &&
    (ctx.action === "implement" || ctx.action === "fix") &&
    (bin === "mkdir" ||
      bin === "touch" ||
      bin === "cp" ||
      bin === "mv" ||
      bin === "ln" ||
      (bin === "rm" && !parseRmFlagsAndTargets(tokens).recursive))
  ) {
    return true;
  }

  return false;
}

function getAllowedWriteRoots(ctx: NormalizedRunContext): string[] {
  if (ctx.permissionPolicy === "active_review") {
    return ctx.canonScreenshotOutDir ? [ctx.canonScreenshotOutDir] : [];
  }
  if (ctx.action === "design") {
    return [...ctx.canonItemDirs];
  }
  if (ctx.action === "implement" || ctx.action === "fix") {
    const roots = [ctx.canonCodeRoot, ...ctx.canonItemDirs];
    if (ctx.canonScreenshotOutDir) roots.push(ctx.canonScreenshotOutDir);
    return roots;
  }
  return [];
}

let cachedSkillReadRoots: { key: string; roots: string[]; at: number } | null = null;
const SKILL_ROOTS_TTL_MS = 30_000;

function getAgentSkillReadRoots(): string[] {
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME?.trim() ?? "";
  const cacheKey = `${home}\0${codexHome}`;
  const now = Date.now();
  if (cachedSkillReadRoots && cachedSkillReadRoots.key === cacheKey && now - cachedSkillReadRoots.at < SKILL_ROOTS_TTL_MS) {
    return cachedSkillReadRoots.roots;
  }
  const candidates = [
    path.join(home, ".codex", "skills"),
    ...(codexHome ? [path.join(codexHome, "skills")] : []),
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".opencode", "skills"),
  ];
  const roots = Array.from(new Set(candidates.map((dir) => canonicalizeTargetPath(dir, dir))));
  cachedSkillReadRoots = { key: cacheKey, roots, at: now };
  return roots;
}

let cachedToolchainReadRoots: { key: string; roots: string[]; at: number } | null = null;

function getLocalToolchainReadRoots(): string[] {
  const home = os.homedir();
  const now = Date.now();
  if (cachedToolchainReadRoots && cachedToolchainReadRoots.key === home && now - cachedToolchainReadRoots.at < SKILL_ROOTS_TTL_MS) {
    return cachedToolchainReadRoots.roots;
  }
  const candidates = [
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
    path.join(home, ".cache", "puppeteer"),
    path.join(home, ".bun", "install"),
    "/Applications/Google Chrome.app",
    "/Applications/Chromium.app",
  ];
  const roots = Array.from(new Set(candidates.map((dir) => canonicalizeTargetPath(dir, dir))));
  cachedToolchainReadRoots = { key: home, roots, at: now };
  return roots;
}

function getAllowedReadRoots(ctx: NormalizedRunContext): string[] {
  if (ctx.allowedReadRoots) return ctx.allowedReadRoots;
  const roots = [
    ctx.canonCodeRoot,
    ctx.canonRoot,
    ...getAgentSkillReadRoots(),
    ...(ctx.effectiveAutonomyMode !== "cautious" ? getLocalToolchainReadRoots() : []),
  ];
  if (ctx.canonScreenshotOutDir) roots.push(ctx.canonScreenshotOutDir);
  return roots;
}

function compileSingleLevelGlobRegex(pattern: string): RegExp {
  let regexStr = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      regexStr += ".*";
    } else if (ch === "?") {
      regexStr += ".";
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

/** 展开单层无嵌套花括号表达式（如 `{spec,design}.md`），上限 32 项；含嵌套/非法语法返回 null 走不确定兜底。 */
function expandSimpleBraces(target: string): string[] | null {
  const openIdx = target.indexOf("{");
  if (openIdx === -1) return [target];
  const closeIdx = target.indexOf("}", openIdx + 1);
  if (closeIdx === -1) return null;
  const inner = target.slice(openIdx + 1, closeIdx);
  if (!inner.includes(",") || inner.includes("{") || inner.includes("}")) return null;
  const prefix = target.slice(0, openIdx);
  const suffix = target.slice(closeIdx + 1);
  if (suffix.includes("{") || suffix.includes("}")) return null;
  const parts = inner.split(",");
  if (parts.length === 0 || parts.length > 32) return null;
  return parts.map((part) => `${prefix}${part}${suffix}`);
}

function resolveSafeReadTarget(
  target: string,
  executionCwd: string,
  allowedReadRoots: string[],
  canonCodeRoot: string,
): { paths: string[]; uncertain: boolean } {
  const expandedHome = expandStaticHomeVar(target);
  if (expandedHome.includes("{") || expandedHome.includes("}")) {
    const braceExpanded = expandSimpleBraces(expandedHome);
    if (!braceExpanded) {
      return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
    }
    const allPaths: string[] = [];
    let uncertain = false;
    for (const item of braceExpanded) {
      const sub = resolveSafeReadTarget(item, executionCwd, allowedReadRoots, canonCodeRoot);
      allPaths.push(...sub.paths);
      uncertain ||= sub.uncertain;
    }
    return { paths: allPaths, uncertain };
  }
  if (!/[$`*?{}]/.test(expandedHome)) {
    return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: false };
  }
  if (/[$`{}]/.test(expandedHome)) {
    return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
  }
  const dirPart = path.dirname(expandedHome);
  const basePattern = path.basename(expandedHome);
  if (/[$`*?{}]/.test(dirPart)) {
    return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
  }
  const canonDir = canonicalizeTargetPath(dirPart, executionCwd);
  if (!allowedReadRoots.some((root) => isCanonPathWithin(canonDir, root))) {
    return { paths: [canonDir], uncertain: false };
  }
  let entries: string[];
  try {
    const stat = fs.statSync(canonDir);
    if (!stat.isDirectory()) {
      return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
    }
    entries = fs.readdirSync(canonDir);
  } catch {
    return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
  }
  const regex = compileSingleLevelGlobRegex(basePattern);
  const includeHidden = basePattern.startsWith(".");
  const matched: string[] = [];
  for (const name of entries) {
    if (!includeHidden && name.startsWith(".")) continue;
    if (!regex.test(name)) continue;
    matched.push(canonicalizeTargetPath(path.join(canonDir, name), executionCwd));
    if (matched.length > MAX_GLOB_EXPANSION) {
      return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
    }
  }
  if (matched.length === 0) {
    return { paths: [canonicalizeTargetPath(expandedHome, executionCwd)], uncertain: true };
  }
  return { paths: matched, uncertain: false };
}

function isReadOnlyOtherTool(req: ApprovalRequestInput): boolean {
  const toolLower = req.toolName.trim().toLowerCase();
  const titleLower = (req.title ?? "").trim().toLowerCase();
  if (READONLY_TOOL_NAMES.has(toolLower) || READONLY_TOOL_NAMES.has(titleLower)) {
    return true;
  }
  const cat = classifyToolName(req.toolName || req.title || "tool", req.rawInput);
  return cat === "read" || cat === "search" || cat === "web";
}

function dedupePaths(paths: string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function computeFallbackRuleKeys(
  req: ApprovalRequestInput,
  parsedSegments: Array<{
    raw: string;
    tokens: string[];
    hasUncertainWrite: boolean;
    hasMutatingFlag: boolean;
    hasUnsafeOption: boolean;
  }>,
  ctx: NormalizedRunContext,
): { ruleKeys: string[]; unknownBins: string[] } {
  if (req.kind !== "command" || parsedSegments.length === 0) {
    return { ruleKeys: [computeFallbackRuleKey(req)], unknownBins: [] };
  }
  const unsafeSegments = parsedSegments.filter((seg) => !isSafeCommandSegment(seg.raw, seg.tokens, ctx, seg));
  if (unsafeSegments.length === 0) {
    return { ruleKeys: [computeFallbackRuleKey(req)], unknownBins: [] };
  }
  if (parsedSegments.length === 1) {
    const seg = unsafeSegments[0]!;
    if (!seg.hasUnsafeOption && !seg.hasUncertainWrite && !seg.hasMutatingFlag) {
      const bin = baseCommandName(seg.tokens[0] ?? "") || "shell";
      return { ruleKeys: [`cmd:${bin}`], unknownBins: [bin] };
    }
  }
  const ruleKeys: string[] = [];
  const unknownBins: string[] = [];
  for (const seg of unsafeSegments) {
    if (seg.hasUnsafeOption || seg.hasUncertainWrite || seg.hasMutatingFlag) {
      ruleKeys.push(`cmd:unsafe:${seg.raw}`);
      continue;
    }
    const bin = baseCommandName(seg.tokens[0] ?? "") || "shell";
    if (EXACT_FALLBACK_BINS.has(bin)) {
      ruleKeys.push(`cmd:exact:${seg.raw}`);
    } else {
      ruleKeys.push(`cmd:${bin}`);
      unknownBins.push(bin);
    }
  }
  return {
    ruleKeys: Array.from(new Set(ruleKeys)),
    unknownBins: Array.from(new Set(unknownBins)),
  };
}

function computeFallbackRuleKey(req: ApprovalRequestInput): string {
  if (req.kind === "command" && req.command?.trim()) {
    const segments = splitShellSegments(req.command);
    const firstTokens = segments.length > 0 ? stripCommandPrefixes(tokenizeShellSegment(segments[0]!)) : [];
    const bin = baseCommandName(firstTokens[0] ?? "") || "shell";
    return segments.length === 1 ? `cmd:${bin}` : `cmd:compound:${req.command.trim()}`;
  }
  if (req.kind === "file_write") {
    return "write:unknown_path";
  }
  const normTool = (req.toolName || req.title || "other")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .slice(0, 64);
  return `tool:${normTool || "other"}`;
}

export class ApprovalBroker {
  private readonly runContexts = new Map<string, NormalizedRunContext>();
  private readonly pendingById = new Map<string, PendingEntry>();
  private readonly pendingIdsByRun = new Map<string, Set<string>>();
  private readonly allowedRulesByRun = new Map<string, Set<string>>();
  private readonly trustedRunIds = new Set<string>();
  private readonly recentlyResolvedIds = new Map<string, ResolvedRecord>();

  constructor(private readonly hooks: ApprovalBrokerHooks = {}) {}

  registerRun(ctx: ApprovalRunContext): void {
    const canonRootPath = canonicalizeTargetPath(ctx.root, ctx.root);
    const canonCodeRootPath = canonicalizeTargetPath(ctx.codeRoot, ctx.codeRoot);
    const canonScreenshotOutDir = ctx.screenshotOutDir
      ? canonicalizeTargetPath(ctx.screenshotOutDir, canonRootPath)
      : null;
    const effectiveAutonomyMode: ExecutionAutonomyMode = ctx.autonomyMode ?? "sandbox_auto";
    const isWorktreeIsolated = canonCodeRootPath !== canonRootPath;
    const itemDirs: string[] = [];
    if (ctx.requirementId) {
      itemDirs.push(
        canonicalizeTargetPath(
          path.join(canonRootPath, WORKBENCH_DIR, "items", ctx.requirementId),
          canonRootPath,
        ),
      );
      if (isWorktreeIsolated) {
        itemDirs.push(
          canonicalizeTargetPath(
            path.join(canonCodeRootPath, WORKBENCH_DIR, "items", ctx.requirementId),
            canonCodeRootPath,
          ),
        );
      }
    }
    const normalizedAllowedCommands = (ctx.allowedVerificationCommands ?? [])
      .map((cmd) => normalizeWhitespace(cmd))
      .filter(Boolean);

    const baseCtx: NormalizedRunContext = {
      ...ctx,
      root: canonicalRoot(ctx.root),
      codeRoot: canonicalRoot(ctx.codeRoot),
      canonRoot: canonRootPath,
      canonCodeRoot: canonCodeRootPath,
      canonScreenshotOutDir,
      canonItemDirs: itemDirs,
      normalizedAllowedCommands,
      allowedReadRoots: [],
      allowedWriteRoots: [],
      effectiveAutonomyMode,
      isWorktreeIsolated,
    };
    baseCtx.allowedReadRoots = [
      canonCodeRootPath,
      canonRootPath,
      ...getAgentSkillReadRoots(),
      ...(effectiveAutonomyMode !== "cautious" ? getLocalToolchainReadRoots() : []),
      ...(canonScreenshotOutDir ? [canonScreenshotOutDir] : []),
    ];
    baseCtx.allowedWriteRoots = getAllowedWriteRoots(baseCtx);
    this.runContexts.set(ctx.runId, baseCtx);
    if (!this.allowedRulesByRun.has(ctx.runId)) {
      this.allowedRulesByRun.set(ctx.runId, new Set());
    }
  }

  getWaitingApprovalCount(runId: string): number {
    return this.pendingIdsByRun.get(runId)?.size ?? 0;
  }

  getWaitingApprovalCountByRoot(root: string): number {
    const base = canonicalRoot(root);
    let total = 0;
    for (const entry of this.pendingById.values()) {
      if (!entry.settled && entry.item.root === base) {
        total += 1;
      }
    }
    return total;
  }

  listPendingApprovals(filter?: { root?: string; runId?: string }): PendingApprovalItem[] {
    const targetRoot = filter?.root ? canonicalRoot(filter.root) : undefined;
    const targetRunId = filter?.runId?.trim() || undefined;
    const out: PendingApprovalItem[] = [];
    for (const entry of this.pendingById.values()) {
      if (entry.settled) continue;
      if (targetRoot && entry.item.root !== targetRoot) continue;
      if (targetRunId && entry.item.runId !== targetRunId) continue;
      out.push({ ...entry.item, ...(entry.item.paths ? { paths: [...entry.item.paths] } : {}) });
    }
    out.sort((a, b) => a.requestedAt - b.requestedAt || a.approvalId.localeCompare(b.approvalId));
    return out;
  }

  private recordResolved(approvalId: string, rec: ResolvedRecord): void {
    if (this.recentlyResolvedIds.has(approvalId)) {
      this.recentlyResolvedIds.delete(approvalId);
    }
    this.recentlyResolvedIds.set(approvalId, rec);
    while (this.recentlyResolvedIds.size > MAX_RECENTLY_RESOLVED) {
      const oldest = this.recentlyResolvedIds.keys().next().value;
      if (oldest === undefined) break;
      this.recentlyResolvedIds.delete(oldest);
    }
  }

  evaluate(runId: string, req: ApprovalRequestInput): Promise<ApprovalEvaluationResult> {
    const ctx = this.runContexts.get(runId);
    if (!ctx) {
      return Promise.resolve({
        allowed: false,
        tier: "L2",
        resolution: "auto_denied",
        ruleKey: "deny:unregistered_run",
        reason: "运行上下文未注册或已结束",
      });
    }

    const executionCwd = req.cwd ? canonicalizeTargetPath(req.cwd, ctx.canonCodeRoot) : ctx.canonCodeRoot;
    const paths = dedupePaths(req.paths).map((p) => canonicalizeTargetPath(p, executionCwd));
    const command = typeof req.command === "string" ? req.command.trim() : "";
    const toolName = (req.toolName || req.title || "tool").trim();
    const summaryText = sanitizeOutput(
      command || (paths.length > 0 ? paths.join(", ") : req.title || toolName),
      300,
    ).text;

    const denyL2 = (ruleKey: string, reason: string): Promise<ApprovalEvaluationResult> => {
      this.hooks.onPolicyDenied?.(ctx, { ruleKey, reason, toolName, summary: summaryText });
      return Promise.resolve({
        allowed: false,
        tier: "L2",
        resolution: "auto_denied",
        ruleKey,
        reason,
      });
    };

    const segments = command ? splitShellSegments(command) : [];
    let currentCwd = executionCwd;
    const parsedSegments = segments.map((seg) => {
      const segCwd = currentCwd;
      const { targets, tokensWithoutRedirects } = extractRedirectionTargets(seg);
      const tokens = stripCommandPrefixes(tokensWithoutRedirects);
      const bin = baseCommandName(tokens[0] ?? "");
      if (bin === "cd") {
        const cdArg = tokens.slice(1).find((arg) => arg !== "--" && !arg.startsWith("-"));
        if (cdArg && !/[$`]/.test(expandStaticHomeVar(cdArg))) {
          currentCwd = canonicalizeTargetPath(cdArg, segCwd);
        }
      }
      const special = analyzeSpecialReadonlyCommand(bin, tokens.slice(1), tokens, segCwd);
      const redirTargets = targets.map((target) => canonicalizeTargetPath(target, segCwd));
      const optionWriteTargets = (special?.writeTargets ?? []).map((target) =>
        canonicalizeTargetPath(target, segCwd),
      );
      const writeTargets = Array.from(new Set([...redirTargets, ...optionWriteTargets]));
      return {
        raw: seg,
        segCwd,
        tokens,
        redirTargets,
        writeTargets,
        special,
        hasUncertainWrite: special?.uncertainWrite ?? false,
        hasMutatingFlag: special?.mutating ?? false,
        hasUnsafeOption: special?.unsafeOption ?? false,
      };
    });

    const commandWritePaths = new Set<string>();
    for (const seg of parsedSegments) {
      const segBin = baseCommandName(seg.tokens[0] ?? "");
      const targets = [...seg.writeTargets];
      let nonRecursiveRm = false;
      if (segBin === "rm") {
        const parsedRm = parseRmFlagsAndTargets(seg.tokens);
        nonRecursiveRm = !parsedRm.recursive;
        targets.push(...parsedRm.targets);
      } else if (["mv", "cp", "touch", "mkdir", "truncate", "tee", "ln"].includes(segBin)) {
        const positional = seg.tokens.slice(1).filter((arg) => !arg.startsWith("-"));
        if (segBin === "ln" && positional.length >= 2) {
          // ln [-s] <target> <link_name>: only link_name is written; target is read-only.
          targets.push(positional[positional.length - 1]!);
        } else {
          targets.push(...positional);
        }
      }
      for (const target of targets) {
        const canon = nonRecursiveRm
          ? canonicalizeUnlinkTargetPath(target, seg.segCwd)
          : canonicalizeTargetPath(target, seg.segCwd);
        commandWritePaths.add(canon);
        paths.push(canon);
      }
    }
    // 文件参数必须先归一化再应用命令白名单；无法解释的动态目标交由人工审批。
    const allowedReadRoots = getAllowedReadRoots(ctx);
    let uncertainReadTargets = false;
    for (const seg of parsedSegments) {
      if (isCommandLookupTokens(seg.tokens)) continue;
      const bin = baseCommandName(seg.tokens[0] ?? "");
      if (bin === "cd") {
        const cdArg = seg.tokens.slice(1).find((arg) => arg !== "--" && !arg.startsWith("-"));
        if (cdArg) {
          const resolved = resolveSafeReadTarget(cdArg, seg.segCwd, allowedReadRoots, ctx.canonCodeRoot);
          uncertainReadTargets ||= resolved.uncertain;
          paths.push(...resolved.paths);
        }
        continue;
      }
      if (bin === "git") {
        for (let i = 1; i < seg.tokens.length; i++) {
          const arg = seg.tokens[i]!;
          if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
            const target = seg.tokens[++i];
            if (target) paths.push(canonicalizeTargetPath(target, seg.segCwd));
            else uncertainReadTargets = true;
          } else if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
            paths.push(canonicalizeTargetPath(arg.slice(arg.indexOf("=") + 1), seg.segCwd));
          }
        }
      }
      if (!SAFE_READONLY_BINS.has(bin) && bin !== "sed") continue;
      if (["echo", "printf", "pwd", "true", "false", "date", "uname", "id", "whoami", "which", "type", "printenv"].includes(bin)) continue;
      const args = seg.tokens.slice(1);
      if (args.some((arg) => ["-exec", "-execdir", "-ok", "-okdir"].includes(arg))) uncertainReadTargets = true;
      if (["rg", "grep", "egrep", "fgrep"].includes(bin)) {
        const readTargets = extractSearchReadTargets(bin, args);
        uncertainReadTargets ||= readTargets.uncertain;
        for (const target of readTargets.paths) {
          const resolved = resolveSafeReadTarget(target, seg.segCwd, allowedReadRoots, ctx.canonCodeRoot);
          uncertainReadTargets ||= resolved.uncertain;
          paths.push(...resolved.paths);
        }
      } else if (bin === "sort" || bin === "uniq" || bin === "sed") {
        const analysis = seg.special!;
        uncertainReadTargets ||= analysis.uncertainRead;
        for (const target of analysis.readTargets) {
          const resolved = resolveSafeReadTarget(target, seg.segCwd, allowedReadRoots, ctx.canonCodeRoot);
          uncertainReadTargets ||= resolved.uncertain;
          paths.push(...resolved.paths);
        }
      } else {
        if (seg.special?.uncertainRead) uncertainReadTargets = true;
        let skippedExpression = false;
        let pathCount = 0;
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i]!;
          if (bin === "find" && (arg === "(" || arg === ")" || arg === "!")) {
            continue;
          }
          if (arg.startsWith("-")) {
            if (bin === "tree" && arg === "-o") {
              i += 1;
              continue;
            }
            if (bin === "find" && (arg === "-fprint" || arg === "-fprint0" || arg === "-fls")) {
              i += 1;
              continue;
            }
            if (bin === "find" && arg === "-fprintf") {
              i += 2;
              continue;
            }
            if (bin === "find" && FIND_READONLY_VALUE_PREDICATES.has(arg)) {
              const val = args[++i];
              if (!val || /[$`]/.test(val)) uncertainReadTargets = true;
              continue;
            }
            if (/[$`]/.test(arg) || arg.includes("=")) uncertainReadTargets = true;
            continue;
          }
          if (["sed", "awk", "jq", "fd"].includes(bin) && !skippedExpression) {
            skippedExpression = true;
            const fileExpression = args.includes("-f") || args.includes("--file");
            if (!fileExpression && (bin === "fd" || (!arg.includes("/") && !arg.startsWith("~") &&
                !fs.existsSync(path.resolve(seg.segCwd, arg))))) {
              if (bin === "awk" && (/\bsystem\s*\(|\bgetline\b|[>|]/.test(arg) || /`/.test(arg))) {
                uncertainReadTargets = true;
              } else if (/`/.test(arg)) {
                uncertainReadTargets = true;
              }
              continue;
            }
          }
          const resolved = resolveSafeReadTarget(arg, seg.segCwd, allowedReadRoots, ctx.canonCodeRoot);
          uncertainReadTargets ||= resolved.uncertain;
          paths.push(...resolved.paths);
          pathCount++;
        }
        const findStart = args.find((arg) => !["-H", "-L", "-P"].includes(arg));
        const findUsesCwd = bin === "find" && (!findStart || findStart.startsWith("-") || ["(", "!"].includes(findStart));
        if (findUsesCwd || (pathCount === 0 && ["ls", "tree", "fd"].includes(bin))) paths.push(seg.segCwd);
      }
      for (const target of seg.writeTargets) paths.push(canonicalizeTargetPath(target, seg.segCwd));
    }

    // --- Priority 1: L2 Auto-Deny（最高优先级，不可被 allow_for_run / allow_all_for_run 绕过） ---
    for (const canon of paths) {
      if (isSensitiveCredentialPath(canon)) {
        return denyL2(
          "deny:sensitive_credential_path",
          `禁止 Agent 访问宿主高敏感凭据路径：${canon}`,
        );
      }
    }
    if (command) {
      for (const seg of parsedSegments) {
        if (isSovereignSegment(seg.tokens)) {
          return denyL2(
            "deny:sovereign_command",
            "禁止 Agent 执行越权命令（如 git push 或替人类批准/验收）",
          );
        }
      }
    }

    if (ctx.permissionPolicy === "read_only") {
      if (req.kind === "file_write") {
        return denyL2("deny:read_only", "只读模式禁止修改文件");
      }
      if (req.kind === "command") {
        const allStrictReadOnly =
          Boolean(command) &&
          parsedSegments.length > 0 &&
          !hasDownloadPipeExec(command) &&
          commandWritePaths.size === 0 &&
          !uncertainReadTargets &&
          parsedSegments.every((seg) => isStrictReadOnlyCommandSegment(seg.tokens, seg, seg.writeTargets));
        if (!allStrictReadOnly) {
          return denyL2("deny:read_only", "只读模式禁止修改文件或执行非只读命令");
        }
        const outsidePath = paths.find((canon) => !allowedReadRoots.some((root) => isCanonPathWithin(canon, root)));
        if (outsidePath) {
          return denyL2("deny:read_only", `只读模式禁止访问允许范围之外的路径：${outsidePath}`);
        }
      } else if (!isReadOnlyOtherTool(req)) {
        return denyL2("deny:read_only", "只读模式禁止修改文件或执行非只读操作");
      }
    }

    if (ctx.permissionPolicy === "active_review") {
      if (req.kind === "file_write") {
        const allInScreenshot =
          Boolean(ctx.canonScreenshotOutDir) &&
          paths.length > 0 &&
          paths.every((p) => {
            const canon = canonicalizeTargetPath(p, ctx.canonCodeRoot);
            return (
              !isGitMetadataPath(canon, [ctx.canonCodeRoot, ctx.canonRoot]) &&
              isPathWithin(canon, ctx.canonScreenshotOutDir!, ctx.canonCodeRoot)
            );
          });
        if (!allInScreenshot) {
          return denyL2("deny:active_review_source_write", "Active Reviewer 禁止修改仓库源码");
        }
      } else if (req.kind === "command") {
        for (const seg of parsedSegments) {
          if (isActiveReviewMutatingSegment(seg.raw, seg.tokens, seg.writeTargets, ctx, executionCwd, seg)) {
            return denyL2("deny:active_review_mutating_cmd", "Active Reviewer 禁止执行修改仓库源码的命令");
          }
        }
      }
    }

    // --- Priority 2: 高危 / 越界规则分类（先于普通 L1 检查） ---
    const risks: HighRiskClassification[] = [];
    let highRisk: HighRiskClassification | null = null;

    if (req.kind === "command" && command) {
      if (hasDownloadPipeExec(command)) {
        highRisk = {
          ruleKey: "cmd:privilege_or_pipe_exec",
          riskLevel: "high",
          reason: "命中高危下载并直接通过管道执行脚本的命令",
        };
      }
      if (highRisk) risks.push(highRisk);
      for (const seg of parsedSegments) {
        const classified = classifyHighRiskSegment(seg.tokens, seg.writeTargets, ctx);
        if (classified) risks.push(classified);
      }
    }

    const allowedWriteRoots = ctx.allowedWriteRoots;
    const repoRoots = [ctx.canonCodeRoot, ctx.canonRoot];
    for (const canon of paths) {
      const writing = req.kind === "file_write" || commandWritePaths.has(canon);
      const allowedRoots = writing ? allowedWriteRoots : allowedReadRoots;
      if (writing && isGitMetadataPath(canon, repoRoots)) {
        risks.push({ ruleKey: "write:git_metadata", riskLevel: "high", reason: "禁止直接篡改 Git 版本库元数据（.git 目录）" });
      } else if (!allowedRoots.some((root) => isCanonPathWithin(canon, root))) {
        const inRepo = repoRoots.some((root) => isCanonPathWithin(canon, root));
        risks.push(writing && ctx.action === "design" && inRepo
          ? { ruleKey: "write:design_outside_item", riskLevel: "medium", reason: "设计阶段试图修改当前需求目录之外的仓库源码" }
          : { ruleKey: `${writing ? "write" : "read"}:outside:${computeOutsideDirHint(canon)}`,
              riskLevel: "high", reason: `试图访问当前允许范围之外的路径：${canon}` });
      }
    }

    if (risks.length > 0) {
      for (const seg of parsedSegments) {
        if (!classifyHighRiskSegment(seg.tokens, seg.writeTargets, ctx) &&
            !isSafeCommandSegment(seg.raw, seg.tokens, ctx, seg)) {
          risks.push({ ruleKey: `cmd:unknown:${seg.raw}`, riskLevel: "medium", reason: "复合命令包含未知操作" });
        }
      }
    }
    const allowedForRun = this.allowedRulesByRun.get(runId);
    if (parsedSegments.some((seg) => seg.hasUncertainWrite)) risks.push({
      ruleKey: `write:uncertain:${command}`,
      riskLevel: "high",
      reason: "无法可靠确定命令的写入目标路径",
    });
    if (uncertainReadTargets) risks.push({
      ruleKey: `read:uncertain:${command}`,
      riskLevel: "medium",
      reason: "无法可靠确定读取命令的完整目标范围",
    });
    highRisk = risks[0] ?? null;
    if (highRisk) {
      const isRunTrusted = this.trustedRunIds.has(runId);
      const isHardBlockEvenWhenTrusted =
        highRisk.ruleKey === "cmd:privilege_or_pipe_exec" ||
        highRisk.ruleKey === "cmd:git_dir_tamper" ||
        highRisk.ruleKey === "write:git_metadata";
      if ((isRunTrusted && !isHardBlockEvenWhenTrusted) || risks.every((risk) => allowedForRun?.has(risk.ruleKey))) {
        return Promise.resolve({
          allowed: true,
          tier: "L1",
          resolution: "approved_for_run",
          ruleKey: highRisk.ruleKey,
        });
      }
      if (ctx.effectiveAutonomyMode === "full_auto") {
        const combinedReason = [...new Set(risks.map((risk) => risk.reason))].join("；");
        return denyL2(highRisk.ruleKey, `全托管模式（不阻塞人工）已自动拒绝高危/越界操作：${combinedReason}`);
      }
      return this.enqueuePendingApproval(ctx, req, {
        ruleKeys: [...new Set(risks.map((risk) => risk.ruleKey))],
        ruleKey: highRisk.ruleKey,
        riskLevel: highRisk.riskLevel,
        reason: [...new Set(risks.map((risk) => risk.reason))].join("；"),
        command: command || undefined,
        paths: paths.length > 0 ? paths : undefined,
        summary: summaryText,
      });
    }

    // --- Priority 3: L1 Auto-Allow（常规零打扰放行） ---
    if (req.kind === "other" && isReadOnlyOtherTool(req)) {
      return Promise.resolve({
        allowed: true,
        tier: "L1",
        resolution: "auto_allowed",
        ruleKey: "allow:readonly_tool",
      });
    }

    if (req.kind === "file_write" && paths.length > 0) {
      const allowedWriteRoots = getAllowedWriteRoots(ctx);
      const allSafe = paths.every((p) => {
        const canon = canonicalizeTargetPath(p, ctx.canonCodeRoot);
        return (
          !isGitMetadataPath(canon, [ctx.canonCodeRoot, ctx.canonRoot]) &&
          allowedWriteRoots.some((r) => isPathWithin(canon, r, ctx.canonCodeRoot))
        );
      });
      if (allSafe) {
        return Promise.resolve({
          allowed: true,
          tier: "L1",
          resolution: "auto_allowed",
          ruleKey: "allow:scoped_write",
        });
      }
    }

    if (req.kind === "command" && command && parsedSegments.length > 0) {
      const noUnsafeFlags = parsedSegments.every(
        (seg) => !seg.hasUnsafeOption && !seg.hasUncertainWrite && !seg.hasMutatingFlag,
      );
      const unwrappedCommand = unwrapSingleShellWrapper(command);
      const wholeExactMatched =
        noUnsafeFlags &&
        (matchesAllowedVerificationCommand(command, ctx.normalizedAllowedCommands, { exactOnly: true }) ||
          (unwrappedCommand !== null &&
            matchesAllowedVerificationCommand(unwrappedCommand, ctx.normalizedAllowedCommands, { exactOnly: true })));
      const allSegmentsSafe =
        wholeExactMatched ||
        parsedSegments.every((seg) => isSafeCommandSegment(seg.raw, seg.tokens, ctx, seg));
      if (allSegmentsSafe) {
        return Promise.resolve({
          allowed: true,
          tier: "L1",
          resolution: "auto_allowed",
          ruleKey: "allow:safe_command",
        });
      }
    }

    const { ruleKeys: allFallbackRuleKeys, unknownBins } = computeFallbackRuleKeys(req, parsedSegments, ctx);
    if (this.trustedRunIds.has(runId) || allFallbackRuleKeys.every((key) => allowedForRun?.has(key))) {
      return Promise.resolve({
        allowed: true,
        tier: "L1",
        resolution: "approved_for_run",
        ruleKey: allFallbackRuleKeys[0]!,
      });
    }
    const pendingRuleKeys = allFallbackRuleKeys.filter((key) => !allowedForRun?.has(key));
    const fallbackRuleKey = pendingRuleKeys[0] ?? allFallbackRuleKeys[0]!;
    const pendingUnknownBins = unknownBins.filter((bin) => !allowedForRun?.has(`cmd:${bin}`));

    // --- Priority 4: 兜底 L3 Ask-Human ---
    const fallbackReason =
      req.kind === "command"
        ? pendingUnknownBins.length > 0
          ? `未命中自动放行白名单的命令（${pendingUnknownBins.join("、")}），需人类确认是否执行`
          : "未命中自动放行白名单的命令，需人类确认是否执行"
        : req.kind === "file_write"
          ? "未携带明确目标路径的文件写操作，需人类确认"
          : `需人类确认执行工具操作：${toolName}`;

    if (ctx.effectiveAutonomyMode === "full_auto") {
      return denyL2(fallbackRuleKey, `全托管模式（不阻塞人工）已自动拒绝未放行操作：${fallbackReason}`);
    }

    return this.enqueuePendingApproval(ctx, req, {
      ruleKeys: pendingRuleKeys.length > 0 ? pendingRuleKeys : allFallbackRuleKeys,
      ruleKey: fallbackRuleKey,
      riskLevel: "medium",
      reason: fallbackReason,
      command: command || undefined,
      paths: paths.length > 0 ? paths : undefined,
      summary: summaryText,
    });
  }

  private enqueuePendingApproval(
    ctx: NormalizedRunContext,
    req: ApprovalRequestInput,
    meta: {
      ruleKeys?: string[];
      ruleKey: string;
      riskLevel: ApprovalRiskLevel;
      reason: string;
      command?: string;
      paths?: string[];
      summary: string;
    },
  ): Promise<ApprovalEvaluationResult> {
    const requestedAt = Date.now();
    const approvalId = `APR-${requestedAt}-${randomUUID().slice(0, 6)}`;
    const toolName = sanitizeOutput((req.toolName || req.title || "tool").trim(), 120).text || "tool";
    const title = sanitizeOutput((req.title || toolName).trim(), 180).text || toolName;
    const item: PendingApprovalItem = {
      approvalId,
      runId: ctx.runId,
      root: ctx.root,
      requirementId: ctx.requirementId,
      ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      action: ctx.action,
      harness: ctx.harness,
      kind: req.kind,
      riskLevel: meta.riskLevel,
      toolName,
      title,
      summary: meta.summary,
      ruleKey: meta.ruleKey,
      ...(meta.command ? { command: sanitizeOutput(meta.command, 1000).text } : {}),
      ...(meta.paths && meta.paths.length > 0
        ? { paths: meta.paths.slice(0, MAX_PENDING_PATHS).map((p) => sanitizeOutput(p, 400).text) }
        : {}),
      reason: sanitizeOutput(meta.reason, 400).text,
      requestedAt,
    };

    return new Promise<ApprovalEvaluationResult>((resolve) => {
      const entry: PendingEntry = {
        item,
        resolve,
        settled: false,
        ruleKeys: meta.ruleKeys ?? [meta.ruleKey],
      };
      this.pendingById.set(approvalId, entry);
      let runSet = this.pendingIdsByRun.get(ctx.runId);
      const prevCount = runSet?.size ?? 0;
      if (!runSet) {
        runSet = new Set();
        this.pendingIdsByRun.set(ctx.runId, runSet);
      }
      runSet.add(approvalId);
      const nextCount = runSet.size;
      if (nextCount !== prevCount) {
        this.hooks.onPendingCountChanged?.(ctx.runId, nextCount, prevCount);
      }
      this.hooks.onRequested?.(item, nextCount);
    });
  }

  resolveApproval(input: ResolveApprovalInput): ApprovalResolvedPayload {
    const { runId, approvalId, decision } = input;
    if (decision !== "allow_once" && decision !== "allow_for_run" && decision !== "allow_all_for_run" && decision !== "deny") {
      throw new WorkbenchError("invalid_input", "审批决策必须是 allow_once、allow_for_run、allow_all_for_run 或 deny");
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : undefined;
    if (reason !== undefined && reason.length > 0 && !isSafeText(reason, 500)) {
      throw new WorkbenchError("invalid_input", "审批理由包含非法字符或超过 500 字符上限");
    }
    const targetRoot = input.root ? canonicalRoot(input.root) : undefined;

    const entry = this.pendingById.get(approvalId);
    if (!entry) {
      const recent = this.recentlyResolvedIds.get(approvalId);
      if (recent && (!runId || recent.runId === runId) && (!targetRoot || recent.root === targetRoot)) {
        throw new WorkbenchError("revision_conflict", "该审批请求已处理", {
          reason: "already_resolved",
          messageKey: "approval.errAlreadyResolved",
          approvalId,
          runId,
        });
      }
      throw new WorkbenchError("not_found", `未找到待处理的审批请求: ${approvalId}`, {
        approvalId,
        runId,
      });
    }

    if (entry.item.runId !== runId || (targetRoot && entry.item.root !== targetRoot)) {
      throw new WorkbenchError("not_found", `未找到属于当前运行的审批请求: ${approvalId}`, {
        approvalId,
        runId,
      });
    }

    if (entry.settled) {
      throw new WorkbenchError("revision_conflict", "该审批请求已处理", {
        reason: "already_resolved",
        messageKey: "approval.errAlreadyResolved",
        approvalId,
        runId,
      });
    }

    const runSet = this.pendingIdsByRun.get(runId);
    const prevCount = runSet?.size ?? 0;
    const resolvedAt = Date.now();
    const primaryResolution: ApprovalResolutionStatus =
      decision === "allow_once"
        ? "approved_once"
        : decision === "allow_for_run" || decision === "allow_all_for_run"
          ? "approved_for_run"
          : "denied";

    const settledEntries: Array<{ entry: PendingEntry; resolution: ApprovalResolutionStatus }> = [];

    entry.settled = true;
    this.pendingById.delete(approvalId);
    runSet?.delete(approvalId);
    this.recordResolved(approvalId, { runId, root: entry.item.root, resolution: primaryResolution });
    settledEntries.push({ entry, resolution: primaryResolution });

    if (decision === "allow_all_for_run") {
      this.trustedRunIds.add(runId);
      // 联动结算同运行中非硬红线的待审批卡片
      if (runSet) {
        for (const siblingId of Array.from(runSet)) {
          const sibling = this.pendingById.get(siblingId);
          if (!sibling || sibling.settled) continue;
          const isHardBlock = sibling.ruleKeys.some(
            (k) => k === "cmd:privilege_or_pipe_exec" || k === "cmd:git_dir_tamper" || k === "write:git_metadata",
          );
          if (isHardBlock) continue;
          sibling.settled = true;
          this.pendingById.delete(siblingId);
          runSet.delete(siblingId);
          this.recordResolved(siblingId, {
            runId,
            root: sibling.item.root,
            resolution: "approved_for_run",
          });
          settledEntries.push({ entry: sibling, resolution: "approved_for_run" });
        }
      }
    } else if (decision === "allow_for_run") {
      let ruleSet = this.allowedRulesByRun.get(runId);
      if (!ruleSet) {
        ruleSet = new Set();
        this.allowedRulesByRun.set(runId, ruleSet);
      }
      for (const key of entry.ruleKeys) ruleSet.add(key);

      // 仅当完整风险集合均已获准，才联动结算同一运行的并发请求。
      if (runSet) {
        for (const siblingId of Array.from(runSet)) {
          const sibling = this.pendingById.get(siblingId);
          if (!sibling || sibling.settled) continue;
          if (!sibling.ruleKeys.every((key) => ruleSet!.has(key))) continue;
          sibling.settled = true;
          this.pendingById.delete(siblingId);
          runSet.delete(siblingId);
          this.recordResolved(siblingId, {
            runId,
            root: sibling.item.root,
            resolution: "approved_for_run",
          });
          settledEntries.push({ entry: sibling, resolution: "approved_for_run" });
        }
      }
    }

    const nextCount = runSet?.size ?? 0;
    if (runSet && nextCount === 0) {
      this.pendingIdsByRun.delete(runId);
    }

    if (nextCount !== prevCount) {
      this.hooks.onPendingCountChanged?.(runId, nextCount, prevCount);
    }

    let primaryPayload!: ApprovalResolvedPayload;
    const resolvedApprovalIds = settledEntries.map((s) => s.entry.item.approvalId);
    for (let i = 0; i < settledEntries.length; i += 1) {
      const { entry: target, resolution } = settledEntries[i]!;
      const payload: ApprovalResolvedPayload = {
        approvalId: target.item.approvalId,
        runId: target.item.runId,
        root: target.item.root,
        requirementId: target.item.requirementId,
        ...(target.item.threadId ? { threadId: target.item.threadId } : {}),
        resolution,
        source: "human",
        decision,
        ruleKey: target.item.ruleKey,
        ...(reason ? { reason } : {}),
        waitingApprovalCount: nextCount,
        resolvedAt,
        ...(i === 0 ? { resolvedApprovalIds } : {}),
      };
      if (i === 0) primaryPayload = payload;
      this.hooks.onResolved?.(payload);
      target.resolve({
        allowed: decision !== "deny",
        tier: "L3",
        resolution,
        approvalId: target.item.approvalId,
        ruleKey: target.item.ruleKey,
        ...(reason ? { reason } : {}),
      });
    }

    return primaryPayload;
  }

  clearRun(runId: string, reason = "任务已结束"): number {
    this.runContexts.delete(runId);
    this.allowedRulesByRun.delete(runId);
    this.trustedRunIds.delete(runId);
    const runSet = this.pendingIdsByRun.get(runId);
    if (!runSet || runSet.size === 0) {
      this.pendingIdsByRun.delete(runId);
      return 0;
    }

    const prevCount = runSet.size;
    const ids = Array.from(runSet);
    this.pendingIdsByRun.delete(runId);
    const resolvedAt = Date.now();
    const toCancel: PendingEntry[] = [];

    for (const approvalId of ids) {
      const entry = this.pendingById.get(approvalId);
      if (!entry || entry.settled) continue;
      entry.settled = true;
      this.pendingById.delete(approvalId);
      this.recordResolved(approvalId, {
        runId,
        root: entry.item.root,
        resolution: "cancelled",
      });
      toCancel.push(entry);
    }

    for (const entry of toCancel) {
      const payload: ApprovalResolvedPayload = {
        approvalId: entry.item.approvalId,
        runId: entry.item.runId,
        root: entry.item.root,
        requirementId: entry.item.requirementId,
        ...(entry.item.threadId ? { threadId: entry.item.threadId } : {}),
        resolution: "cancelled",
        source: "run_cleanup",
        ruleKey: entry.item.ruleKey,
        reason,
        waitingApprovalCount: 0,
        resolvedAt,
      };
      this.hooks.onResolved?.(payload);
      entry.resolve({
        allowed: false,
        tier: "L3",
        resolution: "cancelled",
        approvalId: entry.item.approvalId,
        ruleKey: entry.item.ruleKey,
        reason,
      });
    }

    if (prevCount > 0) {
      this.hooks.onPendingCountChanged?.(runId, 0, prevCount);
    }
    return toCancel.length;
  }

  clearAll(reason = "工作台服务已停止"): void {
    const runIds = new Set<string>([
      ...this.runContexts.keys(),
      ...this.pendingIdsByRun.keys(),
      ...this.allowedRulesByRun.keys(),
    ]);
    for (const runId of runIds) {
      this.clearRun(runId, reason);
    }
  }
}
