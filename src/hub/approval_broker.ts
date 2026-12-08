import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { WorkbenchError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import {
  WORKBENCH_DIR,
  type AgentAction,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalResolutionStatus,
  type ApprovalRiskLevel,
  type HarnessId,
  type PendingApprovalItem,
  type TaskPermissionMode,
} from "../core/types.ts";
import { sanitizeOutput } from "../core/validate.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";

export interface ApprovalRunContext {
  runId: string;
  root: string; // canonical projectRoot
  codeRoot: string; // canonical cwd (worktree or main repo)
  taskId: string;
  action: AgentAction;
  permissionPolicy: RunPermissionPolicy; // "read_only" | "active_review" | "write"
  permissionMode: TaskPermissionMode; // "sandbox_auto" | "supervised" | "full_access"
  harness: HarnessId;
  /** True when OS-level sandbox (native or Hub bwrap/seatbelt) is enforcing filesystem boundaries. */
  osSandboxActive?: boolean;
}

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  toolName: string;
  title?: string;
  command?: string;
  paths?: string[];
  reason?: string;
  rawInput?: unknown;
  cwd?: string;
}

export interface ApprovalEvaluationResult {
  allowed: boolean;
  tier: "L1" | "L2" | "L3";
  resolution: ApprovalResolutionStatus;
  decision?: ApprovalDecision;
  approvalId?: string;
  ruleKey: string;
  reason?: string;
}

export interface ApprovalResolvedPayload {
  approvalId: string;
  runId: string;
  root: string;
  taskId: string;
  resolution: ApprovalResolutionStatus;
  source: "policy_l2" | "human" | "run_cleanup";
  decision?: ApprovalDecision;
  ruleKey: string;
  reason?: string;
  waitingApprovalCount: number;
  resolvedAt: number;
  resolvedApprovalIds?: string[];
}

export interface ApprovalBrokerHooks {
  onPendingCountChanged?: (runId: string, nextCount: number, prevCount: number) => void;
  onRequested?: (item: PendingApprovalItem, waitingApprovalCount: number) => void;
  onResolved?: (payload: ApprovalResolvedPayload) => void;
  onPolicyDenied?: (
    ctx: ApprovalRunContext,
    info: { ruleKey: string; reason: string; toolName: string; summary: string },
  ) => void;
}

export interface ResolveApprovalInput {
  runId: string;
  approvalId: string;
  decision: ApprovalDecision;
  reason?: string;
  root?: string;
}

interface PendingEntry {
  item: PendingApprovalItem;
  resolve: (result: ApprovalEvaluationResult) => void;
  settled: boolean;
}

interface ResolvedRecord {
  runId: string;
  root: string;
  resolution: ApprovalResolutionStatus;
}

interface NormalizedRunContext extends ApprovalRunContext {
  canonRoot: string;
  canonCodeRoot: string;
  canonTaskDirs: string[];
  osSandboxActive: boolean;
}

const RESOLVED_CACHE_LIMIT = 200;

function canonicalizePath(targetPath: string, baseDir: string): string {
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseDir, targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Resolve deepest existing ancestor so symlinks like /var -> /private/var stay canonical.
    const suffix: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...suffix);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isPathWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function computeRuleKey(req: ApprovalRequestInput, cwd: string): string {
  return JSON.stringify({
    protocol: req.protocol,
    kind: req.kind,
    toolName: req.toolName,
    cwd: canonicalizePath(cwd, cwd),
    command: req.command ?? null,
    paths: (req.paths ?? []).map((p) => canonicalizePath(p, cwd)).sort(),
    rawInput: req.rawInput ?? null,
  });
}

function buildDefaultReason(req: ApprovalRequestInput): string {
  if (req.reason?.trim()) return sanitizeOutput(req.reason.trim(), 240).text;
  if (req.kind === "command") return "底层 Agent 请求执行命令，请确认是否放行";
  if (req.kind === "file_write") return "底层 Agent 请求写入文件，请确认是否放行";
  return `底层 Agent 请求调用工具（${req.toolName || req.title || "tool"}），请确认是否放行`;
}

function classifyRiskLevel(req: ApprovalRequestInput, ctx: NormalizedRunContext, canonPaths: string[]): ApprovalRiskLevel {
  if (req.kind === "file_write") {
    const outsideWorkspace = canonPaths.some((p) => !isPathWithin(p, ctx.canonCodeRoot));
    return outsideWorkspace ? "high" : "medium";
  }
  if (req.kind === "command") {
    if (ctx.permissionMode === "sandbox_auto") {
      // In sandbox_auto, native harnesses only escalate commands that need to leave the sandbox.
      return "high";
    }
    return "medium";
  }
  return "medium";
}

/**
 * Thin native-approval router & UI queue.
 *
 * Security boundaries are enforced physically by native / OS sandboxes (Codex Seatbelt/bwrap,
 * Hub bwrap/seatbelt, GIT_CONFIG_COUNT push guard). This broker does NOT try to parse arbitrary
 * shell syntax; it only enforces minimal product invariants (review never hangs/writes, plan only
 * writes its task directory, full_access never blocks) and transparently forwards genuine native
 * harness approval requests to the UI.
 */
export class ApprovalBroker {
  private readonly runContexts = new Map<string, NormalizedRunContext>();
  private readonly pendingById = new Map<string, PendingEntry>();
  private readonly pendingIdsByRun = new Map<string, Set<string>>();
  private readonly allowedRulesByRun = new Map<string, Set<string>>();
  private readonly trustedRunIds = new Set<string>();
  private readonly recentlyResolvedIds = new Map<string, ResolvedRecord>();

  constructor(private readonly hooks: ApprovalBrokerHooks = {}) {}

  registerRun(ctx: ApprovalRunContext): void {
    const canonRootPath = canonicalizePath(ctx.root, ctx.root);
    const canonCodeRootPath = canonicalizePath(ctx.codeRoot, ctx.codeRoot);
    const taskDirs: string[] = [];
    if (ctx.taskId) {
      taskDirs.push(canonicalizePath(path.join(canonRootPath, WORKBENCH_DIR, "tasks", ctx.taskId), canonRootPath));
      if (canonCodeRootPath !== canonRootPath) {
        taskDirs.push(
          canonicalizePath(path.join(canonCodeRootPath, WORKBENCH_DIR, "tasks", ctx.taskId), canonCodeRootPath),
        );
      }
    }
    this.runContexts.set(ctx.runId, {
      ...ctx,
      root: canonicalRoot(ctx.root),
      codeRoot: canonicalRoot(ctx.codeRoot),
      canonRoot: canonRootPath,
      canonCodeRoot: canonCodeRootPath,
      canonTaskDirs: taskDirs,
      osSandboxActive: ctx.osSandboxActive === true,
    });
    if (!this.allowedRulesByRun.has(ctx.runId)) {
      this.allowedRulesByRun.set(ctx.runId, new Set());
    }
  }

  getWaitingApprovalCount(runId: string): number {
    return this.pendingIdsByRun.get(runId)?.size ?? 0;
  }

  getWaitingApprovalCountByRoot(root: string): number {
    const base = canonicalRoot(root);
    let total = 0;
    for (const entry of this.pendingById.values()) {
      if (!entry.settled && entry.item.root === base) {
        total += 1;
      }
    }
    return total;
  }

  listPendingApprovals(filter?: { root?: string; runId?: string }): PendingApprovalItem[] {
    const root = filter?.root;
    const base = root ? canonicalRoot(root) : null;
    const out: PendingApprovalItem[] = [];
    for (const entry of this.pendingById.values()) {
      if (entry.settled) continue;
      if (base && entry.item.root !== base) continue;
      if (filter?.runId && entry.item.runId !== filter.runId) continue;
      out.push(entry.item);
    }
    out.sort((a, b) => a.requestedAt - b.requestedAt);
    return out;
  }

  evaluate(runId: string, req: ApprovalRequestInput): Promise<ApprovalEvaluationResult> {
    const ctx = this.runContexts.get(runId);
    if (!ctx) {
      return Promise.resolve({
        allowed: false,
        tier: "L2",
        resolution: "auto_denied",
        ruleKey: "deny:unregistered_run",
        reason: "审批上下文未注册，已拒绝操作",
      });
    }

    const executionCwd = req.cwd?.trim() ? canonicalizePath(req.cwd.trim(), ctx.canonCodeRoot) : ctx.canonCodeRoot;
    const command = req.command?.trim() || undefined;
    const rawPaths = Array.from(new Set((req.paths ?? []).map((p) => p.trim()).filter(Boolean)));
    const canonPaths = rawPaths.map((p) => canonicalizePath(p, executionCwd));
    const toolName = (req.toolName || req.title || "tool").trim();
    const summaryText = sanitizeOutput(
      command || rawPaths[0] || req.title || toolName,
      200,
    ).text;

    const denyL2 = (ruleKey: string, reason: string): Promise<ApprovalEvaluationResult> => {
      this.hooks.onPolicyDenied?.(ctx, { ruleKey, reason, toolName, summary: summaryText });
      return Promise.resolve({
        allowed: false,
        tier: "L2",
        resolution: "auto_denied",
        ruleKey,
        reason,
      });
    };

    if (req.kind === "command" && /\bgit\s+(?:[^;&|]*?\s)?push\b/.test(command ?? "")) {
      return denyL2("deny:human_push", "Git push 必须由人类执行");
    }
    // Native Codex command approval can escape its sandbox.
    if (ctx.permissionPolicy !== "write" && req.protocol === "codex" && req.kind !== "file_write") {
      return denyL2("deny:readonly_escalation", "只读模式禁止提升命令权限");
    }

    // 1. Automated code review must never mutate repository source or block waiting for a human.
    if (ctx.permissionPolicy === "active_review") {
      if (req.kind === "file_write") {
        return denyL2("deny:review_write", "审查模式禁止修改仓库源码");
      }
      if (ctx.osSandboxActive) {
        return Promise.resolve({
          allowed: true,
          tier: "L1",
          resolution: "auto_allowed",
          decision: "allow_for_run",
          ruleKey: "allow:review_sandboxed",
        });
      }
      return denyL2("deny:review_unsandboxed", "审查模式未启用系统沙箱，已自动拒绝交互式权限请求");
    }

    // 2. Plan mode is read-only for repo source; writing inside the task directory (plan.md) is allowed.
    if (ctx.permissionPolicy === "read_only") {
      if (req.kind === "file_write") {
        const allInTaskDir =
          canonPaths.length > 0 &&
          canonPaths.every((p) => ctx.canonTaskDirs.some((dir) => isPathWithin(p, dir)));
        if (allInTaskDir) {
          return Promise.resolve({
            allowed: true,
            tier: "L1",
            resolution: "auto_allowed",
            decision: "allow_once",
            ruleKey: "allow:plan_doc",
          });
        }
        return denyL2("deny:plan_source_write", "Plan 模式禁止修改仓库源码（仅允许更新任务计划文档）");
      }
    }

    // 3. Full access: never block or silently refuse.
    if (ctx.permissionMode === "full_access") {
      return Promise.resolve({
        allowed: true,
        tier: "L1",
        resolution: "auto_allowed",
        decision: "allow_for_run",
        ruleKey: "allow:full_access",
      });
    }

    // 4. In-run human grants (allow_all_for_run / allow_for_run).
    const ruleKey = computeRuleKey(req, executionCwd);
    const allowedForRun = this.allowedRulesByRun.get(runId);
    if (this.trustedRunIds.has(runId) || allowedForRun?.has(ruleKey)) {
      return Promise.resolve({
        allowed: true,
        tier: "L1",
        resolution: "approved_for_run",
        decision: "allow_for_run",
        ruleKey,
      });
    }

    // 5. Transparently surface native approval request to the user.
    return this.enqueuePendingApproval(ctx, req, {
      ruleKey,
      riskLevel: classifyRiskLevel(req, ctx, canonPaths),
      reason: buildDefaultReason(req),
      command,
      paths: rawPaths.length > 0 ? rawPaths : undefined,
      summary: summaryText,
    });
  }

  private enqueuePendingApproval(
    ctx: NormalizedRunContext,
    req: ApprovalRequestInput,
    meta: {
      ruleKey: string;
      riskLevel: ApprovalRiskLevel;
      reason: string;
      command?: string;
      paths?: string[];
      summary: string;
    },
  ): Promise<ApprovalEvaluationResult> {
    const requestedAt = Date.now();
    const approvalId = `APR-${requestedAt}-${randomUUID().slice(0, 6)}`;
    const toolName = sanitizeOutput((req.toolName || req.title || "tool").trim(), 120).text || "tool";
    const title = sanitizeOutput((req.title || toolName).trim(), 180).text || toolName;
    const item: PendingApprovalItem = {
      approvalId,
      runId: ctx.runId,
      root: ctx.root,
      taskId: ctx.taskId,
      action: ctx.action,
      harness: ctx.harness,
      kind: req.kind,
      riskLevel: meta.riskLevel,
      toolName,
      title,
      summary: meta.summary,
      ruleKey: meta.ruleKey,
      ...(meta.command ? { command: sanitizeOutput(meta.command, 600).text } : {}),
      ...(meta.paths && meta.paths.length > 0
        ? { paths: meta.paths.slice(0, 12).map((p) => sanitizeOutput(p, 260).text) }
        : {}),
      reason: meta.reason,
      requestedAt,
    };

    return new Promise<ApprovalEvaluationResult>((resolve) => {
      const prevCount = this.getWaitingApprovalCount(ctx.runId);
      let runSet = this.pendingIdsByRun.get(ctx.runId);
      if (!runSet) {
        runSet = new Set();
        this.pendingIdsByRun.set(ctx.runId, runSet);
      }
      runSet.add(approvalId);
      this.pendingById.set(approvalId, { item, resolve, settled: false });
      const nextCount = runSet.size;
      this.hooks.onPendingCountChanged?.(ctx.runId, nextCount, prevCount);
      this.hooks.onRequested?.(item, nextCount);
    });
  }

  resolveApproval(input: ResolveApprovalInput): ApprovalResolvedPayload {
    const entry = this.pendingById.get(input.approvalId);
    const expectedRoot = input.root ? canonicalRoot(input.root) : null;
    if (!entry) {
      const prev = this.recentlyResolvedIds.get(input.approvalId);
      if (prev && prev.runId === input.runId && (!expectedRoot || prev.root === expectedRoot)) {
        throw new WorkbenchError("revision_conflict", `审批请求已处理: ${input.approvalId}`);
      }
      throw new WorkbenchError("not_found", `未找到待处理的审批请求: ${input.approvalId}`);
    }
    if (entry.item.runId !== input.runId || (expectedRoot && entry.item.root !== expectedRoot)) {
      throw new WorkbenchError("not_found", `审批请求不属于当前运行: ${input.approvalId}`);
    }
    if (entry.settled) {
      throw new WorkbenchError("revision_conflict", `审批请求已处理: ${input.approvalId}`);
    }

    const { item } = entry;
    const runSet = this.pendingIdsByRun.get(item.runId);
    const prevCount = runSet?.size ?? 0;
    const resolvedAt = Date.now();
    const trimmedReason = input.reason?.trim() ? sanitizeOutput(input.reason.trim(), 240).text : undefined;

    const settleEntry = (
      target: PendingEntry,
      result: ApprovalEvaluationResult,
    ): string => {
      target.settled = true;
      this.pendingById.delete(target.item.approvalId);
      runSet?.delete(target.item.approvalId);
      this.recordResolved(target.item.approvalId, {
        runId: target.item.runId,
        root: target.item.root,
        resolution: result.resolution,
      });
      target.resolve(result);
      return target.item.approvalId;
    };

    const resolvedIds: string[] = [];
    let resolution: ApprovalResolutionStatus;

    if (input.decision === "deny") {
      resolution = "denied";
      resolvedIds.push(
        settleEntry(entry, {
          allowed: false,
          tier: "L3",
          resolution,
          decision: "deny",
          approvalId: item.approvalId,
          ruleKey: item.ruleKey,
          ...(trimmedReason ? { reason: trimmedReason } : {}),
        }),
      );
    } else if (input.decision === "allow_once") {
      resolution = "approved_once";
      resolvedIds.push(
        settleEntry(entry, {
          allowed: true,
          tier: "L3",
          resolution,
          decision: "allow_once",
          approvalId: item.approvalId,
          ruleKey: item.ruleKey,
        }),
      );
    } else if (input.decision === "allow_for_run") {
      resolution = "approved_for_run";
      let rules = this.allowedRulesByRun.get(item.runId);
      if (!rules) {
        rules = new Set();
        this.allowedRulesByRun.set(item.runId, rules);
      }
      rules.add(item.ruleKey);

      resolvedIds.push(
        settleEntry(entry, {
          allowed: true,
          tier: "L3",
          resolution,
          decision: "allow_for_run",
          approvalId: item.approvalId,
          ruleKey: item.ruleKey,
        }),
      );

      // Auto-resolve any other queued requests in the same run matching the newly allowed ruleKey.
      if (runSet) {
        for (const siblingId of Array.from(runSet)) {
          const sibling = this.pendingById.get(siblingId);
          if (!sibling || sibling.settled) continue;
          if (sibling.item.ruleKey === item.ruleKey) {
            resolvedIds.push(
              settleEntry(sibling, {
                allowed: true,
                tier: "L3",
                resolution: "approved_for_run",
                decision: "allow_for_run",
                approvalId: sibling.item.approvalId,
                ruleKey: sibling.item.ruleKey,
              }),
            );
          }
        }
      }
    } else {
      // allow_all_for_run
      resolution = "approved_for_run";
      this.trustedRunIds.add(item.runId);
      resolvedIds.push(
        settleEntry(entry, {
          allowed: true,
          tier: "L3",
          resolution,
          decision: "allow_all_for_run",
          approvalId: item.approvalId,
          ruleKey: item.ruleKey,
        }),
      );
      if (runSet) {
        for (const siblingId of Array.from(runSet)) {
          const sibling = this.pendingById.get(siblingId);
          if (!sibling || sibling.settled) continue;
          resolvedIds.push(
            settleEntry(sibling, {
              allowed: true,
              tier: "L3",
              resolution: "approved_for_run",
              decision: "allow_all_for_run",
              approvalId: sibling.item.approvalId,
              ruleKey: sibling.item.ruleKey,
            }),
          );
        }
      }
    }

    const nextCount = runSet?.size ?? 0;
    if (runSet && nextCount === 0) {
      this.pendingIdsByRun.delete(item.runId);
    }
    this.hooks.onPendingCountChanged?.(item.runId, nextCount, prevCount);

    const payload: ApprovalResolvedPayload = {
      approvalId: item.approvalId,
      runId: item.runId,
      root: item.root,
      taskId: item.taskId,
      resolution,
      source: "human",
      decision: input.decision,
      ruleKey: item.ruleKey,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
      waitingApprovalCount: nextCount,
      resolvedAt,
      ...(resolvedIds.length > 1 ? { resolvedApprovalIds: resolvedIds } : {}),
    };
    this.hooks.onResolved?.(payload);
    return payload;
  }

  clearRun(runId: string): void {
    const runSet = this.pendingIdsByRun.get(runId);
    const prevCount = runSet?.size ?? 0;
    if (runSet && runSet.size > 0) {
      const resolvedAt = Date.now();
      for (const id of Array.from(runSet)) {
        const entry = this.pendingById.get(id);
        if (!entry || entry.settled) continue;
        entry.settled = true;
        this.pendingById.delete(id);
        this.recordResolved(id, {
          runId: entry.item.runId,
          root: entry.item.root,
          resolution: "cancelled",
        });
        entry.resolve({
          allowed: false,
          tier: "L3",
          resolution: "cancelled",
          approvalId: id,
          ruleKey: entry.item.ruleKey,
          reason: "运行已结束或被取消",
        });
        this.hooks.onResolved?.({
          approvalId: id,
          runId: entry.item.runId,
          root: entry.item.root,
          taskId: entry.item.taskId,
          resolution: "cancelled",
          source: "run_cleanup",
          ruleKey: entry.item.ruleKey,
          waitingApprovalCount: 0,
          resolvedAt,
        });
      }
    }
    this.pendingIdsByRun.delete(runId);
    this.allowedRulesByRun.delete(runId);
    this.trustedRunIds.delete(runId);
    this.runContexts.delete(runId);
    if (prevCount > 0) {
      this.hooks.onPendingCountChanged?.(runId, 0, prevCount);
    }
  }

  private recordResolved(id: string, record: ResolvedRecord): void {
    this.recentlyResolvedIds.set(id, record);
    if (this.recentlyResolvedIds.size > RESOLVED_CACHE_LIMIT) {
      const oldestKey = this.recentlyResolvedIds.keys().next().value;
      if (oldestKey) this.recentlyResolvedIds.delete(oldestKey);
    }
  }
}
