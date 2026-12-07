import { describe, expect, test } from "bun:test";
import type { RequirementSummary } from "../../src/core/types.ts";
import {
  completionLabel,
  filterRequirementsByScope,
  progressDetail,
  findActiveRequirementRun,
  groupHubProjects,
  isManualChecklistCriterion,
  orderUnifiedRequirements,
  partitionPendingDecisions,
  pickDefaultRequirementId,
  sortHubProjects,
  type RequirementRunLike,
  type SortableProjectLike,
} from "../../src/web/state.ts";

function summary(id: string, extra: Partial<RequirementSummary> = {}): RequirementSummary {
  return {
    id,
    title: `需求 ${id}`,
    stage: "coding",
    track: "plan_first",
    tier: "standard",
    revision: 1,
    designVersion: 1,
    criteriaCount: 1,
    requiredTotal: 1,
    requiredPassed: 1,
    needsDecision: true,
    decisionReason: "待审查/验收",
    decisionReasonKey: "core.decision.reviewPending",
    progressText: "",
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function run(requirementId: string, extra: Partial<RequirementRunLike> = {}): RequirementRunLike {
  return { requirementId, status: "running", action: "review", harness: "codex", model: "gpt-6.2-sol", projectId: "proj-a", ...extra };
}

describe("首页待拍板与 Agent 运行态分组", () => {
  test("同项目运行中的 review 会从待拍板中移除", () => {
    const item = summary("REQ-001");
    const { humanPending, agentProcessing } = partitionPendingDecisions([item], [run("REQ-001")], "proj-a");
    expect(humanPending).toEqual([]);
    expect(agentProcessing).toEqual([item]);
  });

  test("已结束的运行或跨项目运行不影响待拍板判定", () => {
    const item = summary("REQ-001");
    const { humanPending, agentProcessing } = partitionPendingDecisions(
      [item],
      [run("REQ-001", { status: "succeeded" }), run("REQ-001", { projectId: "proj-b" })],
      "proj-a",
    );
    expect(humanPending).toEqual([item]);
    expect(agentProcessing).toEqual([]);
  });

  test("运行中的只读咨询 ask 仍保留待拍板", () => {
    const item = summary("REQ-001");
    const { humanPending, agentProcessing } = partitionPendingDecisions(
      [item],
      [run("REQ-001", { action: "ask" })],
      "proj-a",
    );
    expect(humanPending).toEqual([item]);
    expect(agentProcessing).toEqual([]);
  });

  test("同一需求的多个运行记录中仅运行中的非 ask 动作生效", () => {
    const item = summary("REQ-001");
    const askOnly = partitionPendingDecisions(
      [item],
      [run("REQ-001", { action: "review", status: "succeeded" }), run("REQ-001", { action: "ask" })],
      "proj-a",
    );
    expect(askOnly.humanPending).toEqual([item]);

    const implementRunning = partitionPendingDecisions(
      [item],
      [run("REQ-001", { action: "review", status: "failed" }), run("REQ-001", { action: "implement" })],
      "proj-a",
    );
    expect(implementRunning.humanPending).toEqual([]);
    expect(implementRunning.agentProcessing).toEqual([item]);
  });

  test("分组忽略不需要决策的条目并保持输入顺序", () => {
    const first = summary("REQ-001", { updatedAt: 2 });
    const second = summary("REQ-002", { updatedAt: 1 });
    const ignored = summary("REQ-003", { needsDecision: false, decisionReason: null });
    const { humanPending, agentProcessing } = partitionPendingDecisions([first, second, ignored], [], "proj-a");
    expect(humanPending.map((i) => i.id)).toEqual(["REQ-001", "REQ-002"]);
    expect(agentProcessing).toEqual([]);
  });

  test("findActiveRequirementRun 只匹配指定需求与项目的运行", () => {
    const runs = [run("REQ-001"), run("REQ-002", { projectId: "proj-b" })];
    expect(findActiveRequirementRun(runs, "REQ-001", "proj-a")?.requirementId).toBe("REQ-001");
    expect(findActiveRequirementRun(runs, "REQ-002", "proj-a")).toBeUndefined();
    expect(findActiveRequirementRun(runs, "REQ-003", "proj-a")).toBeUndefined();
  });
});

function proj(id: string, extra: Partial<SortableProjectLike> = {}): SortableProjectLike {
  return {
    id,
    name: `Proj-${id}`,
    addedAt: 100,
    lastOpenedAt: 100,
    activeCount: 0,
    decisionCount: 0,
    runningCount: 0,
    ...extra,
  };
}

describe("IDE 默认需求选中、项目排序与分类", () => {
  test("pickDefaultRequirementId 按阻塞待拍板 -> 普通待拍板 -> 活跃需求 -> 首个需求选择", () => {
    expect(pickDefaultRequirementId([], [], "proj-a")).toBeNull();
    const doneItem = summary("REQ-001", { stage: "done", completion: { status: "complete", reason: null }, needsDecision: false });
    const activeItem = summary("REQ-002", { stage: "coding", needsDecision: false, updatedAt: 5 });
    const pendingItem = summary("REQ-003", { stage: "planning", needsDecision: true, updatedAt: 10 });
    const blockedItem = summary("REQ-004", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewBlock",
      updatedAt: 20,
    });
    expect(pickDefaultRequirementId([doneItem], [], "proj-a")).toBe("REQ-001");
    expect(pickDefaultRequirementId([doneItem, activeItem], [], "proj-a")).toBe("REQ-002");
    expect(pickDefaultRequirementId([doneItem, activeItem, pendingItem], [], "proj-a")).toBe("REQ-003");
    expect(pickDefaultRequirementId([doneItem, activeItem, pendingItem, blockedItem], [], "proj-a")).toBe("REQ-004");
  });

  test("sortHubProjects 置顶优先，并支持 attention / recent / name / added 四种排序", () => {
    const a = proj("a", { name: "Beta", addedAt: 10, lastOpenedAt: 300, activeCount: 1, decisionCount: 0 });
    const b = proj("b", { name: "Alpha", addedAt: 30, lastOpenedAt: 100, activeCount: 3, decisionCount: 2 });
    const c = proj("c", { name: "Gamma", addedAt: 20, lastOpenedAt: 200, pinned: true });

    expect(sortHubProjects([a, b, c], "attention").map((p) => p.id)).toEqual(["c", "b", "a"]);
    expect(sortHubProjects([a, b, c], "recent").map((p) => p.id)).toEqual(["c", "a", "b"]);
    expect(sortHubProjects([a, b, c], "name").map((p) => p.id)).toEqual(["c", "b", "a"]);
    expect(sortHubProjects([a, b, c], "added").map((p) => p.id)).toEqual(["c", "b", "a"]);
  });

  test("groupHubProjects 支持 none / status 分组", () => {
    const localActive = proj("p1", { name: "wb", activeCount: 2 });
    const remoteIdle = proj("p2", { name: "app" });

    expect(groupHubProjects([localActive, remoteIdle], "none", "attention").map((s) => s.key)).toEqual(["all"]);
    expect(groupHubProjects([localActive, remoteIdle], "status", "attention").map((s) => s.key)).toEqual([
      "status:active",
      "status:idle",
    ]);
  });

  test("sortHubProjects 选中更新 lastOpenedAt 时队列顺序保持稳定", () => {
    const a = proj("a", { name: "Alpha", addedAt: 10, lastOpenedAt: 100 });
    const b = proj("b", { name: "Beta", addedAt: 20, lastOpenedAt: 300 });
    const c = proj("c", { name: "Gamma", addedAt: 30, lastOpenedAt: 200 });
    const recentSnapshot = new Map<string, number>([
      ["a", 100],
      ["b", 300],
      ["c", 200],
    ]);

    const afterOpenA = [
      { ...a, lastOpenedAt: 9999 },
      b,
      c,
    ];
    expect(sortHubProjects(afterOpenA, "attention").map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(sortHubProjects(afterOpenA, "name").map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(sortHubProjects(afterOpenA, "added").map((p) => p.id)).toEqual(["c", "b", "a"]);
    expect(sortHubProjects(afterOpenA, "recent", recentSnapshot).map((p) => p.id)).toEqual(["b", "c", "a"]);
  });

  test("orderUnifiedRequirements 统一单列表：阻塞/待拍板置顶去重", () => {
    const req1 = summary("REQ-001", { stage: "coding", needsDecision: false, updatedAt: 500 });
    const req2 = summary("REQ-002", { stage: "planning", needsDecision: true, updatedAt: 200 });
    const req3 = summary("REQ-003", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewBlock",
      updatedAt: 100,
    });
    const req4 = summary("REQ-004", { stage: "done", completion: { status: "complete", reason: null }, needsDecision: false, updatedAt: 600 });

    const activeRes = orderUnifiedRequirements({
      allItems: [req4, req1, req2, req3],
      scope: "active",
      runs: [],
      projectId: "proj-a",
    });
    // 每条活跃需求只出现一次，顺序为 阻塞(REQ-003) -> 待拍板(REQ-002) -> 普通活跃(REQ-001)
    expect(activeRes.items.map((i) => i.id)).toEqual(["REQ-003", "REQ-002", "REQ-001"]);
    expect(Array.from(activeRes.pendingIdSet).sort()).toEqual(["REQ-002", "REQ-003"]);
  });

  test("待人工核验需求进入待处理队列，排序位于阻塞项之后、普通活跃项之前", () => {
    const manual = summary("REQ-010", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.manualCheckPending",
      decisionReason: "待人工核验",
      updatedAt: 100,
    });
    const ordinary = summary("REQ-011", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 900,
    });
    const blocked = summary("REQ-012", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewBlock",
      updatedAt: 50,
    });
    const res = orderUnifiedRequirements({
      allItems: [ordinary, manual, blocked],
      scope: "active",
      runs: [],
      projectId: "proj-a",
    });
    expect(res.items.map((i) => i.id)).toEqual(["REQ-012", "REQ-010", "REQ-011"]);
    expect(Array.from(res.pendingIdSet).sort()).toEqual(["REQ-010", "REQ-012"]);
    expect(res.pendingDecisions.map((i) => i.id)).toEqual(["REQ-012", "REQ-010"]);
  });

  test("执行中需求不再沉底：更新更早仍在运行也排在普通活跃之前", () => {
    const runningItem = summary("REQ-051", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 1000,
    });
    const newer = summary("REQ-060", { stage: "planning", needsDecision: false, decisionReason: null, decisionReasonKey: undefined, updatedAt: 5000 });
    const newest = summary("REQ-061", { stage: "planning", needsDecision: false, decisionReason: null, decisionReasonKey: undefined, updatedAt: 6000 });

    const res = orderUnifiedRequirements({
      allItems: [newest, runningItem, newer],
      scope: "active",
      runs: [run("REQ-051", { action: "implement" })],
      projectId: "proj-a",
    });
    expect(res.items.map((i) => i.id)).toEqual(["REQ-051", "REQ-061", "REQ-060"]);
  });

  test("活跃视图完整优先级链：阻塞待拍板 > 其他待拍板 > 执行中 > 普通活跃", () => {
    const ordinary = summary("REQ-020", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 9000,
    });
    const runningItem = summary("REQ-021", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 200,
    });
    const pending = summary("REQ-022", {
      stage: "planning",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewPending",
      updatedAt: 300,
    });
    const blocked = summary("REQ-023", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewBlock",
      updatedAt: 100,
    });

    const res = orderUnifiedRequirements({
      allItems: [ordinary, runningItem, pending, blocked],
      scope: "active",
      runs: [run("REQ-021", { action: "review" })],
      projectId: "proj-a",
    });
    expect(res.items.map((i) => i.id)).toEqual(["REQ-023", "REQ-022", "REQ-021", "REQ-020"]);
    expect(res.pendingDecisions.map((i) => i.id)).toEqual(["REQ-023", "REQ-022"]);
  });

  test("只读 ask 与跨项目运行不获得执行中优先级", () => {
    const askItem = summary("REQ-030", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 100,
    });
    const otherProjectItem = summary("REQ-031", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 200,
    });
    const ordinary = summary("REQ-032", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 800,
    });

    const res = orderUnifiedRequirements({
      allItems: [askItem, otherProjectItem, ordinary],
      scope: "active",
      runs: [run("REQ-030", { action: "ask" }), run("REQ-031", { action: "implement", projectId: "proj-b" })],
      projectId: "proj-a",
    });
    expect(res.items.map((i) => i.id)).toEqual(["REQ-032", "REQ-031", "REQ-030"]);
  });

  test("执行中且仍待拍板的需求只在执行中档出现一次", () => {
    const runningPending = summary("REQ-040", {
      stage: "coding",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewPending",
      updatedAt: 500,
    });
    const pending = summary("REQ-041", {
      stage: "planning",
      needsDecision: true,
      decisionReasonKey: "core.decision.reviewPending",
      updatedAt: 600,
    });
    const ordinary = summary("REQ-042", {
      stage: "coding",
      needsDecision: false,
      decisionReason: null,
      decisionReasonKey: undefined,
      updatedAt: 9000,
    });

    const res = orderUnifiedRequirements({
      allItems: [runningPending, pending, ordinary],
      scope: "active",
      runs: [run("REQ-040", { action: "review" })],
      projectId: "proj-a",
    });
    expect(res.items.map((i) => i.id)).toEqual(["REQ-041", "REQ-040", "REQ-042"]);
    expect(res.pendingDecisions.map((i) => i.id)).toEqual(["REQ-041"]);
    expect(res.pendingIdSet.has("REQ-040")).toBe(false);
  });
});

describe("accepted requirement completion in the queue", () => {
  test("verified completion and archived history enter done; unfinished unarchived delivery remains active", () => {
    const items = [
      summary("pending", { stage: "done", needsDecision: false, completion: { status: "pending_delivery", reason: null } }),
      summary("wrapup", { stage: "done", needsDecision: false, completion: { status: "pending_wrapup", reason: "cleanup pending" } }),
      summary("legacy", { stage: "done", needsDecision: false }),
      summary("complete", { stage: "done", needsDecision: false, completion: { status: "complete", reason: null } }),
      summary("cancelled", { stage: "cancelled", needsDecision: false }),
      summary("archived-pending", { stage: "done", archivedAt: 123, needsDecision: false, completion: { status: "pending_delivery", reason: null } }),
      summary("archived-cancelled", { stage: "cancelled", archivedAt: 124, needsDecision: false }),
    ];
    expect(filterRequirementsByScope(items, "active").map((item) => item.id)).toEqual(["pending", "wrapup", "legacy"]);
    expect(filterRequirementsByScope(items, "done").map((item) => item.id)).toEqual(["complete", "archived-pending", "archived-cancelled"]);
    expect(filterRequirementsByScope(items, "cancelled").map((item) => item.id)).toEqual(["cancelled", "archived-cancelled"]);
    expect(filterRequirementsByScope(items, "all")).toEqual(items);
    expect(orderUnifiedRequirements({ allItems: items, scope: "done", runs: [], projectId: "proj-a" }).items.map((item) => item.id))
      .toEqual(["complete", "archived-pending", "archived-cancelled"]);
    expect(orderUnifiedRequirements({ allItems: items, scope: "all", runs: [], projectId: "proj-a" }).items).toEqual(items);
    expect(pickDefaultRequirementId([items[3]!, items[1]!], [], "proj-a")).toBe("wrapup");
    expect(progressDetail(items[0]!, "en")).toContain("pending delivery");
    expect(progressDetail(items[1]!, "en")).toContain("pending wrap-up");
    expect(progressDetail(items[2]!, "en")).toContain("unverified");
    expect(completionLabel(undefined, "zh-CN")).toContain("待核实");
  });
});

describe("REQ-028 前端人工核验判定", () => {
  test("无命令且无人工步骤的非人工条件不会被判为人工核验项", () => {
    expect(isManualChecklistCriterion({ kind: "manual" })).toBe(true);
    expect(isManualChecklistCriterion({ command: "   ", steps: "打开页面并对照截图" })).toBe(true);
    expect(isManualChecklistCriterion({ kind: "command" })).toBe(false);
    expect(isManualChecklistCriterion({ command: "echo ok" })).toBe(false);
    expect(isManualChecklistCriterion({ command: "echo ok", steps: "命令项附带说明" })).toBe(false);
  });
});