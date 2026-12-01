import { beforeEach, describe, expect, test } from "bun:test";
import { shouldAutoSelectRequirement } from "../../src/web/state.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

describe("REQ-037 创建后默认选中抑制", () => {
  beforeEach(() => {
    useUiStore.setState({
      selectedId: null,
      activeProjectId: null,
      suppressDefaultSelection: false,
    });
  });

  test("无选中项、有默认候选且未抑制时才自动选中", () => {
    expect(
      shouldAutoSelectRequirement({
        projectReady: true,
        selectedId: null,
        defaultId: "REQ-001",
        suppressDefaultSelection: false,
      }),
    ).toBe(true);

    expect(
      shouldAutoSelectRequirement({
        projectReady: true,
        selectedId: null,
        defaultId: "REQ-001",
        suppressDefaultSelection: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSelectRequirement({
        projectReady: true,
        selectedId: "REQ-001",
        defaultId: "REQ-002",
        suppressDefaultSelection: false,
      }),
    ).toBe(false);
  });

  test("项目未就绪或没有默认候选时不会自动选中", () => {
    expect(
      shouldAutoSelectRequirement({
        projectReady: false,
        selectedId: null,
        defaultId: "REQ-001",
        suppressDefaultSelection: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoSelectRequirement({
        projectReady: true,
        selectedId: null,
        defaultId: null,
        suppressDefaultSelection: false,
      }),
    ).toBe(false);
  });

  test("手动选中需求会清除抑制标志", () => {
    const ui = useUiStore.getState();
    ui.setSuppressDefaultSelection(true);
    expect(useUiStore.getState().suppressDefaultSelection).toBe(true);

    ui.setSelectedId("REQ-001");
    expect(useUiStore.getState().suppressDefaultSelection).toBe(false);
    expect(useUiStore.getState().selectedId).toBe("REQ-001");
  });

  test("切换或新增项目会清除抑制标志", () => {
    const ui = useUiStore.getState();
    ui.setSuppressDefaultSelection(true);
    expect(useUiStore.getState().suppressDefaultSelection).toBe(true);

    ui.setActiveProjectId("proj-002");
    expect(useUiStore.getState().suppressDefaultSelection).toBe(false);
  });

  test("清空选中项不会清除抑制标志", () => {
    const ui = useUiStore.getState();
    ui.setSuppressDefaultSelection(true);
    ui.setSelectedId(null);
    expect(useUiStore.getState().suppressDefaultSelection).toBe(true);
  });
});
