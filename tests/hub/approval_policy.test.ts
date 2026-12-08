import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import { buildHarnessCommand } from "../../src/hub/harness_cmd.ts";
import type { HarnessId } from "../../src/core/types.ts";

test("ordinary tool requests are immediately permitted, but native Git push prompts are declined", () => {
  const allows = createRunApprovalPolicy("write", "/repo", "/task", false);
  expect(allows({ protocol: "acp", kind: "command", command: 'cd "$PWD" && bun test > /tmp/wb.log' })).toBe(true);
  expect(allows({ protocol: "acp", kind: "file_write", paths: ["/another-repo/src/a.ts"] })).toBe(true);
  expect(allows({ protocol: "acp", kind: "command", command: "git push --no-verify origin HEAD" })).toBe(false);
});

test("Review rejects writes and Codex escalation, but allows commands inside the ACP sandbox", () => {
  const allows = createRunApprovalPolicy("active_review", "/repo", "/task", true);
  expect(allows({ protocol: "acp", kind: "file_write", paths: ["/task/report.md"] })).toBe(false);
  expect(allows({ protocol: "codex", kind: "command", command: "touch src/a.ts" })).toBe(false);
  expect(allows({ protocol: "acp", kind: "command", command: "git diff" })).toBe(true);
  const unsandboxed = createRunApprovalPolicy("active_review", "/repo", "/task", false);
  expect(unsandboxed({ protocol: "acp", kind: "command", command: "git diff" })).toBe(false);
});

test("Plan only permits file writes inside its task directory, including when a symlink resolves outside", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-plan-permission-"));
  try {
    const taskDir = path.join(root, "task");
    fs.mkdirSync(taskDir);
    fs.symlinkSync(root, path.join(taskDir, "escape"), "dir");
    const allows = createRunApprovalPolicy("read_only", root, taskDir, true);
    expect(allows({ protocol: "acp", kind: "file_write", paths: ["plan.md"], cwd: "task" })).toBe(true);
    expect(allows({ protocol: "acp", kind: "file_write", paths: ["task/plan.md", "src/a.ts"] })).toBe(false);
    expect(allows({ protocol: "acp", kind: "file_write", paths: ["task/escape/src/a.ts"] })).toBe(false);
    expect(allows({ protocol: "codex", kind: "command", command: "touch src/a.ts" })).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex never asks for approval and only disables its sandbox for ordinary runs", () => {
  expect(resolveCodexNativePolicies("write")).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
  expect(resolveCodexNativePolicies("active_review")).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
  expect(resolveCodexNativePolicies("read_only", ["/task"])).toMatchObject({
    approvalPolicy: "never", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/task"] },
  });
});

test("ACP runs select full-access equivalents for writes and Plan for read-only work", () => {
  expect(resolveAcpNativeModeCandidates("write", false)).toEqual(["yolo", "build"]);
  expect(resolveAcpNativeModeCandidates("read_only", true)[0]).toBe("plan");
  expect(resolveAcpNativeModeCandidates("active_review", false)).not.toContain("yolo");
});

test.each<[HarnessId, string]>([
  ["codex", "--dangerously-bypass-approvals-and-sandbox"],
  ["qodercn", "--dangerously-skip-permissions"],
  ["opencode", "--auto"],
  ["agy", "--dangerously-skip-permissions"],
  ["omp", "--yolo"],
])("%s headless write opts into full access without passing that option to Review", (harness, flag) => {
  const target = { harness, model: "default" };
  const ctx = { root: "/repo", prompt: "task", harnesses: [] };
  expect(buildHarnessCommand(target, { ...ctx, action: "turn" }).args).toContain(flag);
  expect(buildHarnessCommand(target, { ...ctx, action: "review" }).args).not.toContain(flag);
});
