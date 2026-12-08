import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Paperclip,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  ReviewFinding,
  RunTraceEvent,
  TaskMessage,
  TaskMessageStepSummary,
} from "../../../core/types.ts";
import { api, taskAttachmentUrl, type LiveRunInfo } from "../../api.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardHeader, CardPanel } from "../ui/card.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

function buildStepSummaryLine(summary: TaskMessageStepSummary): string {
  const parts: string[] = [];
  if (summary.thinkingMs && summary.thinkingMs > 0) {
    parts.push(`思考 ${Math.max(1, Math.round(summary.thinkingMs / 1000))}s`);
  }
  if (summary.readFiles > 0) {
    parts.push(`读取 ${summary.readFiles} 个文件`);
  }
  if (summary.editedFiles.length > 0) {
    parts.push(
      summary.editedFiles.length <= 2
        ? `编辑 ${summary.editedFiles.join("、")}`
        : `编辑 ${summary.editedFiles.length} 个文件`,
    );
  }
  if (summary.commandsRun > 0) {
    parts.push(
      summary.commandsFailed > 0
        ? `运行 ${summary.commandsRun} 条命令 (${summary.commandsFailed} 失败)`
        : `运行 ${summary.commandsRun} 条命令 ✓`,
    );
  }
  if (parts.length === 0 && summary.totalTools > 0) {
    parts.push(`执行 ${summary.totalTools} 个步骤`);
  }
  return parts.join(" · ");
}

function FoldedStepsTrace({
  projectId,
  taskId,
  runId,
  summary,
}: {
  projectId: string | null;
  taskId: string;
  runId?: string;
  summary: TaskMessageStepSummary;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [events, setEvents] = useState<RunTraceEvent[] | null>(null);
  const [openCallId, setOpenCallId] = useState<string | null>(null);

  const label = buildStepSummaryLine(summary);
  if (!label) return null;

  const handleOpenChange = async (next: boolean) => {
    setExpanded(next);
    if (next && !events && runId) {
      setLoading(true);
      try {
        const res = await api.getRunTrace(taskId, runId, projectId);
        setEvents(res.events);
      } catch {
        setEvents([]);
      } finally {
        setLoading(false);
      }
    }
  };

  const toolSteps = useMemo(() => {
    if (!events) return [];
    const list: Array<{
      id: string;
      kind: "thinking" | "tool";
      title: string;
      detail?: string;
      output?: string;
      isError?: boolean;
    }> = [];
    const byCallId = new Map<string, number>();
    for (const ev of events) {
      if (ev.type === "thinking" && ev.text.trim()) {
        list.push({ id: `th-${ev.seq}`, kind: "thinking", title: "思考过程", detail: ev.text.trim() });
      } else if (ev.type === "tool.start") {
        byCallId.set(ev.callId, list.length);
        list.push({
          id: ev.callId,
          kind: "tool",
          title: ev.summary || ev.toolName,
          detail: ev.inputText,
        });
      } else if (ev.type === "tool.end") {
        const idx = byCallId.get(ev.callId);
        if (idx !== undefined && list[idx]) {
          list[idx] = {
            ...list[idx]!,
            output: ev.output,
            isError: ev.isError,
          };
        }
      }
    }
    return list;
  }, [events]);

  return (
    <Collapsible open={expanded} onOpenChange={(v) => void handleOpenChange(v)} className="mb-2">
      <CollapsibleTrigger
        render={
          <Button size="xs" variant="ghost" className="h-6 px-1.5 text-xs text-muted-foreground">
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <span>{label}</span>
          </Button>
        }
      />

      <CollapsiblePanel>
        <div className="mt-1.5 ml-2 border-l border-border/80 pl-3 text-xs">
          {loading ? (
            <div className="flex items-center gap-1.5 py-1 text-muted-foreground">
              <Spinner className="size-3" />
              <span>加载执行步骤...</span>
            </div>
          ) : toolSteps.length === 0 ? (
            <div className="py-1 text-muted-foreground">无更多步骤明细</div>
          ) : (
            <div className="flex flex-col gap-1">
              {toolSteps.map((step) => {
                const isOpen = openCallId === step.id;
                return (
                  <div key={step.id}>
                    <button
                      type="button"
                      onClick={() => setOpenCallId(isOpen ? null : step.id)}
                      className="flex w-full items-center gap-1.5 py-0.5 text-left text-muted-foreground hover:text-foreground"
                    >
                      {step.kind === "thinking" ? (
                        <Sparkles className="size-3 shrink-0 opacity-70" />
                      ) : (
                        <Terminal className="size-3 shrink-0 opacity-70" />
                      )}
                      <span className={`truncate ${step.isError ? "text-destructive" : ""}`}>{step.title}</span>
                    </button>
                    {isOpen && (step.detail || step.output) && (
                      <pre className="mt-1 max-h-56 overflow-auto rounded-lg border border-border/60 bg-muted/50 p-2 font-mono text-[11px] text-foreground/85 whitespace-pre-wrap">
                        {step.detail ? `${step.detail}\n` : ""}
                        {step.output ? `--- output ---\n${step.output}` : ""}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function LiveRunStream({ run }: { run: LiveRunInfo }) {
  const delta = useStreamStore((s) => s.deltasByRun[run.id]);
  const trace = useStreamStore((s) => s.tracesByRun[run.id]);
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));
  const [showThinking, setShowThinking] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [run.startedAt]);

  const activeTool = useMemo(() => {
    if (!trace || trace.length === 0) return null;
    const ended = new Set<string>();
    for (const ev of trace) {
      if (ev.type === "tool.end") ended.add(ev.callId);
    }
    for (let i = trace.length - 1; i >= 0; i--) {
      const ev = trace[i]!;
      if (ev.type === "tool.start" && !ended.has(ev.callId)) {
        return ev.summary || ev.toolName;
      }
    }
    return null;
  }, [trace]);

  const completedToolsCount = useMemo(
    () => (trace ?? []).filter((e) => e.type === "tool.end").length,
    [trace],
  );

  const actionLabel =
    run.action === "review"
      ? "异构审查中"
      : run.action === "heal"
        ? "自动修复中"
        : run.action === "plan"
          ? "规划分析中"
          : "执行中";

  return (
    <div data-testid="live-run-stream" className="py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5 text-info" />
        <span className="font-medium text-foreground">{actionLabel}</span>
        <span className="font-mono text-[11px]">
          {run.harness}/{run.effectiveModel || run.model}
        </span>
        <span className="tabular-nums">{elapsedSec}s</span>
        {activeTool && (
          <Badge size="sm" variant="secondary" className="max-w-xs truncate font-mono">
            {activeTool}
          </Badge>
        )}
        {!activeTool && completedToolsCount > 0 && <span>已完成 {completedToolsCount} 个步骤</span>}
        {delta?.thinking && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setShowThinking((v) => !v)}
            className="h-5 px-1.5 text-[11px]"
          >
            {showThinking ? "收起思考" : "查看思考"}
          </Button>
        )}
      </div>

      {showThinking && delta?.thinking && (
        <div className="mb-3 rounded-xl border border-border/70 bg-muted/40 p-3 text-xs text-muted-foreground whitespace-pre-wrap">
          {delta.thinking}
        </div>
      )}

      {delta?.text && <MarkdownContent content={delta.text} />}
    </div>
  );
}

export function MessageFeed({
  projectId,
  taskId,
  messages,
  activeRun,
  onAskFixFinding,
  onQuickPrompt,
}: {
  projectId: string | null;
  taskId: string | null;
  messages: TaskMessage[];
  activeRun: LiveRunInfo | null;
  onAskFixFinding: (finding: ReviewFinding) => void;
  onQuickPrompt?: (text: string) => void;
}) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, activeRun?.id]);

  if (!taskId || (messages.length === 0 && !activeRun)) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center" data-testid="new-task-canvas">
        <Empty className="max-w-lg py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>开始一个新任务</EmptyTitle>
            <EmptyDescription>
              直接输入需求、问题或排查线索。默认自动创建独立 Worktree 沙箱并行执行；想先探讨方案可切换{" "}
              <code className="console-file-ref">Plan</code> 或输入 <code className="console-file-ref">/plan</code>。
            </EmptyDescription>
          </EmptyHeader>
          {onQuickPrompt && (
            <EmptyContent className="max-w-lg">
              <div className="flex flex-wrap justify-center gap-2">
                {[
                  "帮我梳理当前仓库架构并给出优化建议",
                  "/plan 设计一个新的并发缓存模块",
                  "排查最近一次提交引入的测试失败并修复",
                ].map((sample) => (
                  <Button
                    key={sample}
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onQuickPrompt(sample)}
                  >
                    {sample}
                  </Button>
                ))}
              </div>
            </EmptyContent>
          )}
        </Empty>
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1" data-testid="message-feed" scrollFade>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-8">
        {messages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div key={msg.id} className="flex justify-end" data-testid={`msg-user-${msg.id}`}>
                <div className="max-w-[85%] rounded-2xl border border-border/60 bg-muted/75 px-4 py-2.5 text-[14px] leading-relaxed text-foreground">
                  {(msg.slashCommand || msg.skillName || msg.mode === "plan") && (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                      {msg.slashCommand && (
                        <Badge size="sm" variant="secondary">
                          /{msg.slashCommand}
                        </Badge>
                      )}
                      {msg.skillName && (
                        <Badge size="sm" variant="info">
                          skill:{msg.skillName}
                        </Badge>
                      )}
                      {msg.mode === "plan" && !msg.slashCommand && (
                        <Badge size="sm" variant="secondary">
                          Plan
                        </Badge>
                      )}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words">{msg.text}</div>
                  {((msg.mentions && msg.mentions.length > 0) || (msg.attachments && msg.attachments.length > 0)) && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {msg.mentions?.map((m) => (
                        <Badge key={`${m.path}:${m.startLine ?? ""}`} variant="outline" size="sm" className="font-mono">
                          <FileCode2 className="size-3" />
                          <span>
                            {m.path}
                            {m.startLine ? `:${m.startLine}` : ""}
                          </span>
                        </Badge>
                      ))}
                      {msg.attachments?.map((a) => (
                        <a
                          key={a.id}
                          href={taskAttachmentUrl(taskId, a.id, projectId)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          <Paperclip className="size-3" />
                          <span className="max-w-[160px] truncate">{a.name}</span>
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          }

          if (msg.role === "reviewer" && msg.reviewReport) {
            const rev = msg.reviewReport;
            const toneClass =
              rev.verdict === "block"
                ? "border-destructive/35 bg-destructive/4"
                : rev.verdict === "concern"
                  ? "border-warning/35 bg-warning/4"
                  : "border-success/35 bg-success/4";
            return (
              <Card key={msg.id} data-testid={`msg-reviewer-${msg.id}`} className={toneClass}>
                <CardHeader className="p-4 pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <ShieldAlert className="size-4 text-foreground/80" />
                      <span className="font-semibold text-foreground">异构代码审查</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {rev.reviewerHarness}/{rev.reviewerModel}
                      </span>
                    </div>
                    <Badge
                      size="sm"
                      variant={rev.verdict === "block" ? "error" : rev.verdict === "concern" ? "warning" : "success"}
                    >
                      {rev.verdict === "block"
                        ? "阻塞建议（由你决定是否修复）"
                        : rev.verdict === "concern"
                          ? "关注建议"
                          : "审查通过"}
                    </Badge>
                  </div>
                </CardHeader>

                <CardPanel className="p-4 pt-1">
                  {msg.stepsSummary && (
                    <FoldedStepsTrace
                      projectId={projectId}
                      taskId={taskId}
                      runId={msg.runId}
                      summary={msg.stepsSummary}
                    />
                  )}

                  <MarkdownContent content={msg.text} />

                  {rev.findings && rev.findings.length > 0 && (
                    <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
                      {rev.findings.map((f) => (
                        <div
                          key={f.id}
                          className="flex items-start justify-between gap-3 rounded-xl border border-border/60 bg-background/85 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              <Badge
                                size="sm"
                                variant={
                                  f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "secondary"
                                }
                              >
                                {f.severity}
                              </Badge>
                              <span>{f.title}</span>
                            </div>
                            {f.detail && <p className="mt-1 text-muted-foreground">{f.detail}</p>}
                            {f.files && f.files.length > 0 && (
                              <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                                {f.files.join(", ")}
                              </div>
                            )}
                          </div>
                          <Button size="xs" variant="outline" onClick={() => onAskFixFinding(f)}>
                            <Wrench className="size-3" />
                            <span>让主程修复</span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </CardPanel>
              </Card>
            );
          }

          if (msg.role === "system") {
            return (
              <Alert
                key={msg.id}
                variant={
                  msg.checksSnapshot ? (msg.checksSnapshot.allPassed ? "success" : "error") : "default"
                }
                className="text-xs"
              >
                {msg.checksSnapshot ? (
                  msg.checksSnapshot.allPassed ? (
                    <CheckCircle2 />
                  ) : (
                    <XCircle />
                  )
                ) : (
                  <AlertTriangle />
                )}
                <AlertTitle>
                  {msg.checksSnapshot
                    ? `项目 Checks：${msg.checksSnapshot.allPassed ? "全部通过" : "存在失败项"}`
                    : "系统提示"}
                </AlertTitle>
                <AlertDescription>
                  {msg.checksSnapshot ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {msg.checksSnapshot.results.map((r) => (
                        <Badge key={r.id} size="sm" variant={r.passed ? "success" : "error"} className="font-mono">
                          {r.passed ? "✓" : "✗"} {r.name} ({(r.durationMs / 1000).toFixed(1)}s)
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span>{msg.text}</span>
                  )}
                </AlertDescription>
              </Alert>
            );
          }

          // Assistant reply: borderless document flow + compact folded steps summary line
          return (
            <div key={msg.id} className="min-w-0" data-testid={`msg-assistant-${msg.id}`}>
              {msg.harness && (
                <div className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono">
                    {msg.harness}/{msg.effectiveModel || msg.model}
                  </span>
                  {msg.modelFallback && (
                    <Badge size="sm" variant="warning">
                      降级
                    </Badge>
                  )}
                </div>
              )}
              {msg.stepsSummary && (
                <FoldedStepsTrace
                  projectId={projectId}
                  taskId={taskId}
                  runId={msg.runId}
                  summary={msg.stepsSummary}
                />
              )}
              <MarkdownContent content={msg.text} />
            </div>
          );
        })}

        {activeRun && activeRun.status === "running" && <LiveRunStream run={activeRun} />}
        <div ref={bottomRef} />
      </div>
    </ScrollArea>
  );
}
