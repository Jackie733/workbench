import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  acceptRequirement,
  approveDesign,
  authorizeFastTrack,
  createRequirement,
  getRequirement,
  initProject,
  propose,
  revisePlan,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runAllVerifications } from "../../src/core/runner.ts";
import {
  assessDiffRiskForReview,
  buildTargetCodeContextPack,
  extractDesignContextManifest,
} from "../../src/hub/context_pack.ts";
import { buildExecutionPrompt, HubExecutor } from "../../src/hub/executor.ts";
import { appendRunLedger, computeTuningReport } from "../../src/hub/ledger.ts";
import {
  buildInitialProjectRouting,
  estimateRequirementComplexity,
  resolveAdaptiveReasoningEffort,
  resolveCascadeTarget,
  resolveEffectiveSpeedConfig,
  resolveRouteCandidates,
} from "../../src/hub/routing.ts";
import type { HarnessInfo, RoutingConfig } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const origHubDir = process.env.WORKBENCH_HUB_DIR;
const origChromePath = process.env.WORKBENCH_CHROME_PATH;
let activeHubDir = "";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeGitRepo(name = "turbo"): string {
  const dir = makeTempDir(`wb-${name}-`);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/feature.ts"), "export function greet(name: string) {\n  return `hi ${name}`;\n}\n");
  fs.writeFileSync(path.join(dir, "src/util.ts"), "export const VERSION = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeHarnesses(): HarnessInfo[] {
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "Plus",
      installed: true,
      executable: "codex",
      defaultModel: "gpt-6.1-terra",
      detectedAt: Date.now(),
      models: [
        {
          id: "gpt-6.1-terra",
          tier: "balanced",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
          cost: { input: 0.5, output: 3.0, cacheRead: 0.05 },
        },
        {
          id: "gpt-6.2-sol",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "high",
          cost: { input: 1.75, output: 14.0, cacheRead: 0.175 },
        },
        {
          id: "codex-auto-review",
          tier: "review",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
          cost: { input: 1.75, output: 14.0, cacheRead: 0.175 },
        },
      ],
    },
    {
      id: "qodercn",
      label: "QoderCN",
      subscription: "Pro",
      installed: true,
      executable: "qodercn",
      defaultModel: "Qwen4-Max",
      detectedAt: Date.now(),
      models: [
        {
          id: "Qwen4-Max",
          tier: "balanced",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
          cost: { input: 1.2, output: 4.8, cacheRead: 0.12 },
        },
        {
          id: "GLM-5.3-Flash",
          tier: "fast",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "low",
          cost: { input: 0.12, output: 0.5, cacheRead: 0.012 },
        },
      ],
    },
    {
      id: "opencode",
      label: "OpenCode",
      subscription: "Free",
      installed: true,
      executable: "opencode",
      defaultModel: "opencode/glm-5.3-flash-free",
      detectedAt: Date.now(),
      models: [
        {
          id: "opencode/glm-5.3-flash-free",
          tier: "fast",
          isFree: true,
          source: "detected",
          supportedEfforts: ["low", "medium"],
        },
      ],
    },
  ];
}

function makeTurboRouting(): RoutingConfig {
  return {
    defaultLead: {
      primary: { harness: "codex", model: "gpt-6.1-terra" },
      fallbacks: [
        { harness: "qodercn", model: "GLM-5.3-Flash" },
        { harness: "opencode", model: "opencode/glm-5.3-flash-free" },
      ],
    },
    sotaLead: {
      primary: { harness: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
      fallbacks: [{ harness: "qodercn", model: "Qwen4-Max", reasoningEffort: "high" }],
    },
    reviewer: {
      primary: { harness: "codex", model: "codex-auto-review" },
      fallbacks: [{ harness: "qodercn", model: "GLM-5.3-Flash" }],
    },
    autoReview: true,
    autoHeal: true,
    speedProfile: "turbo",
  };
}

beforeEach(() => {
  activeHubDir = makeTempDir("wb-turbo-hub-");
  process.env.WORKBENCH_HUB_DIR = activeHubDir;
  process.env.WORKBENCH_CHROME_PATH = "/nonexistent-chrome-for-test";
});

afterEach(() => {
  if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubDir;
  if (origChromePath === undefined) delete process.env.WORKBENCH_CHROME_PATH;
  else process.env.WORKBENCH_CHROME_PATH = origChromePath;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Turbo Execution Optimization Engine (L1–L5)", () => {
  test("L1: extracts context manifest, builds bounded code context pack, and inlines spec/design/diff into prompts", async () => {
    const repo = makeGitRepo("l1-context");
    await initProject(repo, { routing: makeTurboRouting() });
    await createRequirement(repo, {
      title: "增强问候文案",
      goal: "让 greet 支持自定义前缀",
      criteria: [{ id: "AC-1", description: "greet ok", required: true, command: "echo ok" }],
    });
    const designMd = [
      "# 方案",
      "",
      "## 人类速览",
      "- 修改 `src/feature.ts` 的 `greet` 函数",
      "",
      "参考 `src/util.ts` 与 `../escape.ts`（应被安全过滤）。",
      "",
      "```workbench-context",
      '{"files":["src/feature.ts","src/util.ts",".workbench/items/REQ-001/state.json"],"symbols":["greet","VERSION"]}',
      "```",
    ].join("\n");
    await propose(repo, "REQ-001", { designMarkdown: designMd, actor: "agent" });
    await approveDesign(repo, "REQ-001");

    const manifest = extractDesignContextManifest(designMd);
    expect(manifest.files).toEqual(["src/feature.ts", "src/util.ts"]);
    expect(manifest.symbols).toEqual(["greet", "VERSION"]);

    const pack = buildTargetCodeContextPack(repo, designMd);
    expect(pack.includedFiles).toEqual(["src/feature.ts", "src/util.ts"]);
    expect(pack.markdown).toContain("export function greet");
    expect(pack.markdown).toContain("export const VERSION = 1;");

    const detail = getRequirement(repo, "REQ-001");
    const implPrompt = buildExecutionPrompt(
      detail,
      "# handoff",
      { root: repo, requirementId: "REQ-001", action: "implement" },
      { targetCodeContextPack: pack.markdown, outputLanguage: "zh-CN" },
    );
    expect(implPrompt).toContain("已内联需求规范");
    expect(implPrompt).toContain("已内联技术方案");
    expect(implPrompt).toContain("预装目标代码上下文");
    expect(implPrompt).toContain("export function greet");

    const fastReviewPrompt = buildExecutionPrompt(
      detail,
      "# handoff",
      { root: repo, requirementId: "REQ-001", action: "review" },
      {
        reviewMode: "static_fast",
        inlinedDiff: "diff --git a/src/feature.ts b/src/feature.ts\n+export const x = 1;",
        outputLanguage: "zh-CN",
      },
    );
    expect(fastReviewPrompt).toContain("轻量静态直投模式");
    expect(fastReviewPrompt).toContain("已内联 Git Diff");
    expect(fastReviewPrompt).toContain("+export const x = 1;");
  });

  test("L1 Turbo: reuses healthy design session on first implement and invalidates after revisePlan", async () => {
    const repo = makeGitRepo("l1-reuse");
    const harnesses = makeHarnesses();
    const routing: RoutingConfig = {
      ...makeTurboRouting(),
      autoReview: false,
      autoHeal: false,
      autoCascade: false, // keep same model for design & implement so session reuse triggers deterministically
    };
    await initProject(repo, { routing });
    await createRequirement(repo, {
      title: "会话复用测试",
      goal: "验证 Turbo 模式下 design -> implement 复用原生会话",
    });

    const seen: Array<{ action: string; nativeSessionId?: string; prompt: string }> = [];
    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      commandBuilder: (_target, ctx) => {
        seen.push({ action: ctx.action, nativeSessionId: ctx.nativeSessionId, prompt: ctx.prompt });
        if (ctx.action === "design") {
          const designPath = path.join(repo, ".workbench/items/REQ-001/design.md");
          const md = [
            "# 方案",
            "## 人类速览",
            "- 修改 `src/feature.ts`",
            "```workbench-criteria",
            '[{"id":"AC-1","description":"ok","required":true,"command":"echo ok"}]',
            "```",
          ].join("\n");
          return {
            command: process.execPath,
            args: [
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(designPath)}, ${JSON.stringify(md)}); console.log("session_id: S-DESIGN-TURBO");`,
            ],
            displayCommand: "mock-design-turbo",
          };
        }
        return {
          command: process.execPath,
          args: ["-e", `console.log("session_id: ${ctx.nativeSessionId ?? "S-CODING-FRESH"}");`],
          displayCommand: "mock-impl-turbo",
        };
      },
    });

    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        if (executor.getActiveRuns(repo).length === 0) return;
        await delay(20);
      }
      throw new Error("Timed out waiting for executor idle");
    };

    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "design" });
    await waitIdle();
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });

    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement" });
    await waitIdle();
    expect(seen[1]!.action).toBe("implement");
    expect(seen[1]!.nativeSessionId).toBe("S-DESIGN-TURBO");
    expect(seen[1]!.prompt).toContain("复用设计会话");
    expect(getRequirement(repo, "REQ-001").state.agentRuns?.at(-1)?.handoffMode).toBe("native_resume");

    // After revisePlan, old design session must NOT be reused for a new plan.
    await revisePlan(repo, "REQ-001", { reason: "改架构" });
    await propose(repo, "REQ-001", {
      designMarkdown: "# v2\n## 人类速览\n- 新方案",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement" });
    await waitIdle();
    expect(seen[2]!.nativeSessionId).toBeUndefined();
  });

  test("L2: adaptive effort & fast-first cascade escalate automatically on autoHeal attempts 1 and 2", async () => {
    const repo = makeGitRepo("l2-cascade");
    const harnesses = makeHarnesses();
    const routing = makeTurboRouting();
    expect(resolveEffectiveSpeedConfig(routing)).toEqual({
      speedProfile: "turbo",
      reuseDesignSession: true,
      smartReviewSkip: true,
      adaptiveEffort: true,
      autoCascade: true,
    });
    expect(resolveEffectiveSpeedConfig(buildInitialProjectRouting(harnesses)).speedProfile).toBe("standard");

    await initProject(repo, { routing });
    await createRequirement(repo, {
      title: "更新按钮文案",
      goal: "把 greet 改成 hello",
      criteria: [{ id: "AC-1", description: "hello check", required: true, command: "grep -q 'hello ' src/feature.ts" }],
    });
    await authorizeFastTrack(repo, "REQ-001");
    const detail = getRequirement(repo, "REQ-001");
    expect(estimateRequirementComplexity(detail)).toBe("simple");

    // Adaptive effort calibration
    expect(
      resolveAdaptiveReasoningEffort({
        action: "implement",
        tier: "standard",
        complexity: "simple",
        adaptiveEffort: true,
      }),
    ).toBe("low");
    expect(
      resolveAdaptiveReasoningEffort({
        action: "fix",
        tier: "standard",
        complexity: "simple",
        adaptiveEffort: true,
        autoHealAttempt: 2,
      }),
    ).toBe("high");

    // Cascade target selection: fast first -> default primary on heal 1 -> sotaLead on heal 2
    const cands = resolveRouteCandidates(routing, harnesses, "implement", "standard");
    const firstPass = resolveCascadeTarget({
      routing,
      harnesses,
      action: "implement",
      tier: "standard",
      complexity: "simple",
      candidates: cands,
    });
    expect(firstPass.cascadedToFast).toBe(true);
    expect(firstPass.target.model).toBe("GLM-5.3-Flash");

    const heal1 = resolveCascadeTarget({
      routing,
      harnesses,
      action: "fix",
      tier: "standard",
      complexity: "simple",
      candidates: cands,
      autoHealAttempt: 1,
    });
    expect(heal1.cascadedToFast).toBe(false);
    expect(heal1.escalatedToSota).toBe(false);
    expect(heal1.target.model).toBe("gpt-6.1-terra");

    const heal2 = resolveCascadeTarget({
      routing,
      harnesses,
      action: "fix",
      tier: "standard",
      complexity: "simple",
      candidates: cands,
      autoHealAttempt: 2,
    });
    expect(heal2.escalatedToSota).toBe(true);
    expect(heal2.target.model).toBe("gpt-6.2-sol");

    // End-to-end HubExecutor: fast model writes buggy code -> heal 1 (defaultLead) still buggy -> heal 2 (sotaLead) fixes!
    const dispatched: Array<{ action: string; model: string; effort?: string }> = [];
    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      commandBuilder: (target, ctx) => {
        dispatched.push({ action: ctx.action, model: target.model, effort: target.reasoningEffort });
        const featurePath = path.join(ctx.root, "src/feature.ts");
        if (target.model === "gpt-6.2-sol") {
          return {
            command: process.execPath,
            args: [
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(featurePath)}, "export function greet(n: string) { return \`hello \${n}\`; }\\n");`,
            ],
            displayCommand: "mock-sota-fix",
          };
        }
        return {
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(featurePath)}, "export function greet(n: string) { return \`still-hi \${n}\`; }\\n");`,
          ],
          displayCommand: `mock-fail-${target.model}`,
        };
      },
    });

    await executor.startRun({ root: repo, requirementId: "REQ-001", action: "implement" });
    for (let i = 0; i < 200; i++) {
      const req = getRequirement(repo, "REQ-001", { currentCodeSnapshotHash: (await observeGitSnapshot(repo))?.fingerprint ?? null });
      if (executor.getActiveRuns(repo).length === 0 && req.validity.acceptanceGate.ok) break;
      await delay(30);
    }
    expect(dispatched.map((d) => `${d.action}:${d.model}:${d.effort}`)).toEqual([
      "implement:GLM-5.3-Flash:low",
      "fix:gpt-6.1-terra:medium",
      "fix:gpt-6.2-sol:high",
    ]);
    const finalReq = getRequirement(repo, "REQ-001", { currentCodeSnapshotHash: (await observeGitSnapshot(repo))?.fingerprint ?? null });
    expect(finalReq.validity.acceptanceGate.ok).toBe(true);
  }, 20_000);

  test("L3: runs independent fast verification commands in parallel and skips auto-review for small low-risk verified diffs in Turbo mode", async () => {
    const repo = makeGitRepo("l3-parallel");
    const harnesses = makeHarnesses();
    const routing = makeTurboRouting();
    await initProject(repo, { routing });
    await createRequirement(repo, {
      title: "小改动并行验证与智能跳过审查",
      goal: "修改 greet 并通过 3 条独立快速检查",
      criteria: [
        { id: "AC-1", description: "fast check 1", required: true, command: "bun -e 'await Bun.sleep(180); console.log(1)'" },
        { id: "AC-2", description: "fast check 2", required: true, command: "bun -e 'await Bun.sleep(180); console.log(2)'" },
        { id: "AC-3", description: "fast check 3", required: true, command: "bun -e 'await Bun.sleep(180); console.log(3)'" },
      ],
    });
    await propose(repo, "REQ-001", {
      designMarkdown: "# Plan\nUpdate `src/feature.ts`.",
      actor: "agent",
    });
    await approveDesign(repo, "REQ-001");

    // 1. Parallel fast verification: 3 x 180ms commands should finish well under 500ms (serial would be >540ms).
    const t0 = Date.now();
    const verifyRes = await runAllVerifications(repo, "REQ-001", { failFast: true });
    const elapsed = Date.now() - t0;
    expect(verifyRes.runs).toHaveLength(3);
    expect(verifyRes.runs.map((r) => r.record.criterionIds[0])).toEqual(["AC-1", "AC-2", "AC-3"]);
    expect(verifyRes.runs.every((r) => r.record.passed)).toBe(true);
    expect(elapsed).toBeLessThan(500);

    // 2. Smart review skip in Turbo mode for tiny low-risk verified diff vs forced active_full on high-risk path.
    fs.writeFileSync(path.join(repo, "src/feature.ts"), "export function greet(name: string) {\n  return `hello ${name}`;\n}\n");
    await runAllVerifications(repo, "REQ-001", { failFast: true });
    const snapSmall = await observeGitSnapshot(repo);
    const smallDetail = getRequirement(repo, "REQ-001", { currentCodeSnapshotHash: snapSmall?.fingerprint ?? null });
    const smallRisk = await assessDiffRiskForReview(repo, smallDetail, { allowSkip: true });
    expect(smallRisk.mode).toBe("skip");

    // High-risk path (auth.ts) must NEVER be skipped even when tiny!
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const allow = true;\n");
    const highRisk = await assessDiffRiskForReview(repo, smallDetail, { allowSkip: true });
    expect(highRisk.mode).toBe("active_full");
    expect(highRisk.highRiskPaths).toContain("src/auth.ts");
    fs.rmSync(path.join(repo, "src/auth.ts"));

    // End-to-end HubExecutor: Turbo mode skips auto_review for small verified diff.
    await createRequirement(repo, {
      title: "端到端跳过小改动审查",
      goal: "修改 src/util.ts",
      criteria: [{ id: "AC-1", description: "util updated", required: true, command: "grep -q 'VERSION = 2' src/util.ts" }],
    });
    await propose(repo, "REQ-002", { designMarkdown: "# Plan\nBump VERSION in `src/util.ts`.", actor: "agent" });
    await approveDesign(repo, "REQ-002", { baseline: await observeGitSnapshot(repo) });

    const seenActions: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      commandBuilder: (_t, ctx) => {
        seenActions.push(ctx.action);
        const utilPath = path.join(ctx.root, "src/util.ts");
        return {
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(utilPath)}, "export const VERSION = 2;\\n");`],
          displayCommand: "mock-small-impl",
        };
      },
    });
    await executor.startRun({ root: repo, requirementId: "REQ-002", action: "implement" });
    for (let i = 0; i < 120; i++) {
      if (executor.getActiveRuns(repo).length === 0) break;
      await delay(25);
    }
    await delay(100);
    expect(seenActions).toEqual(["implement"]);
    expect(getRequirement(repo, "REQ-002").state.reviewReport ?? null).toBeNull();
  }, 20_000);

  test("L4 & L5: coalesces concurrent git snapshots and reports speed/cost/cache/reuse metrics in tuning report", async () => {
    const repo = makeGitRepo("l4-l5");
    await initProject(repo, { routing: makeTurboRouting() });

    // L4: Concurrent snapshots return identical deterministic result cleanly.
    const [s1, s2, s3] = await Promise.all([
      observeGitSnapshot(repo),
      observeGitSnapshot(repo),
      observeGitSnapshot(repo),
    ]);
    expect(s1).not.toBeNull();
    expect(s2!.fingerprint).toBe(s1!.fingerprint);
    expect(s3!.fingerprint).toBe(s1!.fingerprint);

    // L5: Tuning report aggregates duration, tool calls, cache hit rate, native resume rate, and equivalent USD cost.
    await createRequirement(repo, {
      title: "遥测度量闭环",
      goal: "验证调优报表扩展指标",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await authorizeFastTrack(repo, "REQ-001");
    await runAllVerifications(repo, "REQ-001");
    await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: (await observeGitSnapshot(repo))!.fingerprint });

    appendRunLedger({
      schemaVersion: 1,
      runId: "RUN-T1",
      projectRoot: repo,
      requirementId: "REQ-001",
      action: "design",
      harness: "qodercn",
      model: "GLM-5.3-Flash",
      quotaPool: "qoder-cn",
      billingMode: "subscription",
      status: "succeeded",
      dispatchReason: "route_primary",
      handoffMode: "first_run",
      startedAt: Date.now() - 10_000,
      endedAt: Date.now() - 6_000,
      durationMs: 4_000,
      llmDurationMs: 3_500,
      toolDurationMs: 500,
      usage: {
        inputTokens: 10_000,
        uncachedInputTokens: 2_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 100,
        totalTokens: 10_600,
      },
      usageSource: "reported",
      apiCostUsd: 0,
      equivalentCostUsd: 0.002,
      costSource: "estimated",
      turnsCount: 2,
      toolCallsCount: 3,
      toolErrorCount: 0,
      compactionCount: 0,
      specChanged: true,
      codeChanged: false,
    });
    appendRunLedger({
      schemaVersion: 1,
      runId: "RUN-T2",
      projectRoot: repo,
      requirementId: "REQ-001",
      action: "implement",
      harness: "qodercn",
      model: "GLM-5.3-Flash",
      quotaPool: "qoder-cn",
      billingMode: "subscription",
      status: "succeeded",
      dispatchReason: "session_affinity",
      handoffMode: "native_resume",
      startedAt: Date.now() - 5_000,
      endedAt: Date.now() - 2_000,
      durationMs: 3_000,
      llmDurationMs: 2_500,
      toolDurationMs: 500,
      usage: {
        inputTokens: 10_000,
        uncachedInputTokens: 1_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 0,
        outputTokens: 400,
        reasoningTokens: 0,
        totalTokens: 10_400,
      },
      usageSource: "reported",
      apiCostUsd: 0,
      equivalentCostUsd: 0.001,
      costSource: "estimated",
      turnsCount: 2,
      toolCallsCount: 5,
      toolErrorCount: 0,
      compactionCount: 0,
      specChanged: false,
      codeChanged: true,
    });

    const report = computeTuningReport({ roots: [repo], hubDir: activeHubDir });
    const fastTrack = report.byTrack.find((g) => g.key === "fast_track")!;
    expect(fastTrack.acceptedCount).toBe(1);
    expect(fastTrack.avgRunDurationMsPerAccepted).toBe(7_000);
    expect(fastTrack.avgToolCallsPerRun).toBe(4);
    expect(fastTrack.cacheHitRate).toBe(0.85);
    expect(fastTrack.nativeResumeRate).toBe(1);
    expect(fastTrack.avgEquivalentCostUsdPerAccepted).toBe(0.003);
  });
});
