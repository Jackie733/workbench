import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Loader2,
  Paperclip,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  ReviewFinding,
  RunTraceEvent,
  TaskMessage,
  TaskMessageStepSummary,
} from "../../../core/types.ts";
import { api, taskAttachmentUrl, type LiveRunInfo } from "../../api.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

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

  const toggle = async () => {
    const next = !expanded;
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
    <div className="mb-2">
      <button
        type="button"
        onClick={() => void toggle()}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span>{label}</span>
      </button>

      {expanded && (
        <div className="mt-1.5 ml-2 border-l border-border/80 pl-3 text-xs">
          {loading ? (
            <div className="flex items-center gap-1.5 py-1 text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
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
                      <span className={`truncate ${step.isError ? "text-red-500" : ""}`}>{step.title}</span>
                    </button>
                    {isOpen && (step.detail || step.output) && (
                      <pre className="mt-1 max-h-56 overflow-auto rounded-lg bg-muted/60 p-2 font-mono text-[11px] text-foreground/85 whitespace-pre-wrap">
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
      )}
    </div>
  );
}

function MarkdownBody({ content }: { content: string }) {
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none break-words leading-relaxed text-[14px] text-foreground [&>p]:my-2 [&>ul]:my-2 [&>ol]:my-2 [&>h1]:mt-4 [&>h2]:mt-4 [&>h3]:mt-3 [&>pre]:my-2.5 [&>pre]:rounded-xl [&>pre]:border [&>pre]:border-border/70 [&>pre]:bg-muted/50 [&>pre]:p-3">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre({ children }) {
            return <pre className="relative overflow-x-auto font-mono text-[12.5px]">{children}</pre>;
          },
          code({ className, children, ...props }) {
            const text = String(children ?? "").replace(/\n$/, "");
            const isBlock = Boolean(className) || text.includes("\n");
            if (!isBlock) {
              return (
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[12.5px] text-foreground" {...props}>
                  {children}
                </code>
              );
            }
            return (
              <div className="relative">
                <button
                  type="button"
                  title="复制代码"
                  onClick={() => {
                    void navigator.clipboard?.writeText(text);
                    setCopiedCode(text);
                    setTimeout(() => setCopiedCode(null), 1500);
                  }}
                  className="absolute top-0 right-0 rounded-md bg-background/80 p-1 text-muted-foreground hover:text-foreground"
                >
                  {copiedCode === text ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                </button>
                <code className={className} {...props}>
                  {children}
                </code>
              </div>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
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
        <Loader2 className="size-3.5 animate-spin text-blue-500" />
        <span className="font-medium text-foreground">{actionLabel}</span>
        <span className="font-mono text-[11px]">{run.harness}/{run.effectiveModel || run.model}</span>
        <span className="tabular-nums">{elapsedSec}s</span>
        {activeTool && (
          <span className="max-w-xs truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
            {activeTool}
          </span>
        )}
        {!activeTool && completedToolsCount > 0 && (
          <span>已完成 {completedToolsCount} 个步骤</span>
        )}
        {delta?.thinking && (
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="text-[11px] underline-offset-2 hover:underline"
          >
            {showThinking ? "收起思考" : "查看思考"}
          </button>
        )}
      </div>

      {showThinking && delta?.thinking && (
        <div className="mb-3 rounded-lg border border-border/60 bg-muted/40 p-2.5 text-xs text-muted-foreground whitespace-pre-wrap">
          {delta.thinking}
        </div>
      )}

      {delta?.text && <MarkdownBody content={delta.text} />}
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
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center" data-testid="new-task-canvas">
        <div className="max-w-md">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">开始一个新任务</h2>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            直接输入需求、问题或排查线索。默认自动创建独立 Worktree 沙箱并行执行；想先探讨方案可切换 <code className="rounded bg-muted px-1">Plan</code> 或输入 <code className="rounded bg-muted px-1">/plan</code>。
          </p>
          {onQuickPrompt && (
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {[
                "帮我梳理当前仓库架构并给出优化建议",
                "/plan 设计一个新的并发缓存模块",
                "排查最近一次提交引入的测试失败并修复",
              ].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  onClick={() => onQuickPrompt(sample)}
                  className="rounded-xl border border-border/80 bg-muted/40 px-3 py-1.5 text-xs text-foreground/85 transition-colors hover:bg-accent"
                >
                  {sample}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8" data-testid="message-feed">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        {messages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div key={msg.id} className="flex justify-end" data-testid={`msg-user-${msg.id}`}>
                <div className="max-w-[85%] rounded-2xl bg-muted/85 px-4 py-2.5 text-[14px] leading-relaxed text-foreground">
                  {(msg.slashCommand || msg.skillName || msg.mode === "plan") && (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                      {msg.slashCommand && (
                        <Badge size="sm" variant="secondary">/{msg.slashCommand}</Badge>
                      )}
                      {msg.skillName && (
                        <Badge size="sm" variant="info">skill:{msg.skillName}</Badge>
                      )}
                      {msg.mode === "plan" && !msg.slashCommand && (
                        <Badge size="sm" variant="secondary">Plan</Badge>
                      )}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words">{msg.text}</div>
                  {((msg.mentions && msg.mentions.length > 0) || (msg.attachments && msg.attachments.length > 0)) && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {msg.mentions?.map((m) => (
                        <span
                          key={`${m.path}:${m.startLine ?? ""}`}
                          className="inline-flex items-center gap-1 rounded-md bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          <FileCode2 className="size-3" />
                          <span>{m.path}{m.startLine ? `:${m.startLine}` : ""}</span>
                        </span>
                      ))}
                      {msg.attachments?.map((a) => (
                        <a
                          key={a.id}
                          href={taskAttachmentUrl(taskId, a.id, projectId)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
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
            const tone =
              rev.verdict === "block"
                ? "border-red-500/35 bg-red-500/5"
                : rev.verdict === "concern"
                  ? "border-amber-500/35 bg-amber-500/5"
                  : "border-emerald-500/30 bg-emerald-500/5";
            return (
              <div
                key={msg.id}
                data-testid={`msg-reviewer-${msg.id}`}
                className={`rounded-2xl border p-4 ${tone}`}
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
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
                    {rev.verdict === "block" ? "阻塞建议（由你决定是否修复）" : rev.verdict === "concern" ? "关注建议" : "审查通过"}
                  </Badge>
                </div>

                {msg.stepsSummary && (
                  <FoldedStepsTrace
                    projectId={projectId}
                    taskId={taskId}
                    runId={msg.runId}
                    summary={msg.stepsSummary}
                  />
                )}

                <MarkdownBody content={msg.text} />

                {rev.findings && rev.findings.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
                    {rev.findings.map((f) => (
                      <div
                        key={f.id}
                        className="flex items-start justify-between gap-3 rounded-xl bg-background/80 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 font-medium text-foreground">
                            <Badge size="sm" variant={f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "secondary"}>
                              {f.severity}
                            </Badge>
                            <span>{f.title}</span>
                          </div>
                          {f.detail && <p className="mt-1 text-muted-foreground">{f.detail}</p>}
                          {f.files && f.files.length > 0 && (
                            <div className="mt-1 font-mono text-[11px] text-muted-foreground">{f.files.join(", ")}</div>
                          )}
                        </div>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => onAskFixFinding(f)}
                        >
                          <Wrench className="size-3" />
                          <span>让主程修复</span>
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          }

          if (msg.role === "system") {
            return (
              <div key={msg.id} className="rounded-xl border border-border/70 bg-muted/35 px-3.5 py-2.5 text-xs">
                {msg.checksSnapshot ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      {msg.checksSnapshot.allPassed ? (
                        <CheckCircle2 className="size-3.5 text-emerald-500" />
                      ) : (
                        <XCircle className="size-3.5 text-red-500" />
                      )}
                      <span>
                        项目 Checks：{msg.checksSnapshot.allPassed ? "全部通过" : "存在失败项"}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {msg.checksSnapshot.results.map((r) => (
                        <span
                          key={r.id}
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] ${
                            r.passed
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : "bg-red-500/10 text-red-700 dark:text-red-400"
                          }`}
                        >
                          {r.passed ? "✓" : "✗"} {r.name} ({(r.durationMs / 1000).toFixed(1)}s)
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>{msg.text}</span>
                  </div>
                )}
              </div>
            );
          }

          // Assistant reply: borderless document flow + compact folded steps summary line!
          return (
            <div key={msg.id} className="min-w-0" data-testid={`msg-assistant-${msg.id}`}>
              {msg.harness && (
                <div className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono">{msg.harness}/{msg.effectiveModel || msg.model}</span>
                  {msg.modelFallback && <Badge size="sm" variant="warning">降级</Badge>}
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
              <MarkdownBody content={msg.text} />
            </div>
          );
        })}

        {activeRun && activeRun.status === "running" && <LiveRunStream run={activeRun} />}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
