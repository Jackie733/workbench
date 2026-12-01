import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { authorizeFastTrack, getRequirement, listRequirements, updateSpec, cancelRequirement } from "../../src/core/engine.ts";
import { projectRequirementSummary, toDetail, toSummary } from "../../src/core/engine/shared.ts";
import { readRequirementBundle } from "../../src/core/store.ts";
import { makeUiFixture } from "../helpers/ui_updates.ts";

describe("需求摘要复用领域结果", () => {
  let fixture: Awaited<ReturnType<typeof makeUiFixture>>;
  beforeAll(async () => { fixture = await makeUiFixture(); });
  afterAll(() => fixture.cleanup());
  test("列表与写响应使用同一投影，快照和子需求字段不改变投影语义", () => {
    const { root, detail } = fixture;
    const bundle = readRequirementBundle(root, detail.state.id);
    for (const hash of [null, "旧代码", "新代码"]) {
      expect(projectRequirementSummary(toDetail(bundle, hash))).toEqual(toSummary(bundle, hash));
      expect(projectRequirementSummary(getRequirement(root, detail.state.id, { currentCodeSnapshotHash: hash }))).toEqual(listRequirements(root, { scope: "all", currentCodeSnapshotHash: hash })[0]!);
    }
  });
  test("规范和阶段变化后摘要保持门禁、进度及完成状态一致", async () => {
    const { root, detail } = fixture;
    const updated = await updateSpec(root, detail.state.id, { title: "新标题", specMarkdown: "新规范", criteria: [{ id: "AC-1", description: "人工确认", kind: "manual", required: true, steps: "检查界面" }] });
    expect(projectRequirementSummary(updated)).toEqual(listRequirements(root, { scope: "all" })[0]!);
    const cancelled = await cancelRequirement(root, detail.state.id, { reason: "验证取消" });
    expect(projectRequirementSummary(cancelled)).toEqual(listRequirements(root, { scope: "cancelled" })[0]!);
  });
  test("投影保留已经确定的风险验收和交付完成结论", () => {
    for (const status of ["pending_delivery", "pending_wrapup", "complete", "unknown"] as const) {
      const result = projectRequirementSummary({ ...fixture.detail, completion: { status, reason: null }, state: { ...fixture.detail.state, stage: "done" } });
      expect(result.completion?.status).toBe(status);
      expect(result.needsDecision).toBe(fixture.detail.validity.needsDecision);
    }
  });
});
