import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { RequirementDetail } from "../../src/core/types.ts";
import { api } from "../../src/web/api.ts";
import { submitParentComplete } from "../../src/web/queries/requirement_submissions.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const initialUi = useUiStore.getState();
const initialStream = useStreamStore.getState();
const spies: Array<{ mockRestore(): void }> = [];

function parentDetail(): RequirementDetail {
  return {
    state: {
      id: "REQ-064",
      revision: 7,
      criteria: [
        { id: "AC-1", description: "必需命令", required: true, command: "echo ok" },
        { id: "AC-2", description: "可选总回归命令", required: false, command: "exit 1" },
      ],
    },
  } as unknown as RequirementDetail;
}

beforeEach(() => {
  useStreamStore.setState(initialStream, true);
  useUiStore.setState({ ...initialUi, activeProjectId: "proj-1", busy: false, modal: null }, true);
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  useStreamStore.setState(initialStream, true);
  useUiStore.setState(initialUi, true);
});

describe("父需求收口前总回归", () => {
  test("可选总回归命令失败时不会继续调用收口接口", async () => {
    const detail = parentDetail();
    const verifySpy = spyOn(api, "verify").mockResolvedValue({
      detail: { ...detail, state: { ...detail.state, revision: 8 } },
      runs: [
        { passed: true, criterionIds: ["AC-1"] },
        { passed: false, criterionIds: ["AC-2"] },
      ],
    } as unknown as Awaited<ReturnType<typeof api.verify>>);
    const completeSpy = spyOn(api, "completeParent").mockResolvedValue({
      detail,
    } as unknown as Awaited<ReturnType<typeof api.completeParent>>);
    spies.push(verifySpy, completeSpy);

    await submitParentComplete(detail, "收口备注", { runVerification: true });

    expect(verifySpy).toHaveBeenCalledWith("REQ-064", { all: true, purpose: "parent_close" }, "proj-1");
    expect(completeSpy).not.toHaveBeenCalled();
  });

  test("总回归全部通过后才会以最新修订号调用收口接口", async () => {
    const detail = parentDetail();
    const verifySpy = spyOn(api, "verify").mockResolvedValue({
      detail: { ...detail, state: { ...detail.state, revision: 9 } },
      runs: [
        { passed: true, criterionIds: ["AC-1"] },
        { passed: true, criterionIds: ["AC-2"] },
      ],
    } as unknown as Awaited<ReturnType<typeof api.verify>>);
    const completeSpy = spyOn(api, "completeParent").mockResolvedValue({
      detail,
    } as unknown as Awaited<ReturnType<typeof api.completeParent>>);
    spies.push(verifySpy, completeSpy);

    await submitParentComplete(detail, "收口备注", { runVerification: true });

    expect(completeSpy).toHaveBeenCalledWith(
      "REQ-064",
      { expectedRevision: 9, note: "收口备注" },
      "proj-1",
    );
  });
});
