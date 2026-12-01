import { describe, expect, test } from "bun:test";
import {
  countHubAttention,
  formatAttentionDocumentTitle,
  isAttentionRequirementVisible,
  parseAttentionEvent,
  resolveAttentionDelivery,
  resolveAttentionProjectId,
} from "../../src/web/notifications/attention.ts";

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "requirement.attention",
    root: "/repo/workbench",
    requirementId: "REQ-038",
    title: "Web 端流程节点提醒",
    runId: "RUN-1",
    action: "design",
    at: 1_796_090_000_000,
    attention: {
      stage: "planning",
      reasonKey: "core.decision.awaitingApproval",
      reason: "方案待批准",
      reasonParams: { version: 2, count: 4 },
      blocking: false,
      signature: "planning|core.decision.awaitingApproval|方案待批准",
    },
    ...overrides,
  };
}

describe("parseAttentionEvent", () => {
  test("accepts a well-formed attention frame", () => {
    const notice = parseAttentionEvent(makeEvent({ projectId: "proj-a" }));
    expect(notice).not.toBeNull();
    expect(notice!.projectId).toBe("proj-a");
    expect(notice!.root).toBe("/repo/workbench");
    expect(notice!.requirementId).toBe("REQ-038");
    expect(notice!.title).toBe("Web 端流程节点提醒");
    expect(notice!.attention.stage).toBe("planning");
    expect(notice!.attention.reasonKey).toBe("core.decision.awaitingApproval");
    expect(notice!.attention.reasonParams).toEqual({ version: 2, count: 4 });
  });

  test("ignores unrelated and malformed frames", () => {
    expect(parseAttentionEvent({ type: "agent.run.finished" })).toBeNull();
    expect(parseAttentionEvent(makeEvent({ requirementId: "BUG-1" }))).toBeNull();
    expect(parseAttentionEvent(makeEvent({ requirementId: undefined }))).toBeNull();
    expect(parseAttentionEvent(makeEvent({ attention: null }))).toBeNull();
    expect(parseAttentionEvent(makeEvent({ attention: { stage: "planning", signature: "" } }))).toBeNull();
    expect(parseAttentionEvent(makeEvent({ attention: { stage: "unknown", signature: "s" } }))).toBeNull();
  });

  test("fills readable defaults for missing reason fields and non-boolean blocking", () => {
    const notice = parseAttentionEvent(
      makeEvent({
        title: undefined,
        attention: { stage: "coding", signature: "sig", blocking: "yes" },
      }),
    );
    expect(notice!.title).toBe("REQ-038");
    expect(notice!.attention.reasonKey).toBe("core.decision.blocked");
    expect(notice!.attention.reason).toBe("已阻塞");
    expect(notice!.attention.blocking).toBe(false);
  });
});

describe("attention project resolution", () => {
  const projects = [
    { id: "proj-a", root: "/repo/a" },
    { id: "proj-b", root: "/repo/b" },
  ];

  test("prefers a known projectId, then falls back to root, otherwise null", () => {
    expect(resolveAttentionProjectId("proj-b", "/repo/a", projects)).toBe("proj-b");
    expect(resolveAttentionProjectId("missing", "/repo/b", projects)).toBe("proj-b");
    expect(resolveAttentionProjectId("missing", "/repo/c", projects)).toBeNull();
    expect(resolveAttentionProjectId(undefined, undefined, projects)).toBeNull();
  });
});

describe("visible detail suppression", () => {
  const base = {
    mainView: "workspace",
    activeProjectId: "proj-a",
    selectedId: "REQ-038",
    projectId: "proj-a",
    requirementId: "REQ-038",
  };

  test("suppresses only the same visible requirement in the same workspace project", () => {
    expect(isAttentionRequirementVisible(base)).toBe(true);
    expect(isAttentionRequirementVisible({ ...base, mainView: "insights" })).toBe(false);
    expect(isAttentionRequirementVisible({ ...base, activeProjectId: "proj-b" })).toBe(false);
    expect(isAttentionRequirementVisible({ ...base, selectedId: "REQ-001" })).toBe(false);
    expect(isAttentionRequirementVisible({ ...base, projectId: null })).toBe(false);
  });
});

describe("resolveAttentionDelivery", () => {
  const active = { pageVisible: true, pageFocused: true, desktopReady: true };
  const background = { pageVisible: false, pageFocused: false, desktopReady: true };
  const coordinated = { connected: true, coordinationReady: true };

  test("active page uses an in-page toast", () => {
    expect(
      resolveAttentionDelivery({
        ...active,
        ...coordinated,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("toast");
    expect(
      resolveAttentionDelivery({
        ...active,
        ...coordinated,
        sameDetailVisible: true,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("none");
  });

  test("background online coordinated tab enters the system delivery path", () => {
    expect(
      resolveAttentionDelivery({
        ...background,
        ...coordinated,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("system");
  });

  test("background disconnected or uncoordinated tab never claims a system notification", () => {
    expect(
      resolveAttentionDelivery({
        ...background,
        ...coordinated,
        connected: false,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("none");
    expect(
      resolveAttentionDelivery({
        ...background,
        ...coordinated,
        coordinationReady: false,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("toast");
  });

  test("an online visible focused peer suppresses the system notification", () => {
    expect(
      resolveAttentionDelivery({
        ...background,
        ...coordinated,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: true,
      }),
    ).toBe("none");
  });

  test("background without desktop support falls back to the in-page toast", () => {
    expect(
      resolveAttentionDelivery({
        ...background,
        ...coordinated,
        desktopReady: false,
        sameDetailVisible: false,
        anyVisibleFocusedPeer: false,
      }),
    ).toBe("toast");
  });
});

describe("tab title formatting", () => {
  test("counts decisions across projects and restores the default title at zero", () => {
    expect(countHubAttention([{ decisionCount: 1 }, { decisionCount: 2 }, {}])).toBe(3);
    expect(countHubAttention([])).toBe(0);
    expect(formatAttentionDocumentTitle(2, "zh-CN")).toBe("(2) 待你介入 · Workbench");
    expect(formatAttentionDocumentTitle(2, "en")).toBe("(2) Needs attention · Workbench");
    expect(formatAttentionDocumentTitle(0, "zh-CN")).toContain("Workbench");
    expect(formatAttentionDocumentTitle(0, "zh-CN")).not.toContain("待你介入");
  });
});
