import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Loader2, Search } from "lucide-react";
import type { RunTraceEvent } from "../../../core/types.ts";
import { isBriefPreToolCommentary } from "../../../core/reply_segments.ts";
import { api } from "../../api.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { shortenDisplayPath } from "../../lib/consoleFormat.ts";
import { formatDurationHuman } from "../../state.ts";
import { ConsoleMarkdown } from "../ConsoleMarkdown.tsx";
import { Icon } from "../Icon.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

interface FinalizedToolStep {
  callId: string;
  toolName: string;
  summary: string;
  isError: boolean;
}

/**
 * 已落盘 Agent 回复顶部的轻量可折叠「调研步骤 / 思考过程」摘要条。
 * 默认折叠零开销；展开时按需懒加载该 run 的 trace 事件，保证与流式态体验一致。
 */
export function ThreadMessageSteps({
  threadId,
  runId,
  projectId,
  toolCallsCount,
  durationMs,
  replyText,
  language,
}: {
  threadId: string;
  runId: string;
  projectId: string | null;
  toolCallsCount: number;
  durationMs?: number;
  replyText?: string;
  language: UiLanguage;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [events, setEvents] = useState<RunTraceEvent[] | null>(null);

  useEffect(() => {
    if (!open || events !== null) return;
    let cancelled = false;
    setLoading(true);
    void api
      .getThreadRunTrace(threadId, runId, 0, 500, projectId)
      .then((res) => {
        if (!cancelled) setEvents(res.events ?? []);
      })
      .catch(() => {
        if (!cancelled) setEvents([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, events, threadId, runId, projectId]);

  const parsed = useMemo(() => {
    if (!events) return null;
    const tools: FinalizedToolStep[] = [];
    const indexById = new Map<string, number>();
    const notes: string[] = [];
    let pendingMsgs: string[] = [];
    const thoughts: string[] = [];

    const normalizedReply = (replyText ?? "").trim();
    for (const ev of events) {
      if (ev.type === "thinking" && ev.text.trim()) {
        thoughts.push(ev.text.trim());
      } else if (ev.type === "assistant.message" && ev.text.trim()) {
        pendingMsgs.push(ev.text.trim());
      } else if (ev.type === "tool.start") {
        if (pendingMsgs.length > 0) {
          for (const msg of pendingMsgs) {
            if (isBriefPreToolCommentary(msg, ev.toolName)) {
              notes.push(msg);
            } else if (!normalizedReply || !normalizedReply.includes(msg.slice(0, 120))) {
              // 兼容历史已落盘但旧版未拼接到正文的实质性输出，仍以 Markdown 完整可读地展示于步骤区。
              notes.push(msg);
            }
          }
          pendingMsgs = [];
        }
        const idx = tools.length;
        indexById.set(ev.callId, idx);
        tools.push({
          callId: ev.callId,
          toolName: ev.toolName,
          summary: ev.summary,
          isError: false,
        });
      } else if (ev.type === "tool.end") {
        const idx = indexById.get(ev.callId);
        if (idx !== undefined && tools[idx]) {
          tools[idx] = { ...tools[idx]!, isError: Boolean(ev.isError) };
        } else {
          tools.push({
            callId: ev.callId,
            toolName: ev.toolName,
            summary: ev.summary,
            isError: Boolean(ev.isError),
          });
        }
      }
    }

    return { tools, notes, thoughts };
  }, [events, replyText]);

  const summaryLabel = [
    t(language, "drawer.toolStepsSummary", { count: toolCallsCount }),
    durationMs !== undefined ? formatDurationHuman(durationMs) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="mb-2 rounded-xl border border-border/70 bg-muted/40 overflow-hidden"
      data-testid={`thread-msg-steps-${runId}`}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground">
        <Icon icon={open ? ChevronDown : ChevronRight} size={14} />
        <Icon icon={Search} size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{summaryLabel}</span>
      </CollapsibleTrigger>

      <CollapsiblePanel>
        <ScrollArea
          className="h-auto border-t border-border/70"
          viewportProps={{ className: "max-h-[220px]" }}
          contentProps={{ className: "flex flex-col gap-1 px-2.5 py-2" }}
          overscrollContain
        >
          {loading ? (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Icon icon={Loader2} size={14} className="spin shrink-0" />
              <span>{t(language, "drawer.stepsLoading")}</span>
            </div>
          ) : parsed && (parsed.tools.length > 0 || parsed.thoughts.length > 0 || parsed.notes.length > 0) ? (
            <>
              {parsed.tools.map((tool) => (
                <div
                  key={tool.callId}
                  className={`flex items-center gap-1.5 text-xs ${
                    tool.isError ? "text-destructive-foreground" : "text-muted-foreground"
                  }`}
                >
                  <Icon icon={tool.isError ? AlertTriangle : Check} size={14} className="shrink-0" />
                  <span className="shrink-0 font-mono font-medium text-foreground">{tool.toolName}</span>
                  {tool.summary && (
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={tool.summary}>
                      {shortenDisplayPath(tool.summary)}
                    </span>
                  )}
                </div>
              ))}
              {parsed.notes.length > 0 && (
                <div className="mt-1 flex flex-col gap-1.5 border-t border-dashed border-border pt-1.5">
                  {parsed.notes.map((note, idx) => (
                    <ConsoleMarkdown key={idx} text={note} language={language} variant="thinking" />
                  ))}
                </div>
              )}
              {parsed.thoughts.length > 0 && (
                <div className="mt-1 border-t border-dashed border-border pt-1.5">
                  <ConsoleMarkdown
                    text={parsed.thoughts[parsed.thoughts.length - 1]!}
                    language={language}
                    variant="thinking"
                  />
                </div>
              )}
            </>
          ) : (
            <div className="text-xs text-muted-foreground">{t(language, "drawer.stepsEmpty")}</div>
          )}
        </ScrollArea>
      </CollapsiblePanel>
    </Collapsible>
  );
}
