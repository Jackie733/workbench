import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cancelRequirement,
  completeParentRequirement,
  createRequirement,
  getRequirement,
  getRequirementDiff,
  initProject,
  listRequirements,
  reopenRequirement,
} from "../../src/core/engine.ts";
import { pendingDeliverySettlement } from "../../src/core/completion.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import { mutateRequirement } from "../../src/core/store.ts";
import type { RequirementState } from "../../src/core/types.ts";
import { createOrReuseWorktree } from "../../src/core/worktree.ts";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-parent-complete-"));
  dirs.push(dir);
  return dir;
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function initGitProject(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Workbench Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
}

async function markChildComplete(root: string, id: string, seq: number): Promise<void> {
  const state = getRequirement(root, id).state;
  const acceptedAt = Date.now() + seq;
  await mutateRequirement(root, id, state.revision, ({ state }) => ({
    state: {
      ...state,
      stage: "done",
      lastFeedback: null,
      needsHuman: null,
      acceptance: {
        acceptedAt,
        specHash: state.specHash,
        codeSnapshotHash: sha(`child-${id}-${seq}`),
        verificationIds: [],
      },
      deliverySettlement: {
        ...pendingDeliverySettlement(acceptedAt),
        mode: "local",
        targetBranch: "main",
        landedCommit: sha(`landed-${id}`).slice(0, 40),
        landedAt: acceptedAt + 1,
      },
    } satisfies RequirementState,
  }));
}

async function setupParentWithChildren(
  root: string,
  options: { complete?: number; cancelled?: number; pending?: number } = {},
): Promise<{ parentId: string; children: string[] }> {
  await initProject(root, { privacyMode: "local" });
  const parent = await createRequirement(root, { goal: "父需求聚合收口" });
  const children: string[] = [];
  const total = (options.complete ?? 0) + (options.cancelled ?? 0) + (options.pending ?? 0);
  for (let index = 0; index < total; index++) {
    const child = await createRequirement(root, {
      goal: `子需求 ${index + 1}`,
      parentId: parent.state.id,
    });
    children.push(child.state.id);
  }
  for (let index = 0; index < (options.complete ?? 0); index++) {
    await markChildComplete(root, children[index]!, index + 1);
  }
  for (let index = 0; index < (options.cancelled ?? 0); index++) {
    await cancelRequirement(root, children[(options.complete ?? 0) + index]!, { reason: "取消子需求" });
  }
  return { parentId: parent.state.id, children };
}

describe("父需求聚合收口", () => {
  test("未全部完成时拒绝并列出未完成子需求", async () => {
    const root = makeTempProject();
    const { parentId, children } = await setupParentWithChildren(root, { complete: 1, pending: 1 });

    const error = await completeParentRequirement(root, parentId).catch((err) => err);
    expect(error).toMatchObject({ code: "invalid_transition" });
    expect(error.details.reason).toBe("children_incomplete");
    expect(error.details.pendingIds).toEqual([children[1]!]);
    expect(getRequirement(root, parentId).state.stage).toBe("planning");
  });

  test("全部有效子需求完成（含取消子需求）时收口并持久化聚合记录", async () => {
    const root = makeTempProject();
    const { parentId, children } = await setupParentWithChildren(root, { complete: 2, cancelled: 1 });

    const detail = await completeParentRequirement(root, parentId, { note: "全部子需求已交付" });

    expect(detail.state.stage).toBe("done");
    expect(detail.completion?.status).toBe("complete");
    expect(detail.state.acceptance?.aggregate).toMatchObject({
      childIds: [children[0]!, children[1]!].sort(),
      cancelledChildIds: [children[2]!],
    });
    expect(detail.state.acceptance?.aggregate?.completedAt).toBe(detail.state.acceptance?.acceptedAt);
    expect(detail.state.acceptance?.codeSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(detail.state.acceptance?.aggregate?.evidenceHash).toBe(detail.state.acceptance?.codeSnapshotHash);
    expect(detail.state.acceptance?.note).toBe("全部子需求已交付");
    expect(detail.state.deliverySettlement ?? null).toBeNull();
    expect(detail.state.timeline.at(-1)?.kind).toBe("parent_completed");
    expect(detail.state.timeline.at(-1)?.actor).toBe("human");
  });

  test("收口后移出活跃列表、进入已完成，并以聚合上下文展示证据与 Diff", async () => {
    const root = makeTempProject();
    const { parentId } = await setupParentWithChildren(root, { complete: 1 });

    const before = getRequirement(root, parentId);
    expect(before.parentAggregate?.ready).toBe(true);
    expect(before.validity.banner.primaryAction?.id).toBe("complete_parent");

    await completeParentRequirement(root, parentId);

    expect(listRequirements(root, { scope: "active" }).some((item) => item.id === parentId)).toBe(false);
    expect(listRequirements(root, { scope: "done" }).some((item) => item.id === parentId)).toBe(true);

    const after = getRequirement(root, parentId);
    expect(after.validity.evidenceContext).toBe("aggregated");
    expect(after.validity.aggregateClose?.childIds).toHaveLength(1);
    expect(after.validity.provenance.reasonKey).toBe("core.evidence.aggregateClose");
    const diff = await getRequirementDiff(root, parentId);
    expect(diff.context).toBe("aggregated");
    expect(diff.reasonKey).toBe("core.diff.aggregateClose");
    expect(diff.observation).toBeNull();
  });

  test("无子需求或全部子需求被取消时分别拒绝", async () => {
    const lonelyRoot = makeTempProject();
    await initProject(lonelyRoot, { privacyMode: "local" });
    const lonely = await createRequirement(lonelyRoot, { goal: "没有子需求" });
    const noChildren = await completeParentRequirement(lonelyRoot, lonely.state.id).catch((err) => err);
    expect(noChildren.details.reason).toBe("no_children");

    const root = makeTempProject();
    const { parentId } = await setupParentWithChildren(root, { cancelled: 1 });
    const allCancelled = await completeParentRequirement(root, parentId).catch((err) => err);
    expect(allCancelled.details.reason).toBe("no_completed_child");
  });

  test("运行中的任务或脏沙箱阻止收口且父需求状态不变", async () => {
    const root = makeTempProject();
    const { parentId } = await setupParentWithChildren(root, { complete: 1 });
    const before = getRequirement(root, parentId).state;

    const activeRuns = await completeParentRequirement(root, parentId, {
      activeRunIds: ["run-1"],
    }).catch((err) => err);
    expect(activeRuns.details).toMatchObject({ reason: "active_runs", runIds: ["run-1"] });

    const dirtySandbox = await completeParentRequirement(root, parentId, {
      sandbox: { hasUnsavedWork: true, aheadCount: 2, dirtyFiles: ["src/a.ts"] },
    }).catch((err) => err);
    expect(dirtySandbox.details).toMatchObject({
      reason: "dirty_sandbox",
      dirtyFiles: ["src/a.ts"],
      aheadCount: 2,
    });

    const after = getRequirement(root, parentId).state;
    expect(after.stage).toBe(before.stage);
    expect(after.acceptance).toBeNull();
    expect(after.revision).toBe(before.revision);
  });

  test("等待项目锁期间沙箱变脏时拒绝收口且状态与修订号不变", async () => {
    const previousHubDir = process.env.WORKBENCH_HUB_DIR;
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-parent-complete-hub-"));
    dirs.push(hubDir);
    process.env.WORKBENCH_HUB_DIR = hubDir;
    try {
      const root = makeTempProject();
      initGitProject(root);
      const { parentId } = await setupParentWithChildren(root, { complete: 1 });
      const sandbox = await createOrReuseWorktree(root, parentId);
      const before = getRequirement(root, parentId).state;

      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let markLockHeld!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        markLockHeld = resolve;
      });
      const lockHolder = withProjectWriteLock(root, async () => {
        markLockHeld();
        await lockReleased;
      });
      await lockHeld;

      // 锁外采集的沙箱事实为干净；等待项目锁期间再写入本地改动。
      const attempt = completeParentRequirement(root, parentId, {
        expectedRevision: before.revision,
        sandbox: { hasUnsavedWork: false, aheadCount: 0, dirtyFiles: [] },
      });
      fs.writeFileSync(path.join(sandbox.worktreePath, "app.ts"), "export const dirtyDuringWait = true;\n");
      releaseLock();
      await lockHolder;

      const error = await attempt.catch((err) => err);
      expect(error).toMatchObject({ code: "invalid_transition" });
      expect(error.details).toMatchObject({
        reason: "dirty_sandbox",
        dirtyFiles: ["app.ts"],
      });

      const after = getRequirement(root, parentId).state;
      expect(after.stage).toBe(before.stage);
      expect(after.acceptance).toBeNull();
      expect(after.revision).toBe(before.revision);
    } finally {
      if (previousHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
      else process.env.WORKBENCH_HUB_DIR = previousHubDir;
    }
  });

  test("重开后清除聚合记录并重新出现收口入口", async () => {
    const root = makeTempProject();
    const { parentId } = await setupParentWithChildren(root, { complete: 1 });
    await completeParentRequirement(root, parentId);

    const reopened = await reopenRequirement(root, parentId, { reason: "继续处理父需求" });
    expect(reopened.state.stage).toBe("planning");
    expect(reopened.state.acceptance).toBeNull();
    expect(reopened.completion?.status).toBe("not_accepted");

    const again = getRequirement(root, parentId);
    expect(again.parentAggregate?.ready).toBe(true);
    expect(again.validity.banner.primaryAction?.id).toBe("complete_parent");
  });
});
