import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveDesign,
  createRequirement,
  getRequirement,
  initProject,
  propose,
  recordReviewReport,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { parseReviewOutput } from "../../src/hub/post_run.ts";
import { buildExecutionPrompt, HubExecutor } from "../../src/hub/executor.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const leakedPidsToCleanup: number[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;
const origChromePath = process.env.WORKBENCH_CHROME_PATH;

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeTempHub(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-active-rev-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  process.env.WORKBENCH_CHROME_PATH = "/nonexistent-chrome-for-test";
}

function makeGitRepo(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-active-rev-${name}-`));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function harness(id: HarnessInfo["id"], executable: string): HarnessInfo {
  return {
    id,
    label: id,
    subscription: id,
    installed: true,
    executable,
    models: [],
    defaultModel: null,
    detectedAt: Date.now(),
  };
}

function waitForRun(executor: HubExecutor, runId: string): Promise<void> {
  return new Promise((resolve) => {
    const unsub = executor.subscribe((ev) => {
      if (ev.type === "agent.run.finished" && ev.runId === runId) {
        unsub();
        resolve();
      }
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (leakedPidsToCleanup.length > 0) {
    const pid = leakedPidsToCleanup.pop()!;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  if (origChromePath === undefined) delete process.env.WORKBENCH_CHROME_PATH;
  else process.env.WORKBENCH_CHROME_PATH = origChromePath;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WB-27 Active Reviewer", () => {
  test("review prompt enables self-contained active verification, screenshot staging, and verifiedChecks schema while preserving guards", async () => {
    makeTempHub();
    const repo = makeGitRepo("prompt");
    await initProject(repo, { name: "ActivePrompt", privacyMode: "local" });
    const req = await createRequirement(repo, { goal: "核验 Active Reviewer 提示词契约" });

    const zhPrompt = buildExecutionPrompt(
      req,
      "# handoff",
      { root: repo, requirementId: "REQ-001", action: "review" },
      { outputLanguage: "zh-CN" },
    );
    expect(zhPrompt).toContain("优先复用匹配证据");
    expect(zhPrompt).toContain("禁止在后台运行命令");
    expect(zhPrompt).toContain("Active Code Review");
    expect(zhPrompt).toContain("WORKBENCH_SCREENSHOT_OUT_DIR");
    expect(zhPrompt).toContain("verifiedChecks");

    const enPrompt = buildExecutionPrompt(
      req,
      "# handoff",
      { root: repo, requirementId: "REQ-001", action: "review" },
      { outputLanguage: "en" },
    );
    expect(enPrompt).toContain("WORKBENCH_SCREENSHOT_OUT_DIR");
    expect(enPrompt).toContain("verifiedChecks");
    expect(enPrompt).toContain("trap 'kill $PID 2>/dev/null || true' EXIT");
  });

  test("parseReviewOutput and recordReviewReport sanitize and persist verifiedChecks safely", async () => {
    makeTempHub();
    const repo = makeGitRepo("parse-persist");
    await initProject(repo, { name: "ParsePersist", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "持久化 verifiedChecks",
      criteria: [
        { id: "AC-1", description: "HTTP endpoint 200", required: true, command: "echo ok" },
        { id: "AC-2", description: "Visual polish", required: false, kind: "manual" },
      ],
    });

    const parsed = parseReviewOutput([
      "已完成主动实测与只读审查。",
      "```json",
      JSON.stringify({
        verdict: "pass",
        summary: "接口实测与代码检查均通过",
        findings: [],
        verifiedChecks: [
          { criterionId: "AC-1", status: "passed", method: "curl /api/health", evidence: "HTTP 200 OK" },
          { criterionId: "AC-2", status: "skip", method: "manual UI check", evidence: "Awaiting human review" },
          { criterionId: "bad id with spaces", status: "passed" },
          { criterionId: "AC-3", status: "unknown_status" },
        ],
      }),
      "```",
    ].join("\n"));

    expect(parsed).not.toBeNull();
    expect(parsed!.verdict).toBe("pass");
    expect(parsed!.verifiedChecks).toEqual([
      { criterionId: "AC-1", status: "passed", method: "curl /api/health", evidence: "HTTP 200 OK" },
      { criterionId: "AC-2", status: "skipped", method: "manual UI check", evidence: "Awaiting human review" },
    ]);

    const snap = await observeGitSnapshot(repo);
    const req = getRequirement(repo, "REQ-001");
    await recordReviewReport(repo, "REQ-001", {
      reviewerHarness: "codex",
      reviewerModel: "gpt-5.4",
      verdict: parsed!.verdict,
      summary: parsed!.summary,
      markdown: parsed!.markdown,
      verifiedChecks: parsed!.verifiedChecks,
      reviewedSpecHash: req.state.specHash,
      reviewedCodeSnapshotHash: snap!.fingerprint,
    });

    const reloaded = getRequirement(repo, "REQ-001", { currentCodeSnapshotHash: snap!.fingerprint });
    expect(reloaded.state.reviewReport?.verifiedChecks).toEqual([
      { criterionId: "AC-1", status: "passed", method: "curl /api/health", evidence: "HTTP 200 OK" },
      { criterionId: "AC-2", status: "skipped", method: "manual UI check", evidence: "Awaiting human review" },
    ]);
  });

  test("coding review reaps leaked process-group children, collects staged screenshots, and persists verifiedChecks", async () => {
    makeTempHub();
    const repo = makeGitRepo("reap-shots");
    await initProject(repo, {
      name: "ReapAndShots",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });
    await createRequirement(repo, {
      goal: "审查截图与子进程组清剿",
      criteria: [{ id: "AC-1", description: "Health check passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design\n\n## Human Summary\n- Ready\n" });
    await approveDesign(repo, "REQ-001");

    const pidFile = path.join(os.tmpdir(), `wb-leaked-pid-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const scriptFile = path.join(os.tmpdir(), `wb-review-mock-${Date.now()}.sh`);
    tempDirs.push(pidFile, scriptFile);

    const payloadJson = JSON.stringify({
      verdict: "pass",
      summary: "主动启动接口验证并通过",
      findings: [],
      verifiedChecks: [
        { criterionId: "AC-1", status: "passed", method: "ephemeral server check", evidence: "200 OK" },
      ],
    });
    fs.writeFileSync(
      scriptFile,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "sleep 60 </dev/null >/dev/null 2>&1 &",
        `echo $! > "${pidFile}"`,
        `mkdir -p "$WORKBENCH_SCREENSHOT_OUT_DIR"`,
        `printf '%s' "${TINY_PNG_BASE64}" | base64 -d > "$WORKBENCH_SCREENSHOT_OUT_DIR/active-review.png"`,
        "cat <<'EOF'",
        "Active review output",
        "```json",
        payloadJson,
        "```",
        "EOF",
      ].join("\n"),
      { mode: 0o755 },
    );

    const executor = new HubExecutor({
      initialHarnesses: [harness("codex", "codex")],
      commandBuilder: () => ({
        command: "bash",
        args: [scriptFile],
        displayCommand: "mock-active-reviewer",
      }),
    });

    const started = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
    });
    await waitForRun(executor, started.run.id);

    const leakedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(leakedPid) && leakedPid > 0).toBe(true);
    leakedPidsToCleanup.push(leakedPid);

    // Wait briefly for the OS to reap the terminated process-group child.
    let alive = true;
    for (let i = 0; i < 20; i++) {
      if (!isPidAlive(leakedPid)) {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive).toBe(false);

    const req = getRequirement(repo, "REQ-001");
    expect(req.state.reviewReport?.verdict).toBe("pass");
    expect(req.state.reviewReport?.verifiedChecks).toEqual([
      { criterionId: "AC-1", status: "passed", method: "ephemeral server check", evidence: "200 OK" },
    ]);
    const batches = req.state.screenshotBatches ?? [];
    expect(batches.length).toBeGreaterThanOrEqual(1);
    expect(batches[batches.length - 1]!.shots.some((s) => s.label.includes("active-review") || s.urlPath.endsWith(".png"))).toBe(true);
  });

  test("coding review fails and withholds report and screenshots when workspace files change during review", async () => {
    makeTempHub();
    const repo = makeGitRepo("readonly-guard");
    await initProject(repo, {
      name: "ReadOnlyGuard",
      privacyMode: "local",
      routing: { ...buildInitialProjectRouting(), autoReview: false, autoHeal: false },
    });
    await createRequirement(repo, {
      goal: "检测只读审查期间工作区意外改动并拒收证据",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Design\n" });
    await approveDesign(repo, "REQ-001");

    const scriptFile = path.join(os.tmpdir(), `wb-dirty-review-${Date.now()}.sh`);
    tempDirs.push(scriptFile);
    const payloadJson = JSON.stringify({
      verdict: "pass",
      summary: "假装全部通过但修改了代码",
      verifiedChecks: [{ criterionId: "AC-1", status: "passed", method: "echo ok", evidence: "ok" }],
    });
    fs.writeFileSync(
      scriptFile,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'echo "// dirty side effect" >> app.ts',
        `mkdir -p "$WORKBENCH_SCREENSHOT_OUT_DIR"`,
        `printf '%s' "${TINY_PNG_BASE64}" | base64 -d > "$WORKBENCH_SCREENSHOT_OUT_DIR/mutated.png"`,
        "cat <<'EOF'",
        "```json",
        payloadJson,
        "```",
        "EOF",
      ].join("\n"),
      { mode: 0o755 },
    );

    const executor = new HubExecutor({
      initialHarnesses: [harness("codex", "codex")],
      commandBuilder: () => ({
        command: "bash",
        args: [scriptFile],
        displayCommand: "mock-dirty-reviewer",
      }),
    });

    const started = await executor.startRun({
      root: repo,
      requirementId: "REQ-001",
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
    });
    await waitForRun(executor, started.run.id);

    const req = getRequirement(repo, "REQ-001");
    const run = (req.state.agentRuns ?? []).find((r) => r.id === started.run.id);
    expect(run?.status).toBe("failed");
    expect(run?.codeChanged).toBe(true);
    expect(run?.healthWarnings?.some((w) => w.includes("只读 Active Review"))).toBe(true);
    expect(req.state.reviewReport ?? null).toBeNull();
    expect(req.state.screenshotBatches ?? []).toHaveLength(0);
  });
});
