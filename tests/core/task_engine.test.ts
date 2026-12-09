import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  cleanupTaskWorktree,
  closeTask,
  commitTaskWipCheckpoint,
  createTask,
  createTaskWorktree,
  dequeueTurn,
  discoverProjectSkills,
  enqueueTurn,
  ensureTaskWorktreeMounted,
  getTask,
  readProjectMeta,
  getTaskDiff,
  initProject,
  inspectTaskWorktree,
  listCodeRootFiles,
  listTasks,
  listTaskWipCheckpoints,
  mergeTaskToMain,
  recycleIdleCleanWorktrees,
  recordTaskReview,
  rollbackTaskToWipCheckpoint,
  runTaskChecks,
  saveTaskPlan,
  syncTaskWorktreeWithMain,
  updateProjectConfig,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { mutateTask } from "../../src/core/task_store.ts";
import { MAX_TASK_MESSAGES, type HarnessId } from "../../src/core/types.ts";
import { selectInstalledLegacyReviewer, validateProjectRoutingConfig } from "../../src/core/validate.ts";
import { buildReviewPrompt, buildTurnPrompt } from "../../src/hub/prompt.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.WORKBENCH_HUB_DIR;

function makeTempGitRepo(): { repoRoot: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-v7-core-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.WORKBENCH_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo Repo\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoRoot, stdio: "ignore" });

  return { repoRoot, hubDir };
}

afterEach(() => {
  if (prevHubDir === undefined) {
    delete process.env.WORKBENCH_HUB_DIR;
  } else {
    process.env.WORKBENCH_HUB_DIR = prevHubDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("Workbench v7 Core Task Engine & Worktree Lifecycle", () => {
  test("keeps synced and unsynced upstream changes out of the review and the squashed task commit", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Change task source" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wt = worktree.path!;
    fs.writeFileSync(path.join(wt, "src.ts"), "export const value = 2;\n");
    await commitTaskWipCheckpoint(repoRoot, task.id, "turn");

    fs.writeFileSync(path.join(repoRoot, "upstream.ts"), "export const upstream = 1;\n");
    execFileSync("git", ["add", "upstream.ts"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "change upstream"], { cwd: repoRoot, stdio: "ignore" });
    const beforeSync = await getTaskDiff(repoRoot, task.id);
    expect(beforeSync.observation.files.map((file) => file.path)).toEqual(["src.ts"]);

    const synced = await syncTaskWorktreeWithMain(repoRoot, task.id);
    expect(synced.synced).toBe(true);
    expect(fs.existsSync(path.join(wt, "upstream.ts"))).toBe(true);
    fs.writeFileSync(path.join(wt, "uncommitted.ts"), "export const local = 1;\n");

    const afterSync = await getTaskDiff(repoRoot, task.id);
    expect(afterSync.observation.files.map((file) => file.path).sort()).toEqual(["src.ts", "uncommitted.ts"]);
    expect(afterSync.observation.diff).not.toContain("upstream.ts");
    expect(afterSync.diffStats.filesChanged).toBe(2);
    expect(afterSync.wipCheckpoints.some((commit) => commit.subject === "change upstream")).toBe(false);

    await mergeTaskToMain(repoRoot, task.id, { commitMessage: "change task only" });
    const landedFiles = execFileSync("git", ["show", "--pretty=format:", "--name-only", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim().split("\n").sort();
    expect(landedFiles).toEqual(["src.ts", "uncommitted.ts"]);
    expect(fs.existsSync(path.join(repoRoot, "upstream.ts"))).toBe(true);
  });

  test("preserves the task goal and late acceptance criteria after repeated repair rounds", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Short title" });
    const original = "Keep existing Reviewer candidates when saving unrelated settings.";
    const lastCriterion = "Also test the legacy PATCH against refreshed CLI discovery.";
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: original });
    await mutateTask(repoRoot, task.id, undefined, (state, now) => ({
      state: {
        ...state,
        messages: [
          ...state.messages,
          ...Array.from({ length: MAX_TASK_MESSAGES - 1 }, (_, i) => ({
            id: `msg-repair-${i}`,
            at: now,
            role: "user" as const,
            text: `Repair request ${i}`,
          })),
        ],
      },
    }));
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "/check", slashCommand: "check" });
    await appendTaskMessage(repoRoot, task.id, {
      role: "user",
      text: `${"Details on the earlier verification. ".repeat(20)}\n${lastCriterion}`,
    });
    const state = await recordTaskReview(repoRoot, task.id, {
      id: "rev-previous",
      reviewerHarness: "codex",
      reviewerModel: "reviewer",
      verdict: "concern",
      summary: "Legacy migration leaves a gap",
      markdown: "Legacy migration leaves a gap",
      findings: [{ id: "F-1", severity: "medium", title: "Legacy update loses the fallback" }],
      reviewedCodeTreeHash: null,
      reviewedAt: Date.now(),
    });
    const params = { projectRoot: repoRoot, codeRoot: repoRoot, task: state };
    const review = buildReviewPrompt({
      ...params,
      diffText: "+change",
      changedFiles: ["src.ts"],
      baselineHead: null,
      codeTreeHash: null,
    });
    expect(review).toContain(original);
    expect(review).toContain(lastCriterion);
    expect(review).toContain("Legacy update loses the fallback");
    expect(review).not.toContain("/check");
    expect(buildTurnPrompt({
      ...params,
      mode: "auto",
      handoffMode: "fresh_handoff",
      userText: "Fix the finding",
    })).toContain(original);
  });

  test("creates v7 project, task, conversation turns, queue, and optional plan.md", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot, { name: "Demo" });
    expect(project.schemaVersion).toBe(7);

    const created = await createTask(repoRoot);
    expect(created.status).toBe("open");
    expect(created.mode).toBe("auto");

    const { state: afterMsg } = await appendTaskMessage(repoRoot, created.id, {
      role: "user",
      text: "重构登录重试逻辑并补单元测试",
    });
    expect(afterMsg.title).toBe("重构登录重试逻辑并补单元测试");

    await enqueueTurn(repoRoot, created.id, { text: "顺便检查一下超时日志", mode: "auto" });
    const { turn } = await dequeueTurn(repoRoot, created.id);
    expect(turn?.text).toBe("顺便检查一下超时日志");

    await saveTaskPlan(repoRoot, created.id, "# Plan\n- Step 1\n");
    const detail = getTask(repoRoot, created.id);
    expect(detail.planMarkdown).toBe("# Plan\n- Step 1\n");
    expect(detail.derivedStatus).toBe("idle");

    const listed = listTasks(repoRoot, { scope: "open" });
    expect(listed.length).toBe(1);
    expect(listed[0]?.hasPlan).toBe(true);
  });

  test("reads and edits v7 tasks with a legacy permission setting", async () => {
    const { repoRoot } = makeTempGitRepo();
    const task = await createTask(repoRoot);
    const taskFile = path.join(repoRoot, ".workbench", "tasks", task.id, "task.json");
    const legacy = JSON.stringify({ ...task, schemaVersion: 7, permissionMode: "sandbox_auto" });
    fs.writeFileSync(taskFile, legacy);

    const detail = getTask(repoRoot, task.id);
    expect(detail.state.title).toBe(task.title);
    expect(detail.state).not.toHaveProperty("permissionMode");
    expect(fs.readFileSync(taskFile, "utf8")).toBe(legacy);

    await updateTaskMeta(repoRoot, task.id, { title: "Renamed legacy task" }, detail.state.revision);

    expect(getTask(repoRoot, task.id).state.title).toBe("Renamed legacy task");
    expect(JSON.parse(fs.readFileSync(taskFile, "utf8"))).not.toHaveProperty("permissionMode");
  });

  test("keeps a legacy reviewer candidate list on disk when saving unrelated fields", async () => {
    const { repoRoot } = makeTempGitRepo();
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const reviewer = { harness: "agy", model: "review-model", reasoningEffort: "high" } as const;
    const lead = { primary: { harness: "codex", model: "lead-model" }, fallbacks: [] };
    const legacyRouting = {
      defaultLead: lead,
      sotaLead: lead,
      reviewer: { primary: reviewer, fallbacks: [lead.primary] },
      autoCascade: true,
    };
    await initProject(repoRoot, { routing: legacyRouting });

    // In-memory reads still collapse to a single target for runtime use.
    expect(readProjectMeta(repoRoot).routing).toEqual({ reviewer });

    await updateProjectConfig(repoRoot, { name: "Updated project" });

    const diskMeta = JSON.parse(fs.readFileSync(projectFile, "utf8"));
    expect(diskMeta.name).toBe("Updated project");
    // A rename/save must not discard the candidate list: a later run still needs to migrate it.
    expect(diskMeta.routing).toEqual(legacyRouting);
  });

  test("writes a single reviewer target when the user explicitly changes the reviewer", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const legacyReviewer = {
      primary: { harness: "agy", model: "gemini-4-argon" },
      fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
    };
    fs.writeFileSync(projectFile, JSON.stringify({ ...project, routing: { reviewer: legacyReviewer } }));

    const chosen = { harness: "opencode", model: "chosen-reviewer" } as const;
    await updateProjectConfig(repoRoot, { routing: { reviewer: chosen } });

    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: chosen });
  });

  test("merges routing.summarizer/reviewer patches field-by-field without discarding the other", async () => {
    const { repoRoot } = makeTempGitRepo();
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const reviewer = { harness: "agy", model: "review-model", reasoningEffort: "high" } as const;
    const summarizer = { harness: "codex", model: "summary-model", reasoningEffort: "low" } as const;
    await initProject(repoRoot, { routing: { reviewer } });

    // Patching only summarizer keeps the saved reviewer.
    await updateProjectConfig(repoRoot, { routing: { summarizer } });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer, summarizer });
    expect(readProjectMeta(repoRoot).routing).toEqual({ reviewer, summarizer });

    // Patching only reviewer keeps the saved summarizer.
    const nextReviewer = { harness: "opencode", model: "other-reviewer" } as const;
    await updateProjectConfig(repoRoot, { routing: { reviewer: nextReviewer } });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer: nextReviewer, summarizer });
  });

  test("preserves routing.summarizer across legacy reviewer migration writes", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const summarizer = { harness: "codex", model: "summary-model" } as const;
    const legacyRouting = {
      reviewer: {
        primary: { harness: "agy", model: "gemini-4-argon" },
        fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
      },
      summarizer,
    };
    fs.writeFileSync(projectFile, JSON.stringify({ ...project, routing: legacyRouting }));

    // Reads collapse the legacy reviewer but keep the summarizer.
    expect(readProjectMeta(repoRoot).routing?.summarizer).toEqual(summarizer);

    // The fresh-install migration path rewrites routing as a single reviewer and must keep summarizer.
    const reviewer = { harness: "codex", model: "codex-auto-review" } as const;
    await updateProjectConfig(
      repoRoot,
      { routing: legacyRouting },
      { freshInstalledHarnesses: new Set(["codex"] as never) },
    );
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({ reviewer, summarizer });
  });

  test("keeps the raw legacy reviewer (with fallbacks) when only summarizer is patched", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".workbench", "project.json");
    const legacyReviewer = {
      primary: { harness: "agy", model: "gemini-4-argon" },
      fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
    } as const;
    fs.writeFileSync(projectFile, JSON.stringify({ ...project, routing: { reviewer: legacyReviewer } }));

    const summarizer = { harness: "codex", model: "summary-model", reasoningEffort: "low" } as const;
    await updateProjectConfig(repoRoot, { routing: { summarizer } });

    // The on-disk routing must keep the untouched legacy reviewer object intact
    // (fallbacks included) and only gain the summarizer; rebuilding from the
    // normalized read view would permanently delete the fallback candidates.
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({
      reviewer: legacyReviewer,
      summarizer,
    });
    // The read view still collapses legacy to its primary, now with summarizer.
    expect(readProjectMeta(repoRoot).routing).toEqual({ reviewer: legacyReviewer.primary, summarizer });

    // A second summarizer-only patch still preserves the legacy reviewer.
    const nextSummarizer = { harness: "opencode", model: "summary-2" } as const;
    await updateProjectConfig(repoRoot, { routing: { summarizer: nextSummarizer } });
    expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toEqual({
      reviewer: legacyReviewer,
      summarizer: nextSummarizer,
    });
  });

  test("selects the first installed legacy reviewer without treating the read default as a migration", () => {
    const primary = { harness: "agy", model: "gemini-4-argon" } as const;
    const fallbacks = [
      { harness: "codex", model: "codex-auto-review" },
      { harness: "qodercn", model: "Qwen4-Max" },
    ] as const;
    const legacy = { reviewer: { primary, fallbacks } };

    expect(validateProjectRoutingConfig(legacy)).toEqual({ reviewer: primary });
    expect(selectInstalledLegacyReviewer(legacy, new Set<HarnessId>(["codex", "qodercn"]))).toEqual(fallbacks[0]);
    expect(selectInstalledLegacyReviewer(legacy, new Set<HarnessId>(["qodercn"]))).toEqual(fallbacks[1]);
    expect(selectInstalledLegacyReviewer(legacy, new Set<HarnessId>(["agy", "codex"]))).toEqual(primary);
    expect(selectInstalledLegacyReviewer(legacy, new Set<HarnessId>(["opencode"]))).toBeNull();
  });

  test("provisions worktree directly, recycles idle clean worktrees, and remounts seamlessly", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);

    const task = await createTask(repoRoot, { title: "Pure Q&A" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    expect(wt.enabled).toBe(true);
    expect(wt.path).toBeTruthy();
    expect(fs.existsSync(wt.path!)).toBe(true);

    // Idle zero-change recycling after 24h cleans physical worktree.
    const recycled = await recycleIdleCleanWorktrees(repoRoot, {
      now: Date.now() + 48 * 3600 * 1000,
    });
    expect(recycled).toEqual([task.id]);
    expect(fs.existsSync(wt.path!)).toBe(false);

    // Next message transparently remounts worktree.
    const mounted = await ensureTaskWorktreeMounted(repoRoot, task.id);
    expect(mounted.remounted).toBe(true);
    expect(fs.existsSync(mounted.codeRoot)).toBe(true);

    // Dirty worktree is protected from silent cleanup unless forced.
    fs.writeFileSync(path.join(mounted.codeRoot, "src.ts"), "export const value = 2;\n", "utf8");
    const protectedCleanup = await cleanupTaskWorktree(repoRoot, task.id, { force: false });
    expect(protectedCleanup.cleaned).toBe(false);
    expect(protectedCleanup.hadUnsavedWork).toBe(true);

    // WIP checkpoint + rollback works cleanly.
    const wip1 = await commitTaskWipCheckpoint(repoRoot, task.id, "first edit");
    expect(wip1.committed).toBe(true);
    fs.writeFileSync(path.join(mounted.codeRoot, "src.ts"), "export const value = 999;\n", "utf8");
    await commitTaskWipCheckpoint(repoRoot, task.id, "bad edit");
    const checkpoints = listTaskWipCheckpoints(repoRoot, task.id);
    expect(checkpoints.length).toBe(2);

    await rollbackTaskToWipCheckpoint(repoRoot, task.id, wip1.commitHash!);
    expect(fs.readFileSync(path.join(mounted.codeRoot, "src.ts"), "utf8")).toContain("value = 2");
  });

  test("runs transparent checks (signal only) and merges worktree to main without hard gate blocking", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [{ id: "failcheck", name: "Failing Check", command: "exit 1", runOnAutoCheck: true }],
      },
    });

    const task = await createTask(repoRoot, { title: "Update value to 42" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    const sibling = await createTask(repoRoot, { title: "Clean sibling" });
    const siblingWt = await createTaskWorktree(repoRoot, sibling.id);

    fs.writeFileSync(path.join(wt.path!, "src.ts"), "export const value = 42;\n", "utf8");

    const checkSnap = await runTaskChecks(repoRoot, task.id, { postSystemMessage: true });
    expect(checkSnap.allPassed).toBe(false);

    const diff = await getTaskDiff(repoRoot, task.id);
    expect(diff.diffStats.filesChanged).toBe(1);
    expect(diff.observation.diff).toContain("+export const value = 42;");

    // Even with a failing check, developer can still merge directly (checks are signal, not hard gate).
    const { delivery, cascadeResults } = await mergeTaskToMain(repoRoot, task.id, {
      commitMessage: "feat: update value to 42",
    });
    expect(delivery.mode).toBe("local_merge");
    expect(fs.readFileSync(path.join(repoRoot, "src.ts"), "utf8")).toContain("value = 42");
    expect(fs.existsSync(wt.path!)).toBe(false);

    const closedDetail = getTask(repoRoot, task.id);
    expect(closedDetail.state.status).toBe("closed");

    // Clean sibling worktree is automatically fast-forwarded to new main HEAD.
    expect(cascadeResults.some((r) => r.taskId === sibling.id && r.status === "synced")).toBe(true);
    expect(fs.readFileSync(path.join(siblingWt.path!, "src.ts"), "utf8")).toContain("value = 42");

    // Closing a clean task silently cleans its worktree.
    await closeTask(repoRoot, sibling.id);
    const cleanRes = await cleanupTaskWorktree(repoRoot, sibling.id, { force: false });
    expect(cleanRes.cleaned).toBe(true);
    expect(fs.existsSync(siblingWt.path!)).toBe(false);
  });

  test("discovers portable SKILL.md files and indexes worktree files for @mentions", async () => {
    const { repoRoot } = makeTempGitRepo();
    const skillDir = path.join(repoRoot, ".agents", "skills", "refactor-helper");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: refactor-helper\ndescription: Helps clean up modules\n---\n# Instructions\nDo clean refactors.\n",
      "utf8",
    );

    const skills = discoverProjectSkills(repoRoot);
    const found = skills.find((s) => s.name === "refactor-helper");
    expect(found).toBeTruthy();
    expect(found?.source).toBe("project");
    expect(found?.description).toBe("Helps clean up modules");

    const files = listCodeRootFiles(repoRoot, "src");
    expect(files).toContain("src.ts");
  });
});
