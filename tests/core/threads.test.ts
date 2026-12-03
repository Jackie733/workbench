import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveDesign,
  createRequirement,
  getRequirement,
  initProject,
  listRequirements,
  propose,
  pruneProjectTraces,
} from "../../src/core/engine.ts";
import { WorkbenchError } from "../../src/core/errors.ts";
import {
  appendThreadMessage,
  applyThreadAction,
  applyThreadActionsBatch,
  createProjectThread,
  deleteProjectThread,
  dismissThreadAction,
  extractThreadActions,
  getProjectThread,
  getThreadRunDetail,
  getThreadRunTrace,
  listProjectThreads,
  readThreadMessageAttachment,
  recordThreadAgentRun,
  updateProjectThread,
} from "../../src/core/threads.ts";
import { stageUpload, threadMessageAttachmentsDir } from "../../src/core/attachments.ts";
import {
  MAX_ACTIONS_PER_MESSAGE,
  MAX_THREAD_MESSAGES,
  MAX_TITLE_CHARS,
  WORKBENCH_DIR,
  type ProjectThread,
} from "../../src/core/types.ts";
import { validateThreadActionPayload } from "../../src/core/validate.ts";

const tempDirs: string[] = [];

async function makeInitializedProject(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-threads-core-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "# default\n");
  await initProject(dir, { name: "ThreadsCore", privacyMode: "local" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("core/threads storage, parser & action execution", () => {
  test("thread CRUD, auto-titling, CAS conflict, index rebuild, and path traversal guard", async () => {
    const repo = await makeInitializedProject();

    expect(listProjectThreads(repo)).toEqual([]);

    const thr1 = await createProjectThread(repo);
    expect(thr1.id).toMatch(/^thr-[a-z0-9]{8}$/);
    expect(thr1.title).toBe("");
    expect(thr1.revision).toBe(1);

    const thr2 = await createProjectThread(repo, { title: "架构重构探讨" });
    expect(thr2.title).toBe("架构重构探讨");

    // Auto-title on first human message when thread title is empty
    const appended = await appendThreadMessage(repo, thr1.id, {
      actor: "human",
      message: "# 分析一下多项目并发锁的设计\n需要支持跨标签页安全",
    });
    expect(appended.thread.title).toBe("分析一下多项目并发锁的设计");
    expect(appended.thread.messages).toHaveLength(1);

    // List sorted by updatedAt desc
    const list = listProjectThreads(repo);
    expect(list.map((t) => t.id)).toEqual([thr1.id, thr2.id]);
    expect(list[0]!.messageCount).toBe(1);

    // CAS update & conflict
    const renamed = await updateProjectThread(repo, thr1.id, {
      title: "并发锁探讨",
      expectedRevision: appended.thread.revision,
    });
    expect(renamed.title).toBe("并发锁探讨");
    await expect(
      updateProjectThread(repo, thr1.id, { title: "旧修订覆盖", expectedRevision: 1 }),
    ).rejects.toThrow(WorkbenchError);

    // Archive / unarchive filtering
    await updateProjectThread(repo, thr2.id, { archived: true });
    expect(listProjectThreads(repo).map((t) => t.id)).toEqual([thr1.id]);
    expect(new Set(listProjectThreads(repo, { includeArchived: true }).map((t) => t.id))).toEqual(
      new Set([thr1.id, thr2.id]),
    );

    // Index rebuild resilience when index.json is deleted
    fs.rmSync(path.join(repo, WORKBENCH_DIR, "threads", "index.json"));
    expect(listProjectThreads(repo).map((t) => t.id)).toEqual([thr1.id]);

    // Path traversal / invalid threadId rejection
    expect(() => getProjectThread(repo, "../etc/passwd")).toThrow(WorkbenchError);
    expect(() => getProjectThread(repo, "REQ-001")).toThrow(WorkbenchError);

    // Delete thread
    await deleteProjectThread(repo, thr2.id);
    expect(() => getProjectThread(repo, thr2.id)).toThrow(WorkbenchError);
  });

  test("extractThreadActions handles valid blocks, trailing commas, malformed fallback, and max cap", () => {
    const validReply = [
      "我们可以拆成需求并补充一条批注：",
      "",
      "```workbench-actions",
      "[",
      '  {"kind":"create_requirement","rationale":"先建底座","payload":{"title":"线程存储","kind":"feature","spec":"实现线程磁盘持久化",}},',
      '  {"kind":"add_annotation","requirementId":"REQ-001","message":"不要嵌套调用项目写锁"}',
      "]",
      "```",
      "",
      "确认后点击下方卡片即可落地。",
    ].join("\n");

    const parsed = extractThreadActions(validReply);
    expect(parsed.actions).toHaveLength(2);
    expect(parsed.actions[0]!.kind).toBe("create_requirement");
    expect(parsed.actions[0]!.status).toBe("pending");
    expect(parsed.actions[0]!.rationale).toBe("先建底座");
    expect(parsed.actions[0]!.payload).toEqual({
      title: "线程存储",
      kind: "feature",
      spec: "实现线程磁盘持久化",
    });
    expect(parsed.actions[1]!.kind).toBe("add_annotation");
    expect(parsed.actions[1]!.payload).toEqual({ requirementId: "REQ-001", message: "不要嵌套调用项目写锁" });
    expect(parsed.cleanMarkdown).not.toContain("workbench-actions");
    expect(parsed.cleanMarkdown).toContain("我们可以拆成需求");
    expect(parsed.cleanMarkdown).toContain("确认后点击下方卡片即可落地");

    // Malformed JSON falls back gracefully without losing reply text
    const broken = "这是建议：\n\n```workbench-actions\n[{not valid json\n```";
    const brokenParsed = extractThreadActions(broken);
    expect(brokenParsed.actions).toEqual([]);
    expect(brokenParsed.cleanMarkdown).toBe(broken);

    // Max cap MAX_ACTIONS_PER_MESSAGE
    const many = Array.from({ length: MAX_ACTIONS_PER_MESSAGE + 5 }, (_, idx) => ({
      kind: "create_requirement",
      payload: { title: `子需求 ${idx + 1}`, spec: `目标 ${idx + 1}` },
    }));
    const capped = extractThreadActions(`结论：\n\`\`\`workbench-actions\n${JSON.stringify(many)}\n\`\`\``);
    expect(capped.actions).toHaveLength(MAX_ACTIONS_PER_MESSAGE);
  });

  test("applyThreadAction executes all 3 action kinds, prevents double apply, guards approved spec updates, and supports batch & dismiss", async () => {
    const repo = await makeInitializedProject();
    const thr = await createProjectThread(repo, { title: "需求拆分与规范更新" });

    // Create a pre-existing approved requirement REQ-001
    const existing = await createRequirement(repo, {
      title: "已批准需求",
      goal: "原始目标",
      criteria: [{ id: "AC-1", description: "测试通过", required: true, command: "echo ok" }],
    });
    await propose(repo, existing.state.id, { designMarkdown: "# 设计\n\n方案内容", actor: "agent" });
    await approveDesign(repo, existing.state.id);

    const actionsReply = extractThreadActions(
      [
        "以下是可执行的操作建议：",
        "```workbench-actions",
        JSON.stringify([
          {
            kind: "create_requirement",
            rationale: "拆出独立需求 A",
            payload: { title: "需求 A", kind: "feature", spec: "实现功能 A" },
          },
          {
            kind: "create_requirement",
            payload: { title: "修复 Bug B", kind: "bug", tier: "sota", spec: "修复边界异常 B" },
          },
          {
            kind: "add_annotation",
            payload: { requirementId: "REQ-001", anchor: "design.md#设计", message: "补充异常分支说明" },
          },
          {
            kind: "update_spec",
            payload: { requirementId: "REQ-001", spec: "重写 REQ-001 的目标范围" },
          },
        ]),
        "```",
      ].join("\n"),
    );

    const { message: agentMsg, thread: afterMsg } = await appendThreadMessage(repo, thr.id, {
      actor: "agent",
      message: actionsReply.cleanMarkdown,
      actions: actionsReply.actions,
      focusedReqId: "REQ-001",
    });
    expect(afterMsg.relatedReqIds).toEqual(["REQ-001"]);
    expect(listProjectThreads(repo)[0]!.pendingActionCount).toBe(4);

    const [actCreateA, actCreateB, actAnnotate, actUpdateSpec] = agentMsg.actions!;

    // 1. Batch apply create_requirement A (with inline user edit override)
    const batchOut = await applyThreadActionsBatch(repo, thr.id, {
      messageId: agentMsg.id,
      items: [
        {
          actionId: actCreateA!.id,
          payload: { title: "需求 A（用户微调）", kind: "feature", spec: "调整后的功能 A 规范" },
        },
      ],
    });
    expect(batchOut.results.every((r) => r.ok)).toBe(true);
    expect(batchOut.results[0]!.requirement?.state.id).toBe("REQ-002");
    expect(batchOut.results[0]!.requirement?.state.title).toBe("需求 A（用户微调）");

    // Idempotency: applying the same card again throws revision_conflict
    await expect(
      applyThreadAction(repo, thr.id, { messageId: agentMsg.id, actionId: actCreateA!.id }),
    ).rejects.toThrow(WorkbenchError);

    // 2. Apply add_annotation on REQ-001 -> adds unresolved refine annotation without invalidating approval
    const annOut = await applyThreadAction(repo, thr.id, {
      messageId: agentMsg.id,
      actionId: actAnnotate!.id,
    });
    expect(annOut.action.status).toBe("applied");
    expect(annOut.action.result?.discussionId).toBeTruthy();
    const req1AfterAnn = getRequirement(repo, "REQ-001");
    expect(req1AfterAnn.state.stage).toBe("coding");
    expect(req1AfterAnn.state.approval).not.toBeNull();
    expect(req1AfterAnn.state.discussions?.some((d) => d.message === "补充异常分支说明" && d.mode === "refine")).toBe(true);

    // 3. Apply update_spec on approved/coding REQ-001 -> blocked until confirmInvalidateApproval: true
    let blockedErr: unknown;
    try {
      await applyThreadAction(repo, thr.id, { messageId: agentMsg.id, actionId: actUpdateSpec!.id });
    } catch (err) {
      blockedErr = err;
    }
    expect(blockedErr).toBeInstanceOf(WorkbenchError);
    expect((blockedErr as WorkbenchError).details?.confirmInvalidateApprovalRequired).toBe(true);

    // Confirmed update_spec succeeds and records warning
    const specOut = await applyThreadAction(repo, thr.id, {
      messageId: agentMsg.id,
      actionId: actUpdateSpec!.id,
      confirmInvalidateApproval: true,
    });
    expect(specOut.action.status).toBe("applied");
    expect(specOut.action.result?.warning).toContain("原方案批准已失效");
    const req1AfterSpec = getRequirement(repo, "REQ-001");
    expect(req1AfterSpec.state.stage).toBe("planning");
    expect(req1AfterSpec.state.approval).toBeNull();
    expect(req1AfterSpec.specMarkdown).toBe("重写 REQ-001 的目标范围");

    // 4. Dismiss create_requirement B -> marks dismissed, never creates REQ-003
    const dismissedThread = await dismissThreadAction(repo, thr.id, {
      messageId: agentMsg.id,
      actionId: actCreateB!.id,
    });
    const dismissedCard = dismissedThread.messages[0]!.actions!.find((a) => a.id === actCreateB!.id)!;
    expect(dismissedCard.status).toBe("dismissed");
    expect(listRequirements(repo).map((r) => r.id)).toEqual(["REQ-001", "REQ-002"]);
    expect(listProjectThreads(repo)[0]!.pendingActionCount).toBe(0);
    expect(dismissedThread.relatedReqIds).toEqual(["REQ-001", "REQ-002"]);
  });

  test("recordThreadAgentRun, getThreadRunDetail and getThreadRunTrace persist run artifacts", async () => {
    const repo = await makeInitializedProject();
    const thr = await createProjectThread(repo, { title: "运行追踪测试" });

    const runId = "RUN-thr-1";
    await recordThreadAgentRun(
      repo,
      thr.id,
      {
        id: runId,
        action: "ask",
        harness: "agy",
        model: "gemini-4-argon",
        nativeSessionId: "sess-123",
        status: "succeeded",
        startedAt: 1000,
        endedAt: 2000,
        exitCode: 0,
        durationMs: 1000,
        logPath: `threads/${thr.id}/runs/run-${runId}.log`,
      },
      "$ mock run\ncompleted",
    );

    const tracePath = path.join(repo, WORKBENCH_DIR, "threads", thr.id, "runs", `run-${runId}.events.jsonl`);
    fs.writeFileSync(
      tracePath,
      [
        JSON.stringify({ seq: 1, at: 1100, type: "assistant.message", text: "你好" }),
        JSON.stringify({ seq: 2, at: 1200, type: "run.finished", status: "succeeded" }),
      ].join("\n") + "\n",
    );

    const detail = getThreadRunDetail(repo, thr.id, runId);
    expect(detail.record.threadId).toBe(thr.id);
    expect(detail.record.nativeSessionId).toBe("sess-123");
    expect(detail.log).toContain("completed");

    const trace = getThreadRunTrace(repo, thr.id, runId, { afterSeq: 1 });
    expect(trace.traceAvailable).toBe(true);
    expect(trace.totalEvents).toBe(2);
    expect(trace.events).toHaveLength(1);
    expect(trace.events[0]!.seq).toBe(2);
  });

  test("extractThreadActions handles triple backticks inside JSON strings", () => {
    const replyWithFence = [
      "方案如下：",
      "",
      "```workbench-actions",
      JSON.stringify([
        {
          kind: "create_requirement",
          rationale: "包含代码示例",
          payload: {
            title: "代码块规范测试",
            kind: "feature",
            spec: "示例：\n```ts\nexport const demo = 1;\n```\n结束说明。",
          },
        },
      ]),
      "```",
    ].join("\n");

    const parsed = extractThreadActions(replyWithFence);
    expect(parsed.actions).toHaveLength(1);
    expect(parsed.actions[0]!.kind).toBe("create_requirement");
    expect((parsed.actions[0]!.payload as { spec: string }).spec).toContain("```ts\nexport const demo = 1;\n```");
    expect(parsed.cleanMarkdown).toBe("方案如下：");
  });

  test("validateThreadActionPayload enforces MAX_TITLE_CHARS and returns invalid_input on non-object payload", () => {
    let nonObjErr: unknown;
    try {
      validateThreadActionPayload("create_requirement", "not-an-object");
    } catch (err) {
      nonObjErr = err;
    }
    expect(nonObjErr).toBeInstanceOf(WorkbenchError);
    expect((nonObjErr as WorkbenchError).code).toBe("invalid_input");

    let longTitleErr: unknown;
    try {
      validateThreadActionPayload("create_requirement", {
        title: "标".repeat(MAX_TITLE_CHARS + 1),
        spec: "合法规范内容",
      });
    } catch (err) {
      longTitleErr = err;
    }
    expect(longTitleErr).toBeInstanceOf(WorkbenchError);
    expect((longTitleErr as WorkbenchError).code).toBe("invalid_input");
  });

  test("applyThreadAction update_spec detects concurrent approval/revision change via CAS", async () => {
    const repo = await makeInitializedProject();
    const req = await createRequirement(repo, {
      title: "并发保护需求",
      goal: "原始规范",
      criteria: [{ id: "AC-1", description: "ok", required: true, command: "echo ok" }],
    });
    await propose(repo, req.state.id, { designMarkdown: "# 设计\n\n方案", actor: "agent" });

    const thr = await createProjectThread(repo, { title: "CAS 检查" });
    const extracted = extractThreadActions(
      [
        "```workbench-actions",
        JSON.stringify([
          {
            kind: "update_spec",
            payload: { requirementId: req.state.id, spec: "并发篡改规范" },
          },
        ]),
        "```",
      ].join("\n"),
    );
    const { message } = await appendThreadMessage(repo, thr.id, {
      actor: "agent",
      message: "建议更新",
      actions: extracted.actions,
    });

    // Queue applyThreadAction (Phase 1 lock) then approveDesign before Phase 2 updateSpec acquires lock.
    const applyPromise = applyThreadAction(repo, thr.id, {
      messageId: message.id,
      actionId: message.actions![0]!.id,
    });
    const approvePromise = approveDesign(repo, req.state.id);

    const [applyResult, approveResult] = await Promise.allSettled([applyPromise, approvePromise]);
    expect(approveResult.status).toBe("fulfilled");
    expect(applyResult.status).toBe("rejected");
    if (applyResult.status === "rejected") {
      expect(applyResult.reason).toBeInstanceOf(WorkbenchError);
      expect((applyResult.reason as WorkbenchError).code).toBe("revision_conflict");
    }

    const latestReq = getRequirement(repo, req.state.id);
    expect(latestReq.state.stage).toBe("coding");
    expect(latestReq.state.approval).not.toBeNull();
    expect(latestReq.specMarkdown).toBe("原始规范");
  });

  test("pruneProjectTraces cleans expired thread run logs/traces while keeping recent or active ones", async () => {
    const repo = await makeInitializedProject();
    const thr = await createProjectThread(repo, { title: "清理测试" });
    const now = Date.now();
    const oldTs = now - 40 * 86_400_000;

    const oldRunId = "RUN-old-thr";
    await recordThreadAgentRun(
      repo,
      thr.id,
      {
        id: oldRunId,
        action: "ask",
        harness: "agy",
        model: "gemini-4-argon",
        status: "succeeded",
        startedAt: oldTs - 1000,
        endedAt: oldTs,
        exitCode: 0,
        durationMs: 1000,
        logPath: `threads/${thr.id}/runs/run-${oldRunId}.log`,
        tracePath: `threads/${thr.id}/runs/run-${oldRunId}.events.jsonl`,
      },
      "old log content",
    );
    const runsDir = path.join(repo, WORKBENCH_DIR, "threads", thr.id, "runs");
    fs.writeFileSync(path.join(runsDir, `run-${oldRunId}.events.jsonl`), '{"seq":1}\n');

    const activeOldRunId = "RUN-old-active-thr";
    await recordThreadAgentRun(
      repo,
      thr.id,
      {
        id: activeOldRunId,
        action: "ask",
        harness: "agy",
        model: "gemini-4-argon",
        status: "succeeded",
        startedAt: oldTs - 1000,
        endedAt: oldTs,
        exitCode: 0,
        durationMs: 1000,
        logPath: `threads/${thr.id}/runs/run-${activeOldRunId}.log`,
      },
      "protected active log",
    );

    const recentRunId = "RUN-recent-thr";
    await recordThreadAgentRun(
      repo,
      thr.id,
      {
        id: recentRunId,
        action: "ask",
        harness: "agy",
        model: "gemini-4-argon",
        status: "succeeded",
        startedAt: now - 1000,
        endedAt: now,
        exitCode: 0,
        durationMs: 1000,
        logPath: `threads/${thr.id}/runs/run-${recentRunId}.log`,
      },
      "recent log content",
    );

    const pruned = pruneProjectTraces(repo, 30, new Set([activeOldRunId]));
    expect(pruned.deletedFiles).toBe(2);
    expect(fs.existsSync(path.join(runsDir, `run-${oldRunId}.log`))).toBe(false);
    expect(fs.existsSync(path.join(runsDir, `run-${oldRunId}.events.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(runsDir, `run-${activeOldRunId}.log`))).toBe(true);
    expect(fs.existsSync(path.join(runsDir, `run-${recentRunId}.log`))).toBe(true);
  });

  test("会话附件落盘、仅附件消息、安全读取、截断/删除清理与线程隔离", async () => {
    const origHubDir = process.env.WORKBENCH_HUB_DIR;
    process.env.WORKBENCH_HUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thr-att-hub-"));
    try {
      const repo = await makeInitializedProject();
      const thread = await createProjectThread(repo);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const [png, log] = stageUpload([
        { name: "现场截图.png", bytes: pngBytes },
        { name: "error.log", bytes: Buffer.from("ERROR boom\n") },
      ]);
      const appended = await appendThreadMessage(repo, thread.id, {
        actor: "human",
        message: "",
        attachmentIds: [png!.id, log!.id],
      });
      expect(appended.message.message).toBe("");
      expect(appended.message.attachments).toHaveLength(2);
      expect(appended.thread.title).toBe("现场截图.png 等 2 个附件");

      const msgDir = threadMessageAttachmentsDir(repo, thread.id, appended.message.id);
      expect(fs.existsSync(path.join(msgDir, `${png!.id}.png`))).toBe(true);
      expect(fs.existsSync(path.join(msgDir, `${log!.id}.log`))).toBe(true);
      expect(fs.existsSync(path.join(process.env.WORKBENCH_HUB_DIR!, "uploads", png!.id))).toBe(false);

      const image = readThreadMessageAttachment(repo, thread.id, appended.message.id, png!.id);
      expect(image.bytes.equals(pngBytes)).toBe(true);
      expect(image.headers["Content-Disposition"]).toContain("inline");
      expect(image.headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(image.headers["Content-Security-Policy"]).toBe("sandbox");
      const text = readThreadMessageAttachment(repo, thread.id, appended.message.id, log!.id);
      expect(text.headers["Content-Disposition"]).toContain("attachment");

      // 非法/越界/符号链接读取一律拒绝。
      expect(() => readThreadMessageAttachment(repo, thread.id, "../x", png!.id)).toThrow(WorkbenchError);
      expect(() => readThreadMessageAttachment(repo, thread.id, appended.message.id, "../../etc/passwd")).toThrow(WorkbenchError);
      const linkPath = path.join(msgDir, `${png!.id}.png`);
      const outside = path.join(repo, "outside.png");
      fs.renameSync(linkPath, outside);
      fs.symlinkSync(outside, linkPath);
      expect(() => readThreadMessageAttachment(repo, thread.id, appended.message.id, png!.id)).toThrow(WorkbenchError);
      fs.rmSync(linkPath, { force: true });
      fs.renameSync(outside, linkPath);

      // 旧消息截断后附件目录被自动清理。
      const baseThread = getProjectThread(repo, thread.id);
      const evictedId = "M-old-evicted";
      const evictedMeta = {
        id: "ATT-oldrecord",
        name: "old.png",
        mimeType: "image/png",
        size: 4,
        sha256: "a".repeat(64),
        addedAt: Date.now(),
      };
      const oldMessages = Array.from({ length: MAX_THREAD_MESSAGES }, (_, i) => ({
        id: `M-old-${i}`,
        at: Date.now() - 1000,
        actor: "human" as const,
        message: `old ${i}`,
      }));
      oldMessages[0] = { ...oldMessages[0]!, id: evictedId, message: "" };
      (oldMessages[0] as unknown as { attachments: unknown }).attachments = [evictedMeta];
      const diskThread: ProjectThread = {
        ...baseThread,
        revision: baseThread.revision + 1,
        messages: oldMessages,
      };
      fs.writeFileSync(
        path.join(repo, WORKBENCH_DIR, "threads", thread.id, "thread.json"),
        `${JSON.stringify(diskThread, null, 2)}\n`,
      );
      const evictedDir = threadMessageAttachmentsDir(repo, thread.id, evictedId);
      fs.mkdirSync(evictedDir, { recursive: true });
      fs.writeFileSync(path.join(evictedDir, "ATT-oldrecord.png"), "old");

      const extra = stageUpload([{ name: "next.txt", bytes: Buffer.from("next") }]);
      const afterTruncate = await appendThreadMessage(repo, thread.id, {
        actor: "human",
        message: "触发截断",
        attachmentIds: [extra[0]!.id],
      });
      expect(afterTruncate.thread.messages).toHaveLength(MAX_THREAD_MESSAGES);
      expect(afterTruncate.thread.messages.some((m) => m.id === evictedId)).toBe(false);
      expect(fs.existsSync(evictedDir)).toBe(false);

      // 删除会话后附件目录整体清理，无磁盘残留。
      const attRoot = path.join(repo, WORKBENCH_DIR, "threads", thread.id, "attachments");
      expect(fs.existsSync(attRoot)).toBe(true);
      await deleteProjectThread(repo, thread.id);
      expect(fs.existsSync(path.join(repo, WORKBENCH_DIR, "threads", thread.id))).toBe(false);
    } finally {
      if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
      else process.env.WORKBENCH_HUB_DIR = origHubDir;
    }
  });

  test("会话附件白名单/限额沿用暂存校验且与需求附件目录互不影响", async () => {
    const origHubDir = process.env.WORKBENCH_HUB_DIR;
    process.env.WORKBENCH_HUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-thr-att-limit-"));
    try {
      const repo = await makeInitializedProject();
      const thread = await createProjectThread(repo);
      expect(() => stageUpload([{ name: "evil.svg", bytes: Buffer.from("<svg/>") }])).toThrow(WorkbenchError);
      expect(() => stageUpload([{ name: "evil.html", bytes: Buffer.from("<html/>") }])).toThrow(WorkbenchError);
      expect(() => stageUpload([{ name: "run.sh", bytes: Buffer.from("#!/bin/sh") }])).toThrow(WorkbenchError);

      const staged = stageUpload([{ name: "ok.txt", bytes: Buffer.from("ok") }]);
      await expect(
        appendThreadMessage(repo, thread.id, {
          actor: "human",
          message: "",
          attachmentIds: ["../../etc/passwd"],
        }),
      ).rejects.toThrow(WorkbenchError);
      expect(fs.readdirSync(path.join(repo, WORKBENCH_DIR, "items"))).toHaveLength(0);
      const ok = await appendThreadMessage(repo, thread.id, {
        actor: "human",
        message: "带附件",
        attachmentIds: [staged[0]!.id],
      });
      expect(ok.message.attachments).toHaveLength(1);
      expect(fs.readdirSync(path.join(repo, WORKBENCH_DIR, "items"))).toHaveLength(0);
    } finally {
      if (origHubDir === undefined) delete process.env.WORKBENCH_HUB_DIR;
      else process.env.WORKBENCH_HUB_DIR = origHubDir;
    }
  });
});
