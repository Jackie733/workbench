import { describe, expect, test } from "bun:test";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { inferToolShape, resolveLiveReplyText } from "../../src/web/lib/toolShape.ts";

describe("inferToolShape", () => {
  test("parses command tool with exitCode and last 5 lines truncation", () => {
    const output = Array.from({ length: 9 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    const shape = inferToolShape({
      kind: "tool",
      category: "bash",
      toolName: "bash",
      title: "bun run typecheck",
      status: "error",
      detail: JSON.stringify({ command: "bun run typecheck" }),
      output,
      exitCode: 2,
    });
    expect(shape).toEqual({
      kind: "command",
      command: "bun run typecheck",
      exitCode: 2,
      tailLines: ["line-5", "line-6", "line-7", "line-8", "line-9"],
      totalOutputLines: 9,
      truncated: true,
    });
  });

  test("parses patch tool from JSON Target/Replacement or old_string/new_string", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "edit_file",
      title: "src/foo.ts",
      status: "done",
      detail: JSON.stringify({
        Path: "src/foo.ts",
        Target: "const a = 1;\nconst b = 2;",
        Replacement: "const a = 10;\nconst b = 20;\nconst c = 30;",
      }),
      filesTouched: ["src/foo.ts"],
    });
    expect(shape.kind).toBe("patch");
    if (shape.kind === "patch") {
      expect(shape.filePath).toBe("src/foo.ts");
      expect(shape.additions).toBe(3);
      expect(shape.deletions).toBe(2);
      expect(shape.diffLines[0]).toEqual({ kind: "del", text: "-const a = 1;" });
      expect(shape.diffLines[2]).toEqual({ kind: "add", text: "+const a = 10;" });
    }
  });

  test("parses unified diff patch from tool detail/output", () => {
    const diff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " export const x = 1;",
      "-export const y = 2;",
      "+export const y = 3;",
      "+export const z = 4;",
    ].join("\n");
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "apply_patch",
      title: "apply_patch",
      status: "done",
      detail: diff,
    });
    expect(shape.kind).toBe("patch");
    if (shape.kind === "patch") {
      expect(shape.filePath).toBe("src/a.ts");
      expect(shape.additions).toBe(2);
      expect(shape.deletions).toBe(1);
      expect(shape.diffLines.some((l) => l.kind === "hunk")).toBe(true);
    }
  });

  test("parses write tool with filePath and lineCount", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "write_file",
      title: "src/new.ts",
      status: "done",
      detail: JSON.stringify({ path: "src/new.ts", content: "line1\nline2\nline3" }),
      filesTouched: ["src/new.ts"],
    });
    expect(shape).toEqual({
      kind: "write",
      filePath: "src/new.ts",
      lineCount: 3,
      preview: "line1\nline2\nline3",
    });
  });

  test("parses plan checklist tool", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "other",
      toolName: "update_steps",
      title: "update_steps",
      status: "done",
      detail: JSON.stringify({
        steps: [
          { title: "Read code", status: "done" },
          { title: "Patch bug", status: "in_progress" },
          { title: "Run tests", status: "pending" },
        ],
      }),
    });
    expect(shape).toEqual({
      kind: "plan",
      items: [
        { label: "Read code", status: "done" },
        { label: "Patch bug", status: "in_progress" },
        { label: "Run tests", status: "pending" },
      ],
    });
  });

  test("falls back to other for read/search/thinking steps", () => {
    expect(
      inferToolShape({
        kind: "tool",
        category: "read",
        toolName: "read_file",
        title: "README.md",
        status: "done",
      }),
    ).toEqual({ kind: "other" });
    expect(
      inferToolShape({
        kind: "thinking",
        title: "Analyzing",
        status: "done",
      }),
    ).toEqual({ kind: "other" });
  });
});

describe("resolveLiveReplyText", () => {
  test("hides brief pre-tool commentary once tool starts so live reply matches persisted reply", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "我先看看配置文件。" },
      {
        seq: 2,
        ts: 110,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "read_file",
        category: "read",
        summary: "read_file",
      },
    ];

    expect(
      resolveLiveReplyText(events, {
        text: "我先看看配置文件。\n\n已完成修改，测试全部通过。",
        segmentText: "已完成修改，测试全部通过。",
      }),
    ).toBe("已完成修改，测试全部通过。");
  });

  test("streams raw delta.text smoothly before any tool or assistant.message arrives", () => {
    expect(
      resolveLiveReplyText([], {
        text: "正在流式输出正文…",
        segmentText: "正在流式输出正文…",
      }),
    ).toBe("正在流式输出正文…");
  });

  test("retains substantial structured pre-tool answer and appends post-tool segment", () => {
    const substantial = "## 分析结果\n\n- 第 1 点问题\n- 第 2 点问题";
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: substantial },
      {
        seq: 2,
        ts: 110,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "edit_file",
        category: "write",
        summary: "edit_file",
      },
    ];

    expect(
      resolveLiveReplyText(events, {
        text: `${substantial}\n\n已修复完毕。`,
        segmentText: "已修复完毕。",
      }),
    ).toBe(`${substantial}\n\n已修复完毕。`);
  });
});
