import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequirement, initProject } from "../../src/core/engine.ts";
import { projectRequirementSummary } from "../../src/core/engine/shared.ts";
import type { RequirementDetail } from "../../src/core/types.ts";

export async function makeUiFixture() {
  const root = mkdtempSync(join(tmpdir(), "wb-ui-update-"));
  await initProject(root, { name: "界面更新测试", privacyMode: "local" });
  const detail = await createRequirement(root, { goal: "验证服务端响应即时显示", title: "原需求" });
  return { root, detail, summary: projectRequirementSummary(detail), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function nextDetail(detail: RequirementDetail, patch: Partial<RequirementDetail["state"]> = {}): RequirementDetail {
  return { ...detail, state: { ...detail.state, revision: detail.state.revision + 1, updatedAt: detail.state.updatedAt + 100, ...patch } };
}
