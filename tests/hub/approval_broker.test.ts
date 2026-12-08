import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TaskPermissionMode } from "../../src/core/types.ts";
import { ApprovalBroker } from "../../src/hub/approval_broker.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import type { RunPermissionPolicy } from "../../src/hub/drivers/types.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(policy: RunPermissionPolicy, mode: TaskPermissionMode, osSandboxActive = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-broker-"));
  dirs.push(root);
  const requested: string[] = [];
  const broker = new ApprovalBroker({ onRequested: (item) => requested.push(item.approvalId) });
  broker.registerRun({
    runId: "r1",
    root,
    codeRoot: root,
    taskId: "task-1",
    action: policy === "active_review" ? "review" : policy === "read_only" ? "plan" : "turn",
    permissionPolicy: policy,
    permissionMode: mode,
    harness: "qodercn",
    osSandboxActive,
  });
  return { broker, root, requested };
}

// Commands from real task logs that the old shell parser falsely flagged.
const FORMER_FALSE_POSITIVES = [
  'cd "$PWD" && timeout 300 bun test tests/web/workbench_browser.test.ts 2>&1 | tail -160',
  "for i in 1 2 3; do bun test tests/core/task_engine.test.ts; done",
  "(ls ~/.cache/puppeteer 2>/dev/null; which chromium)",
  "bun run test > /tmp/wb_test_full.log 2>&1",
];

describe("ApprovalBroker (native router)", () => {
  test("full_access never blocks or silently denies", async () => {
    const { broker, requested } = setup("write", "full_access", false);
    for (const command of FORMER_FALSE_POSITIVES) {
      const res = await broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "Bash", command });
      expect(res.allowed).toBe(true);
    }
    expect(requested).toHaveLength(0);
  });

  test("forwards native requests to the UI and allow_for_run matches the complete command", async () => {
    const { broker, requested } = setup("write", "supervised");
    const first = broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "Bash", command: "git status" });
    expect(requested).toHaveLength(1);
    broker.resolveApproval({ runId: "r1", approvalId: requested[0]!, decision: "allow_for_run" });
    expect((await first).decision).toBe("allow_for_run");
    const second = await broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "Bash", command: "git status" });
    expect(second.allowed).toBe(true);
    expect(requested).toHaveLength(1);
  });

  test("run grants ask again when command or edit scope expands", async () => {
    const { broker, requested } = setup("write", "supervised");
    for (const request of [
      { kind: "command" as const, command: "git status" },
      { kind: "file_write" as const, paths: ["a.ts"] },
    ]) {
      const first = broker.evaluate("r1", { protocol: "acp", toolName: "tool", ...request });
      broker.resolveApproval({ runId: "r1", approvalId: requested.at(-1)!, decision: "allow_for_run" });
      await first;
      const expanded = broker.evaluate("r1", { protocol: "acp", toolName: "tool", ...request,
        ...(request.kind === "command" ? { command: "git status && touch /etc/x" } : { paths: ["a.ts", "/etc/x"] }) });
      broker.resolveApproval({ runId: "r1", approvalId: requested.at(-1)!, decision: "deny" });
      expect((await expanded).allowed).toBe(false);
    }
    expect(requested).toHaveLength(4);
  });

  test("Plan Codex escalation and push are denied even with full access", async () => {
    const plan = setup("read_only", "full_access");
    expect((await plan.broker.evaluate("r1", { protocol: "codex", kind: "command", toolName: "exec", command: "touch src/a" })).allowed).toBe(false);
    const write = setup("write", "full_access");
    expect((await write.broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "exec", command: "git push --no-verify origin HEAD" })).allowed).toBe(false);
  });

  test("allow_all_for_run trusts the rest of the run", async () => {
    const { broker, requested } = setup("write", "sandbox_auto");
    const first = broker.evaluate("r1", { protocol: "codex", kind: "command", toolName: "exec", command: "curl https://x" });
    broker.resolveApproval({ runId: "r1", approvalId: requested[0]!, decision: "allow_all_for_run" });
    expect((await first).allowed).toBe(true);
    const next = await broker.evaluate("r1", { protocol: "codex", kind: "file_write", toolName: "edit", paths: ["/etc/x"] });
    expect(next.allowed).toBe(true);
    expect(requested).toHaveLength(1);
  });

  test("review never writes and never hangs", async () => {
    const { broker, requested } = setup("active_review", "supervised");
    const write = await broker.evaluate("r1", { protocol: "acp", kind: "file_write", toolName: "edit", paths: ["a.ts"] });
    expect(write.allowed).toBe(false);
    const cmd = await broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "Bash", command: "bun test" });
    expect(cmd.allowed).toBe(true);
    expect(requested).toHaveLength(0);
  });

  test("plan mode only writes inside its task directory", async () => {
    const { broker, root } = setup("read_only", "sandbox_auto");
    const planFile = path.join(root, ".workbench", "tasks", "task-1", "plan.md");
    expect((await broker.evaluate("r1", { protocol: "acp", kind: "file_write", toolName: "w", paths: [planFile] })).allowed).toBe(true);
    expect((await broker.evaluate("r1", { protocol: "acp", kind: "file_write", toolName: "w", paths: ["src/a.ts"] })).allowed).toBe(false);
  });

  test("native Codex Review refuses escalation even without the outer sandbox", async () => {
    const { broker, requested } = setup("active_review", "full_access", true);
    const result = await broker.evaluate("r1", {
      protocol: "codex", kind: "command", toolName: "exec", command: "touch src/a.ts",
    });
    expect(result.allowed).toBe(false);
    expect(requested).toHaveLength(0);
    expect(resolveCodexNativePolicies("active_review", "full_access", "/w")).toMatchObject({
      sandbox: "read-only", approvalPolicy: "never",
    });
  });

  test("clearRun cancels pending approvals", async () => {
    const { broker } = setup("write", "supervised");
    const pending = broker.evaluate("r1", { protocol: "acp", kind: "command", toolName: "Bash", command: "ls" });
    broker.clearRun("r1");
    expect((await pending).resolution).toBe("cancelled");
  });
});

describe("native permission mapping", () => {
  test("Codex policies follow the task permission mode", () => {
    expect(resolveCodexNativePolicies("write", "sandbox_auto", "/w")).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "on-request" });
    expect(resolveCodexNativePolicies("write", "supervised", "/w")).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "untrusted" });
    expect(resolveCodexNativePolicies("write", "full_access", "/w")).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
    expect(resolveCodexNativePolicies("active_review", "full_access", "/w")).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
  });

  test("ACP modes prefer bypass inside an OS sandbox and the native classifier otherwise", () => {
    expect(resolveAcpNativeModeCandidates("write", "sandbox_auto", true)[0]).toBe("yolo");
    expect(resolveAcpNativeModeCandidates("write", "sandbox_auto", false)[0]).toBe("auto");
    expect(resolveAcpNativeModeCandidates("write", "supervised", true)[0]).toBe("default");
    expect(resolveAcpNativeModeCandidates("read_only", "full_access", true)[0]).toBe("plan");
  });
});
