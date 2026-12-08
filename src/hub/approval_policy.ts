import * as fs from "node:fs";
import * as path from "node:path";
import type { ApprovalKind } from "../core/types.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  command?: string;
  paths?: string[];
  cwd?: string;
}

export type RunApprovalHandler = (request: ApprovalRequestInput) => boolean;

function canonicalizePath(target: string, cwd: string): string {
  let current = path.resolve(cwd, target);
  const suffix: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...suffix);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(cwd, target);
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Answers native prompts without waiting for the user. OS isolation remains the read-only boundary. */
export function createRunApprovalPolicy(
  policy: RunPermissionPolicy,
  codeRoot: string,
  taskDir: string,
  osSandboxActive: boolean,
): RunApprovalHandler {
  const planRoot = policy === "read_only" ? canonicalizePath(taskDir, codeRoot) : null;
  return (req) => {
    // Push is a human delivery operation. This guards native prompts, not arbitrary shell code.
    if (req.kind === "command" && /\bgit\s+(?:[^;&|]*?\s)?push\b/.test(req.command ?? "")) return false;
    if (policy === "write") return true;

    if (req.kind !== "file_write") {
      // A Codex command approval can leave its native sandbox.
      return req.protocol === "acp" && osSandboxActive;
    }
    if (planRoot === null || !req.paths?.length) return false;
    const cwd = req.cwd?.trim() ? path.resolve(codeRoot, req.cwd.trim()) : codeRoot;
    return req.paths.every((file) => {
      const relative = path.relative(planRoot, canonicalizePath(file, cwd));
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
  };
}
