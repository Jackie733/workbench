import { describe, expect, test } from "bun:test";
import {
  createReplySegmentTracker,
  isBriefPreToolCommentary,
  isUserInteractionTool,
  partitionTraceAssistantMessages,
} from "../../src/core/reply_segments.ts";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { ElicitationBroker, parseElicitationSchema } from "../../src/hub/elicitation_broker.ts";

describe("reply_segments", () => {
  test("classifies brief pre-tool narration vs substantive replies and question tools", () => {
    expect(isUserInteractionTool("question")).toBe(true);
    expect(isUserInteractionTool("ask_user_question")).toBe(true);
    expect(isUserInteractionTool("shell")).toBe(false);

    expect(isBriefPreToolCommentary("我先核对文档和代码。", "shell")).toBe(true);
    expect(isBriefPreToolCommentary("Let me inspect acp_driver.ts first.", "read")).toBe(true);
    // Any text before a user-interaction tool stays in main reply
    expect(isBriefPreToolCommentary("请从以下方案中选择：", "question")).toBe(false);
    // Structured Markdown (headings, tables, lists, paragraphs) stays in main reply even before research tools
    expect(isBriefPreToolCommentary("## 结论\n\n- 要点 1\n- 要点 2", "read")).toBe(false);
    expect(isBriefPreToolCommentary("| 列1 | 列2 |\n|---|---|\n| A | B |", "shell")).toBe(false);
    expect(isBriefPreToolCommentary("a".repeat(260), "read")).toBe(false);
  });

  test("preserves substantive answer before question tool while stripping brief pre-tool narration", () => {
    const tracker = createReplySegmentTracker();
    tracker.pushAssistantMessage("我先核对文档和代码。");
    tracker.onToolCall("shell");

    const mainAnalysis = "## 结论先说\n\n- 空参数来自 OpenCode ACP 两步上报。\n- 不会增加模型 token 消耗。";
    tracker.pushAssistantMessage(mainAnalysis);
    tracker.onToolCall("question");

    const closing = "请确认选择方案 A 还是方案 B。";
    tracker.pushAssistantMessage(closing);

    expect(tracker.buildReply()).toBe(`${mainAnalysis}\n\n${closing}`);
  });

  test("partitionTraceAssistantMessages mirrors backend segmentation rules", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1, type: "assistant.message", turnIndex: 1, text: "先查一下源码。" },
      { seq: 2, ts: 2, type: "tool.start", turnIndex: 1, callId: "c1", toolName: "read", category: "read", summary: "a.ts" },
      { seq: 3, ts: 3, type: "assistant.message", turnIndex: 1, text: "## 详细分析\n\n这里是完整的 Markdown 正文回答。" },
      { seq: 4, ts: 4, type: "tool.start", turnIndex: 1, callId: "c2", toolName: "question", category: "other", summary: "question" },
      { seq: 5, ts: 5, type: "assistant.message", turnIndex: 1, text: "请拍板。" },
    ];
    const res = partitionTraceAssistantMessages(events);
    expect(res.commentaryNotes).toEqual(["先查一下源码。"]);
    expect(res.answerSegments).toEqual([
      "## 详细分析\n\n这里是完整的 Markdown 正文回答。",
      "请拍板。",
    ]);
  });
});

describe("ElicitationBroker & parseElicitationSchema", () => {
  test("parses OpenCode ACP oneOf/anyOf form schema and folds *_custom companion fields", () => {
    const fields = parseElicitationSchema({
      type: "object",
      properties: {
        scope: {
          type: "string",
          title: "收敛方案",
          oneOf: [
            { const: "A", title: "A. 最小方案", description: "不加新事件类型" },
            { const: "B", title: "B. 实时刷新", description: "保留 tool.update" },
          ],
        },
        scope_custom: {
          type: "string",
          title: "收敛方案 (other)",
          description: "Type your own answer",
        },
        tags: {
          type: "array",
          title: "附加项",
          items: {
            anyOf: [
              { const: "tests", title: "补充测试" },
              { const: "docs", title: "更新文档" },
            ],
          },
        },
        tags_custom: {
          type: "string",
          title: "附加项 (other)",
          description: "Add your own answer",
        },
      },
      required: ["scope"],
    });

    expect(fields).toHaveLength(2);
    expect(fields[0]).toEqual({
      key: "scope",
      kind: "single_select",
      title: "收敛方案",
      required: true,
      options: [
        { value: "A", label: "A. 最小方案", description: "不加新事件类型" },
        { value: "B", label: "B. 实时刷新", description: "保留 tool.update" },
      ],
      customFieldKey: "scope_custom",
      customPlaceholder: "Type your own answer",
    });
    expect(fields[1]?.kind).toBe("multi_select");
    expect(fields[1]?.customFieldKey).toBe("tags_custom");
  });

  test("suspends request until resolved by human and cancels cleanly on clearRun", async () => {
    const events: string[] = [];
    const broker = new ElicitationBroker({
      onPendingCountChanged: (_runId, next, prev) => events.push(`count:${prev}->${next}`),
      onRequested: (item) => events.push(`req:${item.message}`),
      onResolved: (payload) => events.push(`res:${payload.action}:${payload.source}`),
    });

    broker.registerRun({
      runId: "RUN-1",
      root: process.cwd(),
      requirementId: "REQ-065",
      threadId: "thr-1",
      action: "ask",
      harness: "opencode",
    });

    const pendingPromise = broker.request("RUN-1", {
      toolCallId: "tc-q1",
      message: "请选择方案",
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: "方案",
            oneOf: [
              { const: "A", title: "方案 A" },
              { const: "B", title: "方案 B" },
            ],
          },
        },
        required: ["choice"],
      },
    });

    const pending = broker.listPending({ runId: "RUN-1" });
    expect(pending).toHaveLength(1);
    expect(broker.getWaitingCount("RUN-1")).toBe(1);

    broker.resolve({
      runId: "RUN-1",
      elicitationId: pending[0]!.elicitationId,
      response: { action: "accept", content: { choice: "A" } },
    });

    await expect(pendingPromise).resolves.toEqual({ action: "accept", content: { choice: "A" } });
    expect(broker.getWaitingCount("RUN-1")).toBe(0);

    // Second request cancelled via clearRun
    const p2 = broker.request("RUN-1", {
      message: "第二个问题",
      requestedSchema: {
        type: "object",
        properties: { note: { type: "string", title: "备注" } },
      },
    });
    broker.clearRun("RUN-1");
    await expect(p2).resolves.toEqual({ action: "cancel" });
    expect(events).toEqual([
      "count:0->1",
      "req:请选择方案",
      "count:1->0",
      "res:accept:human",
      "count:0->1",
      "req:第二个问题",
      "count:1->0",
      "res:cancel:run_cleanup",
    ]);
  });
});
