import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentAction, AgentRunRecord, RequirementDetail } from "../../src/core/types.ts";
import { DiscussStreamCard } from "../../src/web/components/DiscussStreamCard.tsx";
import { TimelineRunsTab } from "../../src/web/components/ExecutionAuditTab.tsx";
import { AGENT_RUN_TONE } from "../../src/web/state.ts";

function makeRun(id: string, action: AgentAction, status: AgentRunRecord["status"]): AgentRunRecord {
  return {
    id,
    action,
    harness: "omp",
    model: "opencode-go/deepseek-v4.1-flash",
    status,
    startedAt: 0,
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    logPath: "",
  };
}

const DETAIL = {
  state: {
    id: "REQ-009",
    timeline: [],
    agentRuns: [
      makeRun("run-running", "implement", "running"),
      makeRun("run-succeeded", "design", "succeeded"),
      makeRun("run-failed", "implement", "failed"),
      makeRun("run-cancelled", "implement", "cancelled"),
    ],
  },
} as unknown as RequirementDetail;

const TONE_CLASS: Record<string, string> = {
  info: "bg-info/8 text-info-foreground",
  success: "bg-success/8 text-success-foreground",
  danger: "bg-destructive/8 text-destructive-foreground",
  neutral: "bg-secondary text-secondary-foreground",
};

function badgePattern(tone: string, label: string): RegExp {
  const cls = (TONE_CLASS[tone] ?? tone).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`class="[^"]*${cls}[^"]*"[^>]*data-slot="badge"[^>]*>(?:(?!</span>)[\\s\\S])*${escaped}`);
}

describe("REQ-009 Agent 运行状态色板", () => {
  test("四态映射稳定，执行中不得使用警示色", () => {
    expect(AGENT_RUN_TONE).toEqual({
      running: "info",
      succeeded: "success",
      failed: "danger",
      cancelled: "neutral",
    });
    expect(AGENT_RUN_TONE.running).not.toBe("danger");
  });

  test("时间线运行徽标按状态渲染对应色板", () => {
    const html = renderToStaticMarkup(<TimelineRunsTab d={DETAIL} />);

    expect(html).toMatch(badgePattern("info", "实施 · 执行中"));
    expect(html).not.toMatch(badgePattern("danger", "实施 · 执行中"));
    expect(html).toMatch(badgePattern("success", "设计 · 已完成"));
    expect(html).toMatch(badgePattern("danger", "实施 · 失败"));
    expect(html).toMatch(badgePattern("neutral", "实施 · 已终止"));
  });
});

describe("DiscussStreamCard 单一加载状态契约", () => {
  const askRun = makeRun("run-ask-1", "ask", "running");

  test("连接阶段仅展示单个 typing indicator，头部无重复 spinner 徽章", () => {
    const html = renderToStaticMarkup(
      <DiscussStreamCard run={askRun} rawLog="" language="zh-CN" />,
    );
    expect(html).not.toContain("正在思考并解答");
    expect(html.match(/class="[^"]*\bspin\b/g) ?? []).toHaveLength(0);
    expect(html).toContain('data-slot="chat-typing-indicator"');
  });

  test("思考阶段仅在折叠步骤栏展示单个 spinner，不叠加头部徽章与底部 typing indicator", () => {
    const html = renderToStaticMarkup(
      <DiscussStreamCard
        run={askRun}
        liveDelta={{ thinking: "先检查文件结构", text: "" }}
        rawLog=""
        language="zh-CN"
      />,
    );
    expect(html).not.toContain("正在思考并解答");
    expect(html.match(/class="[^"]*\bspin\b/g) ?? []).toHaveLength(1);
    expect(html).not.toContain('data-slot="chat-typing-indicator"');
  });

  test("流式输出正文后折叠步骤栏不再转圈", () => {
    const html = renderToStaticMarkup(
      <DiscussStreamCard
        run={askRun}
        liveDelta={{ thinking: "已完成分析", text: "这是流式回复内容" }}
        rawLog=""
        language="zh-CN"
      />,
    );
    expect(html.match(/class="[^"]*\bspin\b/g) ?? []).toHaveLength(0);
    expect(html).toContain("思考过程");
    expect(html).toContain("这是流式回复内容");
  });
});