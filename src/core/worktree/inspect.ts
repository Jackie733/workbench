import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { canonicalRoot } from "../fs.ts";
import { assertRequirementId } from "../validate.ts";
import { listDirtyPathsExcludingNodeModules, registeredSandbox } from "./shared.ts";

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
