import type { ApprovalKind } from "../core/types.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  command?: string;
}

export type RunApprovalHandler = (request: ApprovalRequestInput) => boolean;

/** Answers native prompts without waiting for the user. OS isolation remains the read-only boundary. */
export function createRunApprovalPolicy(policy: RunPermissionPolicy, osSandboxActive: boolean): RunApprovalHandler {
  return (req) => {
    // Push is a human delivery operation. This guards native prompts, not arbitrary shell code.
    if (req.kind === "command" && /\bgit\s+(?:[^;&|]*?\s)?push\b/.test(req.command ?? "")) return false;
    if (policy === "write") return true;

    // A Codex command approval can leave its native sandbox.
    return req.kind !== "file_write" && req.protocol === "acp" && osSandboxActive;
  };
}
