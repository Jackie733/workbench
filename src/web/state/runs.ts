import type { AgentAction, DiscussionEntry } from "../../core/types.ts";

export interface RequirementRunLike {
  requirementId: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  action: AgentAction;
  harness: string;
  model: string;
  projectId?: string;
}

export function findActiveRequirementRun(
  runs: Iterable<RequirementRunLike>,
  requirementId: string,
  projectId: string | null,
): RequirementRunLike | undefined {
  for (const run of runs) {
    if (run.requirementId !== requirementId || run.status !== "running") continue;
    // 只读咨询不改变待人工决策状态。
    if (run.action === "ask") continue;
    if (run.projectId && run.projectId !== projectId) continue;
    return run;
  }
  return undefined;
}

export interface RequirementRunScope {
  projectId: string | null;
  projectRoot?: string | null;
  projects?: ReadonlyArray<{ id: string; root: string; nodeId?: string }>;
}

export interface RequirementRunScopeInput {
  activeProjectId: string | null;
  hubActiveProjectId?: string | null;
  projectRoot?: string | null;
  projects?: RequirementRunScope["projects"];
}

/** 界面订阅与命令式守卫共用的作用域解析规则。 */
export function resolveRequirementRunScope(input: RequirementRunScopeInput): RequirementRunScope {
  return {
    projectId: input.activeProjectId ?? input.hubActiveProjectId ?? null,
    projectRoot: input.projectRoot ?? null,
    projects: input.projects ?? [],
  };
}

export type ScopedRequirementRun = RequirementRunLike & { threadId?: string; projectId?: string; root?: string };

function runBelongsToScope(run: { projectId?: string; root?: string }, scope: RequirementRunScope): boolean {
  if (scope.projectId === null) {
    // 单项目模式：快照可能已附带 Hub 项目编号，但页面没有项目作用域；按本机当前根目录匹配。
    // 根目录尚未返回时无法判断归属，先等待查询结果，避免误锁其他项目的同号需求。
    if (!scope.projectRoot) return false;
    if (run.root) return run.root === scope.projectRoot;
    if (run.projectId && scope.projects?.length) {
      const owner = scope.projects.find((p) => p.id === run.projectId);
      return Boolean(owner && owner.root === scope.projectRoot);
    }
    return false;
  }
  if (run.projectId) return run.projectId === scope.projectId;
  // 缺少 projectId 时按根目录解析；无法确定归属的记录等待 Hub 快照校正。
  if (!run.root) return false;
  const owner = scope.projects?.find((p) => p.root === run.root);
  return Boolean(owner && owner.id === scope.projectId);
}

/** 判定带有项目归属标识的状态对象（如运行记录、ask 失败提示）是否属于当前项目作用域。 */
export function matchesRequirementRunScope(
  item: { projectId?: string; root?: string },
  scope: RequirementRunScope,
): boolean {
  return runBelongsToScope(item, scope);
}

/**
 * 需求详情运行期写锁判定入口：排除只读探讨 `ask`（双轨并发，ask 不锁主工作区）。
 * 首页待决策列表继续使用 {@link findActiveRequirementRun} 的既有语义。
 */
export function findLockingRequirementRun<T extends ScopedRequirementRun>(
  runs: Iterable<T>,
  requirementId: string,
  scope: RequirementRunScope,
): T | undefined {
  if (!requirementId) return undefined;
  for (const run of runs) {
    if (run.requirementId !== requirementId || run.status !== "running") continue;
    if (run.action === "ask") continue;
    if (runBelongsToScope(run, scope)) return run;
  }
  return undefined;
}

/** 需求详情独立的只读研讨（`ask`）轨道运行判定入口。 */
export function findActiveAskRun<T extends ScopedRequirementRun>(
  runs: Iterable<T>,
  requirementId: string,
  scope: RequirementRunScope,
): T | undefined {
  if (!requirementId) return undefined;
  for (const run of runs) {
    if (run.requirementId !== requirementId || run.status !== "running") continue;
    if (run.action !== "ask") continue;
    if (runBelongsToScope(run, scope)) return run;
  }
  return undefined;
}

/** 项目统一话题（thread）正在运行的对话任务查找入口。 */
export function findActiveThreadRun<T extends ScopedRequirementRun>(
  runs: Iterable<T>,
  threadId: string,
  scope: RequirementRunScope,
): T | undefined {
  if (!threadId) return undefined;
  for (const run of runs) {
    if (run.threadId !== threadId || run.status !== "running") continue;
    if (runBelongsToScope(run, scope)) return run;
  }
  return undefined;
}

/** 从服务端持久化讨论流中派生当前需求的未解决行内批注列表（单一真相源，防刷新丢失与跨需求串台）。 */
export function getPendingRefineAnnotations(discussions?: ReadonlyArray<DiscussionEntry>): DiscussionEntry[] {
  if (!discussions || discussions.length === 0) return [];
  return discussions.filter(
    (item) =>
      item.actor === "human" &&
      item.mode === "refine" &&
      (!item.kind || item.kind === "annotation") &&
      !item.resolved,
  );
}
