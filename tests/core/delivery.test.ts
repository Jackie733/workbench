import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acceptRequirement,
  approveDesign,
  createRequirement,
  deliverRequirement,
  getRequirement,
  getRequirementDeliveryPreview,
  getRequirementDiff,
  initProject,
  propose,
  listRequirements,
  recordDeliverySettlement,
  reconcileRequirementDelivery,
  reopenRequirement,
  updateProjectConfig,
} from "../../src/core/engine.ts";
import { observeGitSnapshot } from "../../src/core/git.ts";
import { runVerification } from "../../src/core/runner.ts";
import { acceptanceSnapshotPath } from "../../src/core/store.ts";
import { atomicWriteJson } from "../../src/core/fs.ts";
const tempDirs: string[] = [];
const origHubEnv = process.env.WORKBENCH_HUB_DIR;

function makeGitRepo(prefix = "wb-delivery-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeTempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-delivery-hub-"));
  tempDirs.push(dir);
  process.env.WORKBENCH_HUB_DIR = dir;
  return dir;
}

afterEach(() => {
  if (origHubEnv === undefined) delete process.env.WORKBENCH_HUB_DIR;
  else process.env.WORKBENCH_HUB_DIR = origHubEnv;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("post-acceptance Git delivery wrap-up", () => {
  test("previews candidate files, commits only selected files without sweeping unrelated staged edits, and preserves acceptance snapshot", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    await initProject(repo, { name: "DeliveryRepo", privacyMode: "local" });

    await createRequirement(repo, {
      goal: "Add delivery feature",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Delivery design", actor: "agent" });
    const baseSnap = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: baseSnap });

    // Active requirement cannot be delivered yet
    const activePreview = await getRequirementDeliveryPreview(repo, "REQ-001");
    expect(activePreview.canCommit).toBe(false);

    // Edit feature files and verify + accept
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(repo, "feature.ts"), "export const feature = true;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    const done = await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });
    const snapshotFile = path.join(repo, acceptanceSnapshotPath("REQ-001", done.state.acceptance!.snapshot!.id));
    expect(done.completion?.status).toBe("pending_delivery");
    expect(listRequirements(repo, { scope: "done" })).toEqual([]);
    expect(listRequirements(repo, { scope: "active" }).map((item) => item.id)).toEqual(["REQ-001"]);
    const snapshotBytesBefore = fs.readFileSync(snapshotFile, "utf8");

    // Introduce an unrelated staged file AFTER acceptance
    fs.writeFileSync(path.join(repo, "unrelated.ts"), "export const unrelated = 1;\n");
    execFileSync("git", ["add", "unrelated.ts"], { cwd: repo, stdio: "ignore" });

    const preview = await getRequirementDeliveryPreview(repo, "REQ-001");
    expect(preview.canCommit).toBe(true);
    expect(preview.candidates.find((c) => c.path === "app.ts")?.inAcceptedSnapshot).toBe(true);
    expect(preview.candidates.find((c) => c.path === "feature.ts")?.inAcceptedSnapshot).toBe(true);
    expect(preview.candidates.find((c) => c.path === "unrelated.ts")?.inAcceptedSnapshot).toBe(false);

    // Reject path traversal / .workbench paths / revision mismatch
    await expect(
      deliverRequirement(repo, "REQ-001", {
        files: [".workbench/items/REQ-001/state.json"],
        commitMessage: "bad path",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await expect(
      deliverRequirement(repo, "REQ-001", {
        files: ["app.ts"],
        commitMessage: "wrong rev",
        expectedRevision: done.state.revision - 1,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });

    // Commit ONLY the accepted feature files
    const delivered = await deliverRequirement(repo, "REQ-001", {
      files: ["app.ts", "feature.ts"],
      commitMessage: "feat(req-001): add delivery feature",
      expectedRevision: done.state.revision,
      note: "Merged cleanly",
    });

    expect(delivered.delivery.files).toEqual(["app.ts", "feature.ts"]);
    expect(delivered.delivery.commitMessage).toBe("feat(req-001): add delivery feature");
    expect(delivered.detail.state.delivery?.commitHash).toBe(delivered.delivery.commitHash);
    expect(delivered.detail.completion?.status).toBe("complete");
    expect(listRequirements(repo, { scope: "done" }).map((item) => item.id)).toEqual(["REQ-001"]);
    expect(listRequirements(repo, { scope: "active" })).toEqual([]);

    // Verify git HEAD contains ONLY app.ts and feature.ts, while unrelated.ts remains staged
    const committedFiles = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .sort();
    expect(committedFiles).toEqual(["app.ts", "feature.ts"]);

    const remainingStatus = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim();
    expect(remainingStatus).toBe("A  unrelated.ts");

    // Acceptance snapshot remains untouched & byte-stable
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(snapshotBytesBefore);
    const frozenDiff = await getRequirementDiff(repo, "REQ-001");
    expect(frozenDiff.context).toBe("accepted");
    expect(frozenDiff.observation?.files.map((f) => f.path)).toEqual(["app.ts", "feature.ts"]);

    // Reopening clears delivery state while preserving timeline history
    const reopened = await reopenRequirement(repo, "REQ-001", {
      reason: "Follow-up",
      expectedRevision: delivered.detail.state.revision,
    });
    expect(reopened.state.delivery).toBeNull();
    expect(reopened.state.deliverySettlement).toBeNull();
    expect(reopened.completion?.status).toBe("not_accepted");
    expect(getRequirement(repo, "REQ-001").state.timeline.some((e) => e.kind === "delivered")).toBe(true);
  }, 20_000);

  test("infers remote integration base branch when ahead >= 10 commits and supports explicit feature branchName", async () => {
    makeTempHub();
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "wb-delivery-remote-"));
    tempDirs.push(remote);
    execFileSync("git", ["init", "--bare"], { cwd: remote, stdio: "ignore" });

    const repo = makeGitRepo();
    execFileSync("git", ["branch", "-M", "master"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "master"], { cwd: repo, stdio: "ignore" });

    // Create a shared integration branch (newMiddle) 12 commits ahead of master and push it
    execFileSync("git", ["checkout", "-b", "newMiddle"], { cwd: repo, stdio: "ignore" });
    for (let i = 1; i <= 12; i++) {
      fs.writeFileSync(path.join(repo, `hist-${i}.txt`), `commit ${i}\n`);
      execFileSync("git", ["add", `hist-${i}.txt`], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", `hist ${i}`], { cwd: repo, stdio: "ignore" });
    }
    execFileSync("git", ["push", "-u", "origin", "newMiddle"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, { name: "MonorepoService", privacyMode: "local" });
    await createRequirement(repo, {
      goal: "Only ship citation change to newMiddle",
      criteria: [{ id: "AC-1", description: "lint ok", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Citation fix", actor: "agent" });
    const baseSnap = await observeGitSnapshot(repo);
    await approveDesign(repo, "REQ-001", { baseline: baseSnap });

    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 3;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accSnap = await observeGitSnapshot(repo);
    const done = await acceptRequirement(repo, "REQ-001", { currentCodeSnapshotHash: accSnap!.fingerprint });

    const preview = await getRequirementDeliveryPreview(repo, "REQ-001");
    expect(preview.baseBranch).toBe("newMiddle");
    expect(preview.aheadCommitsCount).toBe(0);
    expect(preview.suggestedBranch).toBe("feat/req-001");
  });

  test("feature commits remain active until target landing is verified; legacy evidence and stale acceptance are conservative", async () => {
    makeTempHub();
    const repo = makeGitRepo();
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "feat/completion"], { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, ".workbench"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".workbench/tracked-metadata.txt"), "metadata is not business code\n");
    execFileSync("git", ["add", ".workbench/tracked-metadata.txt"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "track metadata"], { cwd: repo, stdio: "ignore" });
    await initProject(repo);
    await createRequirement(repo, {
      goal: "Complete only after target landing",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Delivery" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 42;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accepted = await acceptRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await observeGitSnapshot(repo))!.fingerprint,
    });
    const delivered = await deliverRequirement(repo, "REQ-001", {
      files: ["app.ts"], commitMessage: "feat: accepted change",
    });
    expect(delivered.detail.completion?.status).toBe("pending_delivery");
    expect(listRequirements(repo, { scope: "done" })).toEqual([]);
    await expect(recordDeliverySettlement(repo, "REQ-001", {
      settlement: { ...delivered.detail.state.deliverySettlement!, acceptedAt: accepted.state.acceptance!.acceptedAt - 1 },
    })).rejects.toMatchObject({ code: "revision_conflict" });

    const statePath = path.join(repo, ".workbench/items/REQ-001/state.json");
    const legacy = { ...getRequirement(repo, "REQ-001").state };
    delete legacy.deliverySettlement;
    atomicWriteJson(statePath, legacy);
    expect(getRequirement(repo, "REQ-001").completion?.status).toBe("unknown");
    await expect(reconcileRequirementDelivery(repo, "REQ-001")).rejects.toMatchObject({ code: "acceptance_gate_failed" });
    expect(listRequirements(repo, { scope: "active" }).map((item) => item.id)).toEqual(["REQ-001"]);

    execFileSync("git", ["checkout", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["merge", "--ff-only", "feat/completion"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "scratch.txt"), "unrelated local work\n");
    const completed = await reconcileRequirementDelivery(repo, "REQ-001", { expectedRevision: legacy.revision });
    expect(completed.completion?.status).toBe("complete");
    expect(completed.state.acceptance).toEqual(accepted.state.acceptance);
    expect(fs.readFileSync(path.join(repo, "scratch.txt"), "utf8")).toBe("unrelated local work\n");
    expect(listRequirements(repo, { scope: "active" })).toEqual([]);
    expect(listRequirements(repo, { scope: "done" }).map((item) => item.id)).toEqual(["REQ-001"]);
  });
});

describe("reviewed delivery evidence gates", () => {
  async function acceptedRepo(branch = "main", changed = true) {
    makeTempHub();
    const repo = makeGitRepo();
    execFileSync("git", ["branch", "-M", branch], { cwd: repo, stdio: "ignore" });
    await initProject(repo);
    await createRequirement(repo, {
      goal: "Deliver exactly the accepted content",
      criteria: [{ id: "AC-1", description: "passes", required: true, command: "echo ok" }],
    });
    await propose(repo, "REQ-001", { designMarkdown: "# Accepted delivery" });
    await approveDesign(repo, "REQ-001", { baseline: await observeGitSnapshot(repo) });
    if (changed) fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    await runVerification(repo, "REQ-001", { command: "echo ok", criterionIds: ["AC-1"] });
    const accepted = await acceptRequirement(repo, "REQ-001", {
      currentCodeSnapshotHash: (await observeGitSnapshot(repo))!.fingerprint,
    });
    return { repo, accepted };
  }

  for (const snapshotKind of ["legacy", "empty"] as const) {
    test(`direct delivery rejects unaccepted content with a ${snapshotKind} acceptance snapshot`, async () => {
      const { repo, accepted } = await acceptedRepo("main", snapshotKind === "legacy");
      if (snapshotKind === "legacy") {
        const legacy = { ...accepted.state, acceptance: { ...accepted.state.acceptance! } };
        delete legacy.acceptance.snapshot;
        atomicWriteJson(path.join(repo, ".workbench/items/REQ-001/state.json"), legacy);
      }
      const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 999;\n");
      await expect(deliverRequirement(repo, "REQ-001", {
        files: ["app.ts"], commitMessage: "must not commit unaccepted work",
      })).rejects.toMatchObject({ code: "acceptance_gate_failed" });
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe(before);
      expect(getRequirement(repo, "REQ-001").state.delivery).toBeFalsy();
      expect(getRequirement(repo, "REQ-001").completion?.status).not.toBe("complete");
      if (snapshotKind === "legacy") {
        fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
        const delivered = await deliverRequirement(repo, "REQ-001", {
          files: ["app.ts"], commitMessage: "deliver verified legacy acceptance",
        });
        expect(delivered.detail.completion?.status).toBe("complete");
      }
    });
  }

  for (const branch of ["feature/payment", "alice/topic"]) {
    test(`does not infer ${branch} as a target without independent evidence`, async () => {
      const { repo } = await acceptedRepo(branch);
      const delivered = await deliverRequirement(repo, "REQ-001", {
        files: ["app.ts"], commitMessage: "accepted feature commit",
      });
      expect(delivered.detail.completion?.status).toBe("pending_delivery");
      expect(delivered.detail.state.deliverySettlement?.targetBranch).toBeNull();
      await expect(reconcileRequirementDelivery(repo, "REQ-001")).rejects.toMatchObject({ code: "acceptance_gate_failed" });
      await updateProjectConfig(repo, {
        github: { repo: "example/project", defaultBaseBranch: branch },
      });
      expect((await reconcileRequirementDelivery(repo, "REQ-001")).completion?.status).toBe("complete");
    });
  }

  test("reconciliation permits unrelated target changes but rejects reverted accepted content", async () => {
    const { repo } = await acceptedRepo();
    const delivered = await deliverRequirement(repo, "REQ-001", {
      files: ["app.ts"], commitMessage: "accepted feature",
    });
    const statePath = path.join(repo, ".workbench/items/REQ-001/state.json");
    const withoutSettlement = { ...delivered.detail.state };
    delete withoutSettlement.deliverySettlement;
    atomicWriteJson(statePath, withoutSettlement);
    fs.writeFileSync(path.join(repo, "other.ts"), "export const other = true;\n");
    execFileSync("git", ["add", "other.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "unrelated target change"], { cwd: repo, stdio: "ignore" });
    expect((await reconcileRequirementDelivery(repo, "REQ-001")).completion?.status).toBe("complete");
    const afterReconcile = { ...getRequirement(repo, "REQ-001").state };
    delete afterReconcile.deliverySettlement;
    atomicWriteJson(statePath, afterReconcile);
    execFileSync("git", ["revert", "--no-edit", delivered.delivery.commitHash], { cwd: repo, stdio: "ignore" });
    await expect(reconcileRequirementDelivery(repo, "REQ-001")).rejects.toMatchObject({ code: "acceptance_gate_failed" });
    expect(getRequirement(repo, "REQ-001").completion?.status).toBe("unknown");
    expect(listRequirements(repo, { scope: "done" })).toEqual([]);
  });
});
