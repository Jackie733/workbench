import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  Paperclip,
  ShieldAlert,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  ReviewFinding,
  TaskMessage,
} from "../../../core/types.ts";
import { taskAttachmentUrl, type LiveRunInfo } from "../../api.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardHeader, CardPanel } from "../ui/card.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ExecutionSteps } from "./ExecutionSteps.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

function LiveRunStream({
  projectId,
  taskId,
  run,
}: {
  projectId: string | null;
  taskId: string;
  run: LiveRunInfo;
}) {
  const delta = useStreamStore((s) => s.deltasByRun[run.id]);
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [run.startedAt]);

  const actionLabel =
    run.action === "review"
      ? "异构审查中"
      : run.action === "heal"
        ? "自动修复中"
        : run.action === "plan"
          ? "规划分析中"
          : "执行中";

  return (
    <div data-testid="live-run-stream" className="min-w-0 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5 text-info" />
        <span className="font-medium text-foreground">{actionLabel}</span>
        <span className="font-mono text-[11px]">
          {run.harness}/{run.effectiveModel || run.model}
        </span>
        <span className="tabular-nums">{elapsedSec}s</span>
      </div>

      <ExecutionSteps
        projectId={projectId}
        taskId={taskId}
        runId={run.id}
        live
        liveThinking={delta?.thinking}
        defaultExpanded
      />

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
  const lastStepsMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if ((m.role === "assistant" || m.role === "reviewer") && m.stepsSummary) {
        return m.id;
      }
    }
    return null;
  }, [messages]);
  const isLiveRunning = Boolean(activeRun && activeRun.status === "running");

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
                    <ExecutionSteps
                      projectId={projectId}
                      taskId={taskId}
                      runId={msg.runId}
                      summary={msg.stepsSummary}
                      defaultExpanded={!isLiveRunning && msg.id === lastStepsMsgId}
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
                <ExecutionSteps
                  projectId={projectId}
                  taskId={taskId}
                  runId={msg.runId}
                  summary={msg.stepsSummary}
                  defaultExpanded={!isLiveRunning && msg.id === lastStepsMsgId}
                />
              )}
              <MarkdownContent content={msg.text} />
            </div>
          );
        })}

        {isLiveRunning && activeRun && (
          <LiveRunStream projectId={projectId} taskId={taskId} run={activeRun} />
        )}
        <div ref={bottomRef} />
      </div>
    </ScrollArea>
  );
}
