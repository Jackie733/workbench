import { describe, expect, test } from "bun:test";
import {
  extractDesignSummary,
  shouldCollapseDesignByDefault,
} from "../../src/web/components/workspace/shared.tsx";
import { parseUnifiedDiff, renderMarkdown, renderSimpleLineDiff } from "../../src/web/render.ts";

describe("web markdown and diff renderers", () => {
  test("renders GFM markdown safely and strips XSS vectors", () => {
    const html = renderMarkdown(
      [
        "# 方案标题",
        "",
        "包含 **加粗**、`inline_code`、[安全链接](https://example.com) 与 [危险链接](javascript:alert(1))。",
        "",
        "- [x] 已完成",
        "- [ ] 待完成",
        "",
        "| 字段 | 说明 |",
        "| --- | --- |",
        "| id | 编号 |",
        "",
        "```ts",
        "const x = '<script>alert(1)</script>';",
        "```",
      ].join("\n"),
    );

    expect(html).toContain("<h1>方案标题</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<code>inline_code</code>");
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toContain("javascript:alert");
    expect(html).toContain("☑ 已完成");
    expect(html).toContain("☐ 待完成");
    expect(html).toContain("<table>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  test("parses unified git diff per file and counts additions/deletions", () => {
    const parsed = parseUnifiedDiff(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 111..222 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,3 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "+const c = 4;",
      ].join("\n"),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.path).toBe("src/a.ts");
    expect(parsed[0]!.additions).toBe(2);
    expect(parsed[0]!.deletions).toBe(1);
  });

  test("computes readable line diff between markdown design versions", () => {
    const html = renderSimpleLineDiff("第一行\n旧方案\n第三行", "第一行\n新方案\n第三行");
    expect(html).toContain("-旧方案");
    expect(html).toContain("+新方案");
  });

  test("extracts human summary TL;DR while ignoring fenced headings and trailing criteria blocks", () => {
    const zh = extractDesignSummary([
      "# 技术方案",
      "",
      "## 人类速览",
      "- 改前需要手动切分支",
      "- 改后自动在沙箱隔离执行",
      "",
      "## 模块拆解",
      "```md",
      "## 人类速览",
      "代码块内的假标题",
      "```",
      "",
      "```workbench-criteria",
      '[{"id":"AC-1","description":"ok","command":"echo ok"}]',
      "```",
    ].join("\n"));
    expect(zh.summaryMarkdown).toBe("- 改前需要手动切分支\n- 改后自动在沙箱隔离执行");
    expect(zh.lineCount).toBe(12);

    const en = extractDesignSummary([
      "### Human Summary",
      "- Simplifies approval screen",
      "### Architecture",
      "Details here",
    ].join("\n"));
    expect(en.summaryMarkdown).toBe("- Simplifies approval screen");

    const tldr = extractDesignSummary("## TL;DR\n- Fast path only\n\n## Details\nMore");
    expect(tldr.summaryMarkdown).toBe("- Fast path only");

    const legacy = extractDesignSummary("# 旧版方案\n\n## 详细设计\n无速览段落");
    expect(legacy.summaryMarkdown).toBeNull();
    expect(legacy.lineCount).toBe(4);

    const nestedFence = extractDesignSummary([
      "# 方案示例",
      "",
      "````markdown",
      "```md",
      "```",
      "## 人类速览",
      "- 代码示例内嵌标题不应误提为方案速览",
      "````",
      "",
      "## 架构说明",
      "- 正文",
    ].join("\n"));
    expect(nestedFence.summaryMarkdown).toBeNull();

    expect(shouldCollapseDesignByDefault({ summaryMarkdown: "- 速览", lineCount: 5 })).toBe(true);
    expect(shouldCollapseDesignByDefault({ summaryMarkdown: null, lineCount: 15 })).toBe(false);
    expect(shouldCollapseDesignByDefault({ summaryMarkdown: null, lineCount: 16 })).toBe(true);
  });
});
