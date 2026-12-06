import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DriverSpawn } from "./drivers/types.ts";

const PUSH_BLOCK_PREFIXES = ["https://", "http://", "ssh://", "git@", "git://"] as const;
const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";

/**
 * Ensures localhost addresses bypass any inherited HTTP_PROXY so local bridges
 * (Codex PreToolUse hook, preview servers, Active Reviewer curl) never route via proxy.
 */
export function buildLocalNoProxyEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const existing = (baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? "").trim();
  const entries = existing ? existing.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!entries.includes(host)) entries.push(host);
  }
  const value = entries.join(",");
  return { NO_PROXY: value, no_proxy: value };
}

/**
 * Layer 2 physical Git push guard: injects GIT_CONFIG_COUNT entries so any agent subprocess
 * (Headless CLI, ACP, or RPC) physically cannot `git push` to remote URLs, without touching
 * `.git/hooks` or interfering with local commits / diffs / fetches.
 */
export function buildAgentGitGuardEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const existingCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "0", 10);
  const startIdx = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
  const out: Record<string, string> = {
    ...buildLocalNoProxyEnv(baseEnv),
  };
  let idx = startIdx;
  for (const prefix of PUSH_BLOCK_PREFIXES) {
    out[`GIT_CONFIG_KEY_${idx}`] = "url.disabled://workbench-push-blocked/.pushInsteadOf";
    out[`GIT_CONFIG_VALUE_${idx}`] = prefix;
    idx += 1;
  }
  out.GIT_CONFIG_COUNT = String(idx);
  return out;
}

function escapeSeatbeltString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function resolveRealOrAbs(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function isMacOsSandboxAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  if (process.env.WORKBENCH_DISABLE_OS_SANDBOX === "1") return false;
  try {
    return fs.existsSync(SANDBOX_EXEC_BIN);
  } catch {
    return false;
  }
}

/**
 * Builds a minimal macOS Seatbelt profile for Layer 1 OS isolation:
 * - Denies reads of host secret directories (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.netrc).
 * - Denies filesystem writes outside explicit allowed roots (worktree, .workbench, tmp, harness caches).
 * - Leaves Mach ports / DNS / exec intact so Bun, Node, Git, and CLI auth sessions work reliably.
 */
export function buildMacOsSeatbeltProfile(opts: {
  readOnly: boolean;
  allowedWriteRoots: string[];
}): string {
  const home = resolveRealOrAbs(os.homedir());
  const tmpDir = resolveRealOrAbs(os.tmpdir());

  const denyReadPaths = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
  ];
  const denyReadLiterals = [path.join(home, ".netrc")];

  const harnessStateDirs = [
    path.join(home, ".codex"),
    path.join(home, ".qodercn"),
    path.join(home, ".qoder"),
    path.join(home, ".opencode"),
    path.join(home, ".config"),
    path.join(home, ".local", "share"),
    path.join(home, ".local", "state"),
    path.join(home, ".gemini"),
    path.join(home, ".claude"),
    path.join(home, ".bun"),
    path.join(home, ".cache"),
    path.join(home, "Library", "Caches"),
    path.join(home, "Library", "Application Support"),
  ];

  const writeRoots = new Set<string>([
    "/dev",
    "/tmp",
    "/private/tmp",
    tmpDir,
    ...harnessStateDirs.map(resolveRealOrAbs),
  ]);
  if (!opts.readOnly) {
    for (const root of opts.allowedWriteRoots) {
      if (root) writeRoots.add(resolveRealOrAbs(root));
    }
  } else {
    // Even in read-only mode, allow explicitly passed staging dirs (e.g., screenshotOutDir).
    for (const root of opts.allowedWriteRoots) {
      if (root) writeRoots.add(resolveRealOrAbs(root));
    }
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    ...denyReadPaths.map((p) => `(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`),
    ...denyReadLiterals.map((p) => `(deny file-read* (literal "${escapeSeatbeltString(p)}"))`),
    '(deny file-write* (subpath "/"))',
    ...Array.from(writeRoots).map((p) => `(allow file-write* (subpath "${escapeSeatbeltString(p)}"))`),
  ];
  return lines.join("\n");
}

/**
 * Wraps a DriverSpawn with macOS `sandbox-exec` when available.
 * Returns `{ spawn, wrapped: true }` if wrapped, otherwise `{ spawn, wrapped: false }`.
 */
export function wrapSpawnWithOsSandbox(
  spawn: DriverSpawn,
  opts: {
    readOnly: boolean;
    allowedWriteRoots: string[];
  },
): { spawn: DriverSpawn; wrapped: boolean } {
  if (!isMacOsSandboxAvailable()) {
    return { spawn, wrapped: false };
  }
  const profile = buildMacOsSeatbeltProfile(opts);
  return {
    wrapped: true,
    spawn: {
      command: SANDBOX_EXEC_BIN,
      args: ["-p", profile, spawn.command, ...spawn.args],
      displayCommand: spawn.displayCommand,
      stdioPipe: spawn.stdioPipe,
    },
  };
}
