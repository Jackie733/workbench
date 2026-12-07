import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Search,
  Sparkles,
} from "lucide-react";
import type { AgentRunRecord, RunTraceEvent } from "../../core/types.ts";
import { isBriefPreToolCommentary } from "../../core/reply_segments.ts";
import { t, type UiLanguage } from "../i18n.ts";
import { shortenDisplayPath } from "../lib/consoleFormat.ts";
import type { LiveStreamDelta } from "../stores/streamStore.ts";
import {
  ChatBubble,
  ChatMessageAvatar,
  ChatMessageContent,
  ChatMessageHeader,
  ChatMessageLayout,
  ChatTypingIndicator,
} from "./chat/index.ts";
import { ConsoleMarkdown } from "./ConsoleMarkdown.tsx";
import { Icon } from "./Icon.tsx";
import { LiveTimer } from "./Primitives.tsx";
import { Badge } from "./ui/badge.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";

interface LiveToolStep {
  callId: string;
  toolName: string;
  category: string;
  summary: string;
  ended: boolean;
  isError: boolean;
}

function stripCommandHeader(rawLog: string): string {
  const withoutCmd = rawLog.replace(/^\$ [^\n]*\n?/, "");
  return withoutCmd
    .split(/\r?\n/)
    .filter((line) => !/^\u26A1\s|^session id:/i.test(line.trim()))
    .join("\n")
    .trim();
}

export function DiscussStreamCard({
  run,
  traceEvents,
  liveDelta,
  rawLog,
  language,
}: {
  run: AgentRunRecord;
  traceEvents?: RunTraceEvent[];
  liveDelta?: LiveStreamDelta;
  rawLog: string;
  language: UiLanguage;
}) {
  const [stepsExpanded, setStepsExpanded] = useState(false);

  const derived = useMemo(() => {
    const tools: LiveToolStep[] = [];
    const toolIndexById = new Map<string, number>();
    const thinkingBlocks: string[] = [];
    const stepNotes: string[] = [];
    const allAssistantMessages: string[] = [];
    const retainedAssistantMessages: string[] = [];
    let pendingAssistantMessages: string[] = [];
    const timelineSegments: Array<
      | { kind: "assistant"; key: string; text: string }
      | { kind: "steer"; key: string; text: string; mode: string }
    > = [];

    for (const ev of traceEvents ?? []) {
      if (ev.type === "thinking" && ev.text.trim()) {
        thinkingBlocks.push(ev.text.trim());
      } else if (ev.type === "assistant.message" && ev.text.trim()) {
        const clean = ev.text.trim();
        allAssistantMessages.push(clean);
        pendingAssistantMessages.push(clean);
        timelineSegments.push({ kind: "assistant", key: `asst-${ev.seq}`, text: clean });
      } else if (ev.type === "user.steer" && ev.text.trim()) {
        timelineSegments.push({ kind: "steer", key: `steer-${ev.seq}`, text: ev.text.trim(), mode: ev.mode });
      } else if (ev.type === "tool.start") {
        // 仅简短工具前过渡旁白归入折叠步骤区；实质性正文与交互提问工具前的回复留在主气泡，避免被隐藏。
        if (pendingAssistantMessages.length > 0) {
          for (const msg of pendingAssistantMessages) {
            if (isBriefPreToolCommentary(msg, ev.toolName)) {
              stepNotes.push(msg);
            } else {
              retainedAssistantMessages.push(msg);
            }
          }
          pendingAssistantMessages = [];
        }
        const idx = tools.length;
        toolIndexById.set(ev.callId, idx);
        tools.push({
          callId: ev.callId,
          toolName: ev.toolName,
          category: ev.category,
          summary: ev.summary,
          ended: false,
          isError: false,
        });
      } else if (ev.type === "tool.end") {
        const idx = toolIndexById.get(ev.callId);
        if (idx !== undefined && tools[idx]) {
          tools[idx] = {
            ...tools[idx]!,
            ended: true,
            isError: Boolean(ev.isError),
          };
        } else {
          tools.push({
            callId: ev.callId,
            toolName: ev.toolName,
            category: ev.category,
            summary: ev.summary,
            ended: true,
            isError: Boolean(ev.isError),
          });
        }
      }
    }

    const liveThinking = liveDelta?.thinking?.trim() ?? "";
    const allThinking = [...thinkingBlocks, ...(liveThinking ? [liveThinking] : [])];

    const liveText = liveDelta?.text ?? "";
    const hasActiveTool = tools.some((item) => !item.ended);
    const activeFinalParts = [
      ...retainedAssistantMessages,
      ...pendingAssistantMessages,
      ...(liveText ? [liveText] : []),
    ];
    const structuredAnswer =
      activeFinalParts.join("\n\n").trim() ||
      (!hasActiveTool && !liveThinking ? (allAssistantMessages[allAssistantMessages.length - 1] ?? "") : "");
    const hasSteer = timelineSegments.some((seg) => seg.kind === "steer");

    const hasStructuredActivity =
      tools.length > 0 || allThinking.length > 0 || timelineSegments.length > 0 || structuredAnswer.length > 0;
    const fallbackText = !hasStructuredActivity ? stripCommandHeader(rawLog) : "";
    const answerMarkdown = structuredAnswer || fallbackText;

    const runningTool = [...tools].reverse().find((item) => !item.ended) ?? null;

    return {
      tools,
      allThinking,
      stepNotes,
      timelineSegments,
      hasSteer,
      liveText,
      answerMarkdown,
      runningTool,
      isStreamingThinking: Boolean(liveThinking) && !liveText,
    };
  }, [traceEvents, liveDelta, rawLog]);

  const hasSteps = derived.tools.length > 0 || derived.allThinking.length > 0 || derived.stepNotes.length > 0;
  const isStepActive = Boolean(
    derived.runningTool ||
      derived.isStreamingThinking ||
      (hasSteps && !derived.answerMarkdown && !derived.hasSteer),
  );
  const stepLabel = derived.runningTool
    ? `${t(language, "drawer.toolStepRunning", { tool: derived.runningTool.toolName })}${
        derived.runningTool.summary ? ` · ${shortenDisplayPath(derived.runningTool.summary)}` : ""
      }`
    : derived.isStreamingThinking || (hasSteps && !derived.answerMarkdown && !derived.hasSteer && derived.tools.length === 0)
      ? t(language, "drawer.thinkingLive")
      : derived.tools.length > 0
        ? t(language, "drawer.toolStepsSummary", { count: derived.tools.length })
        : t(language, "drawer.thoughtSummary");

  return (
    <ChatMessageLayout
      align="start"
      className="discuss-streaming"
      data-testid="discuss-stream-card"
    >
      <ChatMessageHeader className="w-full">
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {run.harness} · {run.model}
          </span>
          <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
            <LiveTimer startedAt={run.startedAt} />
          </span>
        </div>
      </ChatMessageHeader>

      <ChatMessageAvatar>
        <span
          className="inline-flex size-7 items-center justify-center rounded-full border border-primary/40 bg-primary/10 text-primary"
          aria-hidden="true"
        >
          <Icon icon={Sparkles} size={14} />
        </span>
      </ChatMessageAvatar>

      <ChatMessageContent>
        <div className="flex w-full min-w-0 flex-col gap-2">
          {hasSteps && (
            <Collapsible
              open={stepsExpanded}
              onOpenChange={setStepsExpanded}
              className="rounded-xl border border-border/80 bg-muted/50 overflow-hidden"
              data-testid="discuss-stream-steps"
            >
              <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground">
                <Icon icon={stepsExpanded ? ChevronDown : ChevronRight} size={14} />
                {isStepActive ? (
                  <Icon icon={Loader2} size={14} className="spin shrink-0" />
                ) : (
                  <Icon icon={Search} size={14} className="shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">{stepLabel}</span>
              </CollapsibleTrigger>

              <CollapsiblePanel>
                <ScrollArea
                  className="h-auto border-t border-border/70"
                  viewportProps={{ className: "max-h-[180px]" }}
                  contentProps={{ className: "flex flex-col gap-1 px-2.5 py-2" }}
                  overscrollContain
                >
                  {derived.tools.map((tool) => (
                    <div
                      key={tool.callId}
                      className={`flex items-center gap-1.5 text-xs ${
                        tool.isError ? "text-destructive-foreground" : "text-muted-foreground"
                      }`}
                    >
                      {!tool.ended ? (
                        <Icon icon={Loader2} size={14} className="spin shrink-0" />
                      ) : (
                        <Icon icon={tool.isError ? AlertTriangle : Check} size={14} className="shrink-0" />
                      )}
                      <span className="shrink-0 font-mono font-medium text-foreground">{tool.toolName}</span>
                      {tool.summary && (
                        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={tool.summary}>
                          {shortenDisplayPath(tool.summary)}
                        </span>
                      )}
                    </div>
                  ))}
                  {derived.stepNotes.length > 0 && (
                    <div className="mt-1 flex flex-col gap-1.5 border-t border-dashed border-border pt-1.5">
                      {derived.stepNotes.map((note, idx) => (
                        <ConsoleMarkdown key={idx} text={note} language={language} variant="thinking" />
                      ))}
                    </div>
                  )}
                  {derived.allThinking.length > 0 && (
                    <div className="mt-1 border-t border-dashed border-border pt-1.5">
                      <ConsoleMarkdown
                        text={derived.allThinking[derived.allThinking.length - 1]!}
                        language={language}
                        variant="thinking"
                      />
                    </div>
                  )}
                </ScrollArea>
              </CollapsiblePanel>
            </Collapsible>
          )}

          <div className="w-full min-w-0" data-testid="discuss-stream-output">
            {derived.hasSteer ? (
              <div className="flex w-full min-w-0 flex-col gap-2">
                {derived.timelineSegments.map((seg) =>
                  seg.kind === "steer" ? (
                    <div
                      key={seg.key}
                      className="discuss-stream-steer"
                      data-testid="discuss-stream-steer"
                      data-steer-mode={seg.mode}
                    >
                      <Badge size="sm" variant="info">{t(language, "drawer.steerBadge")}</Badge>
                      <div className="discuss-stream-steer-text">{seg.text}</div>
                    </div>
                  ) : (
                    <ChatBubble key={seg.key} align="start" variant="plain" className="w-full">
                      <div className="discuss-ai-body">
                        <ConsoleMarkdown text={seg.text} language={language} />
                      </div>
                    </ChatBubble>
                  ),
                )}
                {derived.liveText ? (
                  <ChatBubble align="start" variant="plain" className="w-full">
                    <div className="discuss-ai-body">
                      <ConsoleMarkdown text={derived.liveText} language={language} />
                      <span className="discuss-stream-cursor" aria-hidden="true" />
                    </div>
                  </ChatBubble>
                ) : !isStepActive ? (
                  <ChatTypingIndicator label={t(language, "drawer.generatingLive")} />
                ) : null}
              </div>
            ) : derived.answerMarkdown ? (
              <ChatBubble align="start" variant="plain" className="w-full">
                <div className="discuss-ai-body">
                  <ConsoleMarkdown text={derived.answerMarkdown} language={language} />
                  <span className="discuss-stream-cursor" aria-hidden="true" />
                </div>
              </ChatBubble>
            ) : !hasSteps ? (
              <ChatTypingIndicator label={t(language, "drawer.connecting")} />
            ) : null}
          </div>
        </div>
      </ChatMessageContent>
    </ChatMessageLayout>
  );
}
