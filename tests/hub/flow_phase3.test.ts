import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  appendBugRegressionCriteria,
  approveDesign,
  authorizeFastTrack,
  createRequirement,
  getRequirement,
  initProject,
  propose,
  recordDesignReviewReport,
  reopenRequirement,
  requestChanges,
  revisePlan,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runVerification } from "../../src/core/runner.ts";
import { getSandboxForRequirement, resolveCodeRoot } from "../../src/core/sandbox.ts";
import { screenshotStagingDir } from "../../src/core/screenshots.ts";
import { buildExecutionPrompt, HubExecutor } from "../../src/hub/executor.ts";
import { synthesizeHandoffPacket } from "../../src/hub/handoff.ts";
import { appendRunLedger, computeTuningReport } from "../../src/hub/ledger.ts";
import { runCodingPostGate } from "../../src/hub/post_run.ts";
import { buildInitialProjectRouting } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { executeWorkbenchTool } from "../../src/mcp/tools.ts";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const servers: WorkbenchServerHandle[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
const origChromePath = process.env.WORKBENCH_CHROME_PATH;
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lw7sNwAAAABJRU5ErkJggg==",
  "base64",
);

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fp3-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

function makeGitRepo(name = "repo"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-fp3-${name}-`));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", ".gitignore", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeHarness(
  id: HarnessInfo["id"],
  models: Array<{ id: string; tier: HarnessInfo["models"][number]["tier"] }>,
): HarnessInfo {
  return {
    id,
    label: id,
    subscription: "Test",
    installed: true,
    executable: id,
    models: models.map((m) => ({ id: m.id, tier: m.tier, source: "detected" })),
    defaultModel: models[0]!.id,
    detectedAt: Date.now(),
  };
}

async function apiJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const resp = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await resp.json()) as Record<string, unknown>;
  return { status: resp.status, body };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 12_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

beforeEach(() => {
  makeTempHub();
  process.env.WORKBENCH_CHROME_PATH = "/nonexistent-chrome-for-test";
});

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop();
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  if (origChromePath === undefined) delete process.env.WORKBENCH_CHROME_PATH;
  else process.env.WORKBENCH_CHROME_PATH = origChromePath;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Flow Phase 3 (WB-21 – WB-24)", () => {
  test("WB-21: kind=bug single-session closure, append-only regression criteria, auto-review decoupling, pause & convert to plan_first", async () => {
    const repo = makeGitRepo("wb21");
    const routing = {
      ...buildInitialProjectRouting(),
      defaultLead: { primary: { harness: "qodercn" as const, model: "Qwen4-Max" }, fallbacks: [] },
      sotaLead: { primary: { harness: "codex" as const, model: "gpt-6.1-sol" }, fallbacks: [] },
      reviewer: { primary: { harness: "codex" as const, model: "codex-auto-review" }, fallbacks: [] },
      autoReview: true,
      autoHeal: false,
    };
    await initProject(repo, { name: "Wb21Repo", privacyMode: "local", routing });
    await updateProjectConfig(repo, { verification: { fastCommand: "echo baseline-ok" } });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false });
    servers.push(server);

    // 1. Create Bug (record only) vs Create & start immediately
    const recBug = await apiJson(`${server.url}/api/requirements`, {
      method: "POST",
      body: JSON.stringify({ goal: "修复导出 CSV 含逗号字段错位 Bug", kind: "bug" }),
    });
    expect(recBug.status).toBe(201);
    const req1 = getRequirement(repo, "REQ-001");
    expect(req1.state.kind).toBe("bug");
    expect(req1.state.stage).toBe("planning");
    expect(req1.validity.banner.primaryAction?.id).toBe("authorize_fast_track");
    expect(req1.validity.banner.primaryAction?.labelKey).toBe("core.action.startBugFix");

    // Authorize bug fix via fast-track -> enters coding directly with default sandbox & baseline AC-1
    const authRes = await apiJson(`${server.url}/api/requirements/REQ-001/fast-track`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(authRes.status).toBe(200);
    expect(getRequirement(repo, "REQ-001").state.stage).toBe("coding");
    expect(getSandboxForRequirement(repo, "REQ-001")).not.toBeNull();
    // Only generic baseline AC-1 so far -> baselineOnlyWarning is true!
    expect(getRequirement(repo, "REQ-001").validity.baselineOnlyWarning).toBe(true);

    // 2. Append-only regression test criteria in coding: succeeds WITHOUT invalidating approval
    const appendRes = await apiJson(`${server.url}/api/requirements/REQ-001/bug-criteria`, {
      method: "POST",
      body: JSON.stringify({
        criteria: [{ id: "AC-2", description: "CSV 含逗号回归测试通过", required: true, command: "echo regression-ok" }],
      }),
    });
    expect(appendRes.status).toBe(200);
    const afterAppend = getRequirement(repo, "REQ-001");
    expect(afterAppend.state.stage).toBe("coding");
    expect(afterAppend.validity.approval.valid).toBe(true);
    expect(afterAppend.state.criteria.map((c) => c.id)).toEqual(["AC-1", "AC-2"]);
    // Now has dedicated regression test -> baselineOnlyWarning flips to false!
    expect(afterAppend.validity.baselineOnlyWarning).toBe(false);

    // Forbid deleting or weakening existing criteria via propose / appendBugRegressionCriteria
    await expect(
      propose(repo, "REQ-001", {
        criteria: [{ id: "AC-2", description: "CSV 含逗号回归测试通过", required: true, command: "echo regression-ok" }],
        actor: "agent",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      appendBugRegressionCriteria(repo, "REQ-001", {
        criteria: [{ id: "AC-1", description: "try overwrite", required: false, command: "echo nope" }],
        actor: "agent",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Bug prompt includes single-session closure + workbench-pause instructions
    const bugHandoff = await synthesizeHandoffPacket(repo, "REQ-001", { action: "implement" });
    const bugPrompt = buildExecutionPrompt(afterAppend, bugHandoff.markdown, {
      root: repo,
      requirementId: "REQ-001",
      action: "implement",
    });
    expect(bugPrompt).toContain("复现定位");
    expect(bugPrompt).toContain("workbench-pause");

    // 3. Auto-review decoupling: Bug (track=fast_track) DOES auto-trigger heterogeneous review; feature fast_track does NOT!
    const dispatchedActions: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("qodercn", [{ id: "Qwen4-Max", tier: "balanced" }]),
        makeHarness("codex", [{ id: "codex-auto-review", tier: "review" }, { id: "gpt-6.1-sol", tier: "sota" }]),
      ],
      commandBuilder: (target, ctx) => {
        dispatchedActions.push(`${ctx.action}@${target.harness}:${ctx.root}`);
        if (ctx.action === "review") {
          return {
            command: "bash",
            args: [
              "-c",
              'printf \'%s\\n\' \'```json\' \'{"verdict":"pass","summary":"回归测试充分，修复干净","findings":[]}\' \'```\'',
            ],
            displayCommand: "mock-bug-review",
          };
        }
        return {
          command: "bash",
          args: ["-c", `printf 'export const v = 2;\\n' > app.ts && echo fixed`],
          displayCommand: "mock-bug-impl",
        };
      },
    });

    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement" });
    await waitUntil(() => Boolean(getRequirement(repo, "REQ-001").state.reviewReport), 12_000, "bug auto-review");
    const reviewedBug = getRequirement(repo, "REQ-001");
    expect(reviewedBug.state.reviewReport?.verdict).toBe("pass");
    expect(reviewedBug.state.reviewReport?.reviewerHarness).toBe("codex");

    // Compare with regular feature + fast_track: must NOT auto-trigger review
    const featFt = await createRequirement(repo, {
      goal: "调整按钮文案",
      kind: "feature",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok", systemInjected: true }],
    });
    await authorizeFastTrack(repo, featFt.state.id, { baseline: await observeGitSnapshot(repo) });
    await executor.startRun({ root: repo, requirementId: featFt.state.id, action: "implement" });
    await waitUntil(
      () => getRequirement(repo, featFt.state.id).state.agentRuns?.some((r) => r.status === "succeeded") ?? false,
      10_000,
      "feature fast_track implement",
    );
    await new Promise((r) => setTimeout(r, 250));
    expect(getRequirement(repo, featFt.state.id).state.reviewReport ?? null).toBeNull();

    // 4. Bug pause via `workbench-pause` block -> sets needsHuman.source="bug_pause" without mutating stage;
    // then human can supply info (stay coding) OR convert to plan_first (preserves kind="bug")!
    const createdAndStarted = await apiJson(`${server.url}/api/requirements`, {
      method: "POST",
      body: JSON.stringify({
        goal: "偶现并发死锁 Bug",
        kind: "bug",
        startImmediately: true,
        createSandbox: false,
      }),
    });
    expect(createdAndStarted.status).toBe(201);
    const bug3Id = (createdAndStarted.body.detail as { state: { id: string } }).state.id;
    expect(getRequirement(repo, bug3Id).state.stage).toBe("coding");

    const pauseExec = new HubExecutor({
      initialHarnesses: [makeHarness("qodercn", [{ id: "Qwen4-Max", tier: "balanced" }])],
      commandBuilder: () => ({
        command: "bash",
        args: [
          "-c",
          'printf \'%s\\n\' \'```workbench-pause\' \'{"reason":"本地无法复现且疑似涉及公共存储契约调整"}\' \'```\'',
        ],
        displayCommand: "mock-bug-pause",
      }),
    });
    await pauseExec.startRun({ root: repo, requirementId: bug3Id, action: "implement" });
    await waitUntil(() => getRequirement(repo, bug3Id).state.needsHuman?.source === "bug_pause", 10_000, "bug_pause");
    const pausedBug = getRequirement(repo, bug3Id);
    expect(pausedBug.state.stage).toBe("coding"); // Agent NEVER mutated stage!
    expect(pausedBug.validity.needsDecision).toBe(true);
    expect(pausedBug.validity.decisionReasonKey).toBe("core.decision.bugPaused");

    // Path A: human supplies extra info -> clears needsHuman and stays in coding
    await requestChanges(repo, bug3Id, { feedback: "复现条件：并发写入 5 个请求即可触发" });
    const resumedBug = getRequirement(repo, bug3Id);
    expect(resumedBug.state.stage).toBe("coding");
    expect(resumedBug.state.needsHuman).toBeNull();

    // Path B: human converts Bug to standard plan flow -> stage=planning, track=plan_first, kind STILL "bug"!
    await revisePlan(repo, bug3Id, { reason: "涉及公共存储契约变更，转为常规方案流程" });
    const converted = getRequirement(repo, bug3Id);
    expect(converted.state.stage).toBe("planning");
    expect(converted.state.track).toBe("plan_first");
    expect(converted.state.kind).toBe("bug");
  }, 30_000);

  test("WB-22: on-demand & SOTA auto heterogeneous design review, stale tracking, non-blocking block verdict, and isolation from coding review", async () => {
    const repo = makeGitRepo("wb22");
    const routing = {
      ...buildInitialProjectRouting(),
      defaultLead: { primary: { harness: "qodercn" as const, model: "Qwen4-Max" }, fallbacks: [] },
      sotaLead: { primary: { harness: "qodercn" as const, model: "DeepSeek-V4-Pro" }, fallbacks: [] },
      reviewer: { primary: { harness: "codex" as const, model: "codex-auto-review" }, fallbacks: [] },
      autoReview: true,
      autoHeal: false,
    };
    await initProject(repo, { name: "Wb22Repo", privacyMode: "local", routing });

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("qodercn", [{ id: "Qwen4-Max", tier: "balanced" }, { id: "DeepSeek-V4-Pro", tier: "sota" }]),
        makeHarness("codex", [{ id: "codex-auto-review", tier: "review" }]),
      ],
      commandBuilder: (_target, ctx) => {
        if (ctx.action === "design") {
          const designFile = path.join(repo, ".workbench/items", ctx.prompt.includes("REQ-001") ? "REQ-001" : "REQ-002", "design.md");
          const md = `# 方案 v1\n\n\`\`\`workbench-criteria\n[{"id":"AC-1","description":"ok","required":true,"command":"echo ok"}]\n\`\`\`\n`;
          return {
            command: "bash",
            args: ["-c", `cat <<'EOF' > ${JSON.stringify(designFile)}\n${md}\nEOF\necho design-done`],
            displayCommand: "mock-design",
          };
        }
        return {
          command: "bash",
          args: [
            "-c",
            'printf \'%s\\n\' \'```json\' \'{"verdict":"block","summary":"建议拆分持久化接口以降低耦合","findings":[{"id":"DF-1","severity":"high","title":"模块边界不清","suggestion":"拆出独立 Store 层"}]}\' \'```\'',
          ],
          displayCommand: "mock-design-review-block",
        };
      },
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false, executor });
    servers.push(server);

    // 1. SOTA requirement automatically triggers heterogeneous design review after `design` succeeds
    await createRequirement(repo, { goal: "设计分布式任务调度核心架构", tier: "sota" });
    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "design" });
    await waitUntil(() => Boolean(getRequirement(repo, "REQ-001").state.designReviewReport), 12_000, "sota auto design review");
    const sotaReviewed = getRequirement(repo, "REQ-001");
    expect(sotaReviewed.state.designReviewReport?.verdict).toBe("block");
    expect(sotaReviewed.state.designReviewReport?.reviewerHarness).toBe("codex");
    expect(sotaReviewed.validity.designReviewValidity?.effectiveState).toBe("current");
    // Strictly isolated from coding reviewReport!
    expect(sotaReviewed.state.reviewReport ?? null).toBeNull();
    expect(sotaReviewed.validity.reviewValidity.effectiveState).toBe("missing");

    // 2. Non-blocking approval: even with designReviewReport.verdict === "block", approveDesign succeeds with ZERO overrideReason!
    const baseSnap = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: baseSnap });
    expect(getRequirement(repo, "REQ-001").state.stage).toBe("coding");

    // After coding & verification, acceptRequirement ALSO succeeds with ZERO overrideReason (designReview block NEVER leaks into coding review gate!)
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    const accepted = await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });
    expect(accepted.state.stage).toBe("done");

    // 3. Regular standard plan_first does NOT auto-trigger design review; human triggers on-demand via POST /design-review
    await createRequirement(repo, { goal: "新增列表筛选条件", tier: "standard" });
    await executor.startRun({ root: repo, requirementId: "REQ-002", action: "design" });
    await waitUntil(() => getRequirement(repo, "REQ-002").state.designVersion >= 1, 10_000, "standard design");
    await new Promise((r) => setTimeout(r, 250));
    expect(getRequirement(repo, "REQ-002").state.designReviewReport ?? null).toBeNull();

    const triggerRes = await apiJson(`${server.url}/api/requirements/REQ-002/design-review`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(triggerRes.status).toBe(202);
    await waitUntil(() => Boolean(getRequirement(repo, "REQ-002").state.designReviewReport), 10_000, "on-demand design review");
    expect(getRequirement(repo, "REQ-002").validity.designReviewValidity?.effectiveState).toBe("current");

    // 4. Updating design marks designReviewValidity as STALE automatically
    await propose(repo, "REQ-002", {
      designMarkdown: "# 方案 v2（已根据评审拆分边界）",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    expect(getRequirement(repo, "REQ-002").validity.designReviewValidity?.effectiveState).toBe("stale");
  }, 30_000);

  test("WB-23 & WB-24: fast_track baseline-only warning, tuning report with unknown telemetry, and docs link integrity", async () => {
    const hubDir = makeTempHub();
    const repo = makeGitRepo("wb24");
    await initProject(repo, { name: "Wb24Repo", privacyMode: "local" });
    await updateProjectConfig(repo, { verification: { fastCommand: "echo fast-ok" } });
    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false });
    servers.push(server);

    // Create fast_track requirement with only generic baseline -> WB-23 baselineOnlyWarning === true
    await createRequirement(repo, { goal: "更新页脚版权年份" });
    await authorizeFastTrack(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    expect(getRequirement(repo, "REQ-001").validity.baselineOnlyWarning).toBe(true);

    // Request changes & accept via HTTP API
    const rcRes = await apiJson(`${server.url}/api/requirements/REQ-001/request-changes`, {
      method: "POST",
      body: JSON.stringify({
        feedback: "所有外部 API 调用必须设置超时上限，避免挂起",
      }),
    });
    expect(rcRes.status).toBe(200);

    // Verify & accept
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo fast-ok", criterionIds: ["AC-1"] });
    const accRes = await apiJson(`${server.url}/api/requirements/REQ-001/accept`, {
      method: "POST",
      body: JSON.stringify({
        note: "页脚年份更新已核验",
      }),
    });
    expect(accRes.status).toBe(200);

    // Verify handoff generation works cleanly without playbook section
    await createRequirement(repo, { goal: "新需求验证交接简报" });
    const implHandoff = await synthesizeHandoffPacket(repo, "REQ-002", { action: "design" });
    expect(implHandoff.markdown).not.toContain("项目经验法则");
    const reviewHandoff = await synthesizeHandoffPacket(repo, "REQ-002", { action: "review" });
    expect(reviewHandoff.markdown).not.toContain("项目经验法则");

    // 2. Tuning report (`computeTuningReport` + `scripts/tuning-report.ts --json`):
    // Reopen REQ-001 once so reopenRateAfterAccept is measurable, and create a Bug item with missing token telemetry
    await reopenRequirement(repo, "REQ-001", { reason: "补充边界检查" });
    await createRequirement(repo, { goal: "修复空指针 Bug", kind: "bug" });

    appendRunLedger(
      {
        schemaVersion: 1,
        runId: "RUN-T1",
        projectRoot: repo,
        nodeId: "local",
        requirementId: "REQ-001",
        action: "implement",
        harness: "qodercn",
        model: "Qwen4-Max",
        quotaPool: "qoder-cn",
        billingMode: "subscription",
        status: "succeeded",
        startedAt: Date.now() - 2000,
        endedAt: Date.now() - 1000,
        durationMs: 1000,
        usage: {
          inputTokens: 1000,
          uncachedInputTokens: 600,
          cacheReadTokens: 400,
          cacheWriteTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
          totalTokens: 1200,
        },
        apiCostUsd: 0,
        equivalentCostUsd: 0.01,
        costSource: "estimated",
        turnsCount: 2,
        toolCallsCount: 3,
        toolErrorCount: 0,
        compactionCount: 0,
      },
    );
    // Run with MISSING token usage -> MUST be counted in unknownTokenRuns & observableTokensTotal === null for that harness!
    appendRunLedger(
      {
        schemaVersion: 1,
        runId: "RUN-T2",
        projectRoot: repo,
        nodeId: "local",
        requirementId: "REQ-003",
        action: "implement",
        harness: "opencode",
        model: "opencode/deepseek-v4.1-flash-free",
        quotaPool: "opencode-free",
        billingMode: "free",
        status: "succeeded",
        startedAt: Date.now() - 1000,
        endedAt: Date.now(),
        durationMs: 1000,
        apiCostUsd: 0,
        equivalentCostUsd: 0,
        costSource: "free",
        turnsCount: 1,
        toolCallsCount: 1,
        toolErrorCount: 0,
        compactionCount: 0,
      },
    );

    const tuning = computeTuningReport({ roots: [repo], hubDir });
    expect(tuning.byTrack.map((b) => b.key)).toEqual(["plan_first", "fast_track", "bug"]);
    const ftBucket = tuning.byTrack.find((b) => b.key === "fast_track")!;
    expect(ftBucket.everAcceptedCount).toBe(1);
    expect(ftBucket.reopenedAfterAcceptCount).toBe(1);
    expect(ftBucket.reopenRateAfterAccept).toBe(1);
    expect(ftBucket.observableTokensTotal).toBe(1200);

    const bugBucket = tuning.byTrack.find((b) => b.key === "bug")!;
    expect(bugBucket.inProgressCount).toBe(1);
    expect(bugBucket.unknownTokenRuns).toBe(1);
    expect(bugBucket.observableTokensTotal).toBeNull(); // Explicitly unknown, NEVER 0!

    const opencodeStats = tuning.byHarness.find((h) => h.key === "opencode")!;
    expect(opencodeStats.unknownTokenRuns).toBe(1);
    expect(opencodeStats.observableTokensTotal).toBeNull();

    // CLI script runs cleanly and outputs valid JSON
    const scriptOut = execFileSync("bun", ["run", "scripts/tuning-report.ts", "--json", repo], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: { ...process.env, WORKBENCH_HUB_DIR: hubDir },
      encoding: "utf8",
    });
    const parsedScript = JSON.parse(scriptOut) as { totals: { requirements: number } };
    expect(parsedScript.totals.requirements).toBe(3);

    // 3. Docs consistency & link integrity check across docs/*.md
    const docsDir = path.resolve(import.meta.dir, "../../docs");
    const docFiles = fs.readdirSync(docsDir).filter((f) => f.endsWith(".md"));
    const brokenLinks: string[] = [];
    for (const file of docFiles) {
      const full = path.join(docsDir, file);
      const md = fs.readFileSync(full, "utf8");
      for (const match of md.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
        const target = match[1]!.trim();
        if (!target || /^https?:\/\//i.test(target) || target.startsWith("mailto:")) continue;
        const resolved = path.resolve(docsDir, target);
        if (!fs.existsSync(resolved)) {
          brokenLinks.push(`${file} -> ${target}`);
        }
      }
    }
    expect(brokenLinks).toEqual([]);
    const designDoc = fs.readFileSync(path.join(docsDir, "DESIGN.md"), "utf8");
    expect(designDoc).not.toContain("sota_first");
    expect(designDoc).not.toContain("quota_saver");
    const contractDoc = fs.readFileSync(path.join(docsDir, "DOMAIN_CONTRACT.md"), "utf8");
    expect(contractDoc).toContain("designReviewReport");
    expect(contractDoc).not.toContain("schemaVersion: 4");
  }, 20_000);

  test("regression guards: Bug workbench-pause preempts autoHeal, inline criteria respects append-only guard, wb_propose/wb_get support manual & decisions", async () => {
    const repo = makeGitRepo("fp3-reg");
    const harnesses = [
      makeHarness("qodercn", [{ id: "Qwen4-Max", tier: "balanced" }]),
      makeHarness("codex", [{ id: "gpt-6.1-sol", tier: "sota" }]),
    ];
    const routing = buildInitialProjectRouting(harnesses);
    routing.autoReview = false;
    routing.autoHeal = true;
    routing.defaultLead = { primary: { harness: "qodercn", model: "Qwen4-Max" }, fallbacks: [] };
    await initProject(repo, { name: "Fp3RegRepo", privacyMode: "local", routing });

    // 1. wb_propose supports kind="manual", steps, and decisions; wb_get exposes new fields
    await createRequirement(repo, { goal: "Manual + decision via MCP" });
    const mcpProp = (await executeWorkbenchTool(repo, "wb_propose", {
      id: "REQ-001",
      design: "# Design\nWith manual check and decision card.",
      criteria: [
        { id: "AC-1", description: "Auto test", required: true, command: "echo ok" },
        { id: "AC-2", description: "Manual UI check", required: true, kind: "manual", steps: "Inspect modal" },
      ],
      decisions: [
        {
          id: "D-1",
          question: "Pick storage?",
          options: [
            { id: "json", label: "JSON", recommended: true },
            { id: "sqlite", label: "SQLite" },
          ],
        },
      ],
    })) as { stage: string };
    expect(mcpProp.stage).toBe("planning");
    const mcpGot = (await executeWorkbenchTool(repo, "wb_get", { id: "REQ-001" })) as {
      kind: string;
      originalGoal: string;
      pendingDecisions: Array<{ id: string }>;
    };
    expect(mcpGot.kind).toBe("feature");
    expect(mcpGot.originalGoal).toBe("Manual + decision via MCP");
    expect(mcpGot.pendingDecisions).toHaveLength(1);

    // 2. Bug inline workbench-criteria cannot bypass append-only guard in coding
    await createRequirement(repo, {
      goal: "Bug pause + append-only",
      kind: "bug",
      criteria: [{ id: "AC-1", description: "Failing repro", required: true, command: "false" }],
    });
    await authorizeFastTrack(repo, "REQ-002", { baseline: await observeGitSnapshot(repo) });
    await expect(
      propose(repo, "REQ-002", {
        designMarkdown:
          '# Bug\n```workbench-criteria\n[{"id":"AC-2","description":"only new","command":"echo ok","required":true}]\n```',
        actor: "agent",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // 3. Bug workbench-pause preempts runCodingPostGate & autoHeal even when AC-1 fails
    const pauseScript = path.join(process.env.WORKBENCH_HUB_DIR!, "bug-pause.mjs");
    fs.writeFileSync(
      pauseScript,
      `console.log('Reproduced bug, requires public API change.\\n\`\`\`workbench-pause\\n{"reason":"Requires breaking API schema change"}\\n\`\`\`');\n`,
    );
    const bugExec = new HubExecutor({
      initialHarnesses: harnesses,
      commandBuilder: () => ({ command: "bun", args: [pauseScript], displayCommand: "mock-bug-pause" }),
    });
    await bugExec.startRun({ root: repo, requirementId: "REQ-002", action: "implement" });
    await waitUntil(
      () => {
        const d = getRequirement(repo, "REQ-002");
        return Boolean(d.state.needsHuman) && (d.state.agentRuns ?? []).every((r) => r.status !== "running");
      },
      10_000,
      "bug_pause escalation without autoHeal",
    );
    await new Promise((r) => setTimeout(r, 200));
    const bugDetail = getRequirement(repo, "REQ-002");
    expect(bugDetail.state.agentRuns).toHaveLength(1); // No autoHeal fix run launched!
    expect(bugDetail.state.needsHuman?.source).toBe("bug_pause");
    expect(bugDetail.state.needsHuman?.reason).toContain("Requires breaking API schema change");
  }, 20_000);

  test("REQ-018: post-gate collects staged scenario screenshots even with pending manual criteria and skips the generic matrix", async () => {
    makeTempHub();
    const repo = makeGitRepo("scenario-post-gate");
    const hub = process.env.WORKBENCH_HUB_DIR!;
    const screenshotScript = path.join(hub, "emit-scenario-shots.mjs");
    fs.writeFileSync(
      screenshotScript,
      `
import * as fs from "node:fs";
import * as path from "node:path";
const out = process.env.WORKBENCH_SCREENSHOT_OUT_DIR;
if (!out) {
  console.error("missing WORKBENCH_SCREENSHOT_OUT_DIR");
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
const bytes = Buffer.from(${JSON.stringify(PNG_BYTES.toString("base64"))}, "base64");
fs.writeFileSync(path.join(out, "before.png"), bytes);
fs.writeFileSync(path.join(out, "after.png"), bytes);
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify([
  { file: "before.png", label: "改动前", phase: "before" },
  { file: "after.png", label: "改动后", phase: "after", criterionIds: ["AC-2"] },
]));
`,
    );
    const previousChrome = process.env.WORKBENCH_CHROME_PATH;
    process.env.WORKBENCH_CHROME_PATH = path.join(repo, "missing-chrome");
    try {
      await initProject(repo, { name: "ScenarioPostGate", privacyMode: "local" });
      await updateProjectConfig(repo, { verification: { autoScreenshots: true } });
      const snapshot = await observeGitSnapshot(repo);
      if (!snapshot) throw new Error("missing snapshot");
      const created = await createRequirement(repo, {
        goal: "UI 改动场景截图自动收录",
        uiRelated: true,
        track: "fast_track",
        criteria: [
          { id: "AC-1", description: "自动命令通过", required: true, command: `bun ${screenshotScript}` },
          { id: "AC-2", description: "人工视觉核验", required: true, kind: "manual", steps: "查看场景截图" },
        ],
        currentCodeSnapshotHash: snapshot.fingerprint,
      });
      const id = created.state.id;
      await authorizeFastTrack(repo, id, { baseline: snapshot, currentCodeSnapshotHash: snapshot.fingerprint });

      const implementPrompt = buildExecutionPrompt(
        getRequirement(repo, id, { currentCodeSnapshotHash: snapshot.fingerprint }),
        "",
        { root: repo, requirementId: id, action: "implement" },
      );
      expect(implementPrompt).toContain("2–4 张");
      expect(implementPrompt).toContain("WORKBENCH_SCREENSHOT_OUT_DIR");
      expect(implementPrompt).toContain(`wb screenshot add ${id}`);

      const staging = screenshotStagingDir(repo, id);

      const notes: string[] = [];
      const out = await runCodingPostGate({
        base: repo,
        codeRoot: repo,
        id,
        action: "fix",
        latestReq: getRequirement(repo, id, { currentCodeSnapshotHash: snapshot.fingerprint }),
        snap: snapshot,
        appendNote: (line) => notes.push(line),
      });

      expect(out.readyForReview).toBe(true);
      expect(out.latestReq.validity.acceptanceGate.ok).toBe(false);
      const batches = out.latestReq.state.screenshotBatches ?? [];
      expect(batches).toHaveLength(1);
      expect(batches[0]!.source).toBe("scenario");
      expect(batches[0]!.trigger).toBe("auto_collect");
      expect(batches[0]!.shots.map((shot) => shot.phase)).toEqual(["before", "after"]);
      expect(notes.join("\n")).toContain("已自动收录 2 张需求场景截图");
      expect(fs.existsSync(path.join(staging, "manifest.json"))).toBe(false);
    } finally {
      if (previousChrome === undefined) delete process.env.WORKBENCH_CHROME_PATH;
      else process.env.WORKBENCH_CHROME_PATH = previousChrome;
    }
  }, 20_000);

  test("WB-25: planning prompt splits spec/design audiences, tightens manual criteria, and design review block auto-converges once", async () => {
    const repo = makeGitRepo("wb25");
    const routing = {
      ...buildInitialProjectRouting(),
      defaultLead: { primary: { harness: "qodercn" as const, model: "Qwen4-Max" }, fallbacks: [] },
      sotaLead: { primary: { harness: "qodercn" as const, model: "DeepSeek-V4-Pro" }, fallbacks: [] },
      reviewer: { primary: { harness: "codex" as const, model: "codex-auto-review" }, fallbacks: [] },
      autoReview: true,
      autoHeal: true,
    };
    await initProject(repo, { name: "Wb25Repo", privacyMode: "local", routing });

    const createdPromptReq = await createRequirement(repo, { goal: "优化审批页文档分层体验" });
    const zhPrompt = buildExecutionPrompt(createdPromptReq, "", {
      root: repo,
      requirementId: createdPromptReq.state.id,
      action: "design",
    }, { outputLanguage: "zh-CN" });
    expect(zhPrompt).toContain("## 人类速览");
    expect(zhPrompt).toContain("`spec.md`（面向人类）");
    expect(zhPrompt).toContain('"required":false,"kind":"manual"');

    const enPrompt = buildExecutionPrompt(createdPromptReq, "", {
      root: repo,
      requirementId: createdPromptReq.state.id,
      action: "design",
    }, { outputLanguage: "en" });
    expect(enPrompt).toContain("## Human Summary");
    expect(enPrompt).toContain("`spec.md` (for humans)");
    expect(enPrompt).toContain('"required":false,"kind":"manual"');

    const designPromptsByReq: Record<string, string[]> = { "REQ-001": [], "REQ-002": [], "REQ-003": [] };
    let reviewCallCount = 0;

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("qodercn", [{ id: "Qwen4-Max", tier: "balanced" }, { id: "DeepSeek-V4-Pro", tier: "sota" }]),
        makeHarness("codex", [{ id: "codex-auto-review", tier: "review" }]),
      ],
      commandBuilder: (_target, ctx) => {
        const reqMatch = /REQ-\d+/.exec(ctx.prompt);
        const reqId = reqMatch ? reqMatch[0] : "REQ-001";
        if (ctx.action === "design") {
          designPromptsByReq[reqId] = [...(designPromptsByReq[reqId] ?? []), ctx.prompt];
          const ver = designPromptsByReq[reqId]!.length;
          const designFile = path.join(repo, ".workbench/items", reqId, "design.md");
          const md = [
            `# 方案 v${ver}`,
            "",
            "## 人类速览",
            `- 核心方案版本 v${ver}`,
            "",
            "## 技术实现",
            `- 细节 v${ver}`,
            "",
            "```workbench-criteria",
            '[{"id":"AC-1","description":"ok","required":true,"command":"echo ok"}]',
            "```",
          ].join("\n");
          return {
            command: "bash",
            args: ["-c", `cat <<'EOF' > ${JSON.stringify(designFile)}\n${md}\nEOF\necho design-v${ver}`],
            displayCommand: `mock-design-v${ver}`,
          };
        }
        reviewCallCount += 1;
        if (reqId === "REQ-003") {
          return {
            command: "bash",
            args: [
              "-c",
              'printf \'%s\\n\' \'```json\' \'{"verdict":"concern","summary":"存在轻微命名权衡","findings":[{"id":"DF-1","severity":"medium","title":"命名可进一步统一"}]}\' \'```\'',
            ],
            displayCommand: "mock-design-review-concern",
          };
        }
        return {
          command: "bash",
          args: [
            "-c",
            'printf \'%s\\n\' \'```json\' \'{"verdict":"block","summary":"缺少原子写锁说明","findings":[{"id":"DF-1","severity":"high","title":"并发写冲突","suggestion":"补充 withProjectWriteLock 约束"}]}\' \'```\'',
          ],
          displayCommand: "mock-design-review-block",
        };
      },
    });

    const server = await startWorkbenchServer({ root: repo, port: 0, writeDiscovery: false, hubMode: false, executor });
    servers.push(server);

    // 1. Standard requirement: manual design review returns `block` -> auto-dispatches 1 `auto_design_revise` -> stops
    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "design" });
    await waitUntil(() => getRequirement(repo, "REQ-001").state.designVersion === 1, 10_000, "REQ-001 design v1");
    const stdTrigger = await apiJson(`${server.url}/api/requirements/REQ-001/design-review`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(stdTrigger.status).toBe(202);
    await waitUntil(
      () =>
        getRequirement(repo, "REQ-001").state.designVersion === 2 &&
        executor.getActiveRuns(repo).length === 0,
      12_000,
      "REQ-001 auto_design_revise v2",
    );
    await new Promise((r) => setTimeout(r, 250));
    const req1 = getRequirement(repo, "REQ-001");
    expect(req1.state.stage).toBe("planning");
    expect(req1.state.designVersion).toBe(2);
    const req1DesignRuns = (req1.state.agentRuns ?? []).filter((r) => r.action === "design");
    const req1ReviewRuns = (req1.state.agentRuns ?? []).filter((r) => r.action === "review");
    expect(req1DesignRuns).toHaveLength(2);
    expect(req1DesignRuns[1]!.dispatchReason).toBe("auto_design_revise");
    expect(req1ReviewRuns).toHaveLength(1);
    expect(designPromptsByReq["REQ-001"]![1]).toContain("缺少原子写锁说明");
    expect(designPromptsByReq["REQ-001"]![1]).toContain("补充 withProjectWriteLock 约束");

    // 2. SOTA requirement: design v1 -> auto_design_review (block) -> auto_design_revise (v2) -> stops cleanly without looping!
    await createRequirement(repo, { goal: "重构调度引擎架构", tier: "sota" });
    await executor.startRun({ root: repo, requirementId: "REQ-002", action: "design" });
    await waitUntil(
      () =>
        getRequirement(repo, "REQ-002").state.designVersion === 2 &&
        executor.getActiveRuns(repo).length === 0,
      12_000,
      "REQ-002 sota auto converge",
    );
    await new Promise((r) => setTimeout(r, 300));
    const req2 = getRequirement(repo, "REQ-002");
    expect(req2.state.stage).toBe("planning");
    expect(req2.state.designVersion).toBe(2);
    const req2DesignRuns = (req2.state.agentRuns ?? []).filter((r) => r.action === "design");
    const req2ReviewRuns = (req2.state.agentRuns ?? []).filter((r) => r.action === "review");
    expect(req2DesignRuns).toHaveLength(2);
    expect(req2DesignRuns[1]!.dispatchReason).toBe("auto_design_revise");
    expect(req2ReviewRuns).toHaveLength(1);
    expect(req2ReviewRuns[0]!.dispatchReason).toBe("auto_design_review");

    // 3. `concern` design review must NOT trigger `auto_design_revise`
    await createRequirement(repo, { goal: "优化列表排序参数" });
    await executor.startRun({ root: repo, requirementId: "REQ-003", action: "design" });
    await waitUntil(() => getRequirement(repo, "REQ-003").state.designVersion === 1, 10_000, "REQ-003 design v1");
    const concernRes = await apiJson(`${server.url}/api/requirements/REQ-003/design-review`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(concernRes.status).toBe(202);
    await waitUntil(
      () =>
        Boolean(getRequirement(repo, "REQ-003").state.designReviewReport) &&
        executor.getActiveRuns(repo).length === 0,
      10_000,
      "REQ-003 concern review",
    );
    await new Promise((r) => setTimeout(r, 250));
    const req3 = getRequirement(repo, "REQ-003");
    expect(req3.state.designVersion).toBe(1);
    expect((req3.state.agentRuns ?? []).filter((r) => r.action === "design")).toHaveLength(1);
    expect(reviewCallCount).toBe(3);
  }, 30_000);
});
