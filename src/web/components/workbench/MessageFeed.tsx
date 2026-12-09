import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  FileCode2,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";
import type {
  ReviewFinding,
  TaskMessage,
} from "../../../core/types.ts";
import { taskAttachmentUrl, type LiveRunInfo } from "../../api.ts";
import { useStreamStore, type PipelinePhaseInfo } from "../../stores/streamStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardHeader, CardPanel } from "../ui/card.tsx";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ExecutionSteps } from "./ExecutionSteps.tsx";
import { AttachmentPreview } from "./AttachmentPreview.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ReviewFindingsList } from "./ReviewFindingsList.tsx";

const SHOW_JUMP_DISTANCE = 80;
const BOTTOM_TOLERANCE = 1; // scrollTop can be fractional, unlike the dimensions.

function getViewportBottom(el: HTMLElement) {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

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

function BackgroundStatus({ label, startedAt }: { label: string; startedAt?: number }) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : null,
  );

  useEffect(() => {
    if (!startedAt) {
      setElapsedSec(null);
      return;
    }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div data-testid="pipeline-phase-stream" className="min-w-0 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5 text-info" />
        <span className="font-medium text-foreground">{label}</span>
        {elapsedSec !== null && <span className="tabular-nums">{elapsedSec}s</span>}
      </div>
    </div>
  );
}

function pipelinePhaseLabel(phase: PipelinePhaseInfo): string {
  switch (phase.phase) {
    case "wip":
      return "正在收尾…";
    case "checks":
      return phase.checkName ? `正在运行 Checks · ${phase.checkName}` : "正在运行 Checks…";
    case "heal_prepare":
      return "正在准备自动修复…";
    case "review_prepare":
      return "正在准备异构审查…";
  }
}

export function MessageFeed({
  projectId,
  taskId,
  messages,
  activeRun,
  pipelinePhase = null,
  backgroundBusy = false,
  taskClosed = false,
  onAskFixFindings,
}: {
  projectId: string | null;
  taskId: string | null;
  messages: TaskMessage[];
  activeRun: LiveRunInfo | null;
  pipelinePhase?: PipelinePhaseInfo | null;
  backgroundBusy?: boolean;
  taskClosed?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const followBottomRef = useRef(true);
  const jumpTargetRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const pinToBottom = useCallback((el: HTMLElement, bottom: number) => {
    const wasJumping = jumpTargetRef.current !== null;
    jumpTargetRef.current = null;
    if (wasJumping || el.scrollTop !== bottom) {
      el.scrollTo({ top: bottom, behavior: "instant" });
    }
    // A queued scroll event might include both this jump and a subsequent manual scroll.
    lastScrollTopRef.current = el.scrollTop;
    setShowScrollToBottom(false);
  }, []);

  const handleViewportScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const movedUp = top < lastScrollTopRef.current;
    lastScrollTopRef.current = top;
    const distance = getViewportBottom(el) - top;
    if (distance <= BOTTOM_TOLERANCE) {
      jumpTargetRef.current = null;
      followBottomRef.current = true;
    } else if (movedUp) {
      jumpTargetRef.current = null;
      followBottomRef.current = false;
    } else if (jumpTargetRef.current !== null) {
      return;
    }
    setShowScrollToBottom(distance > SHOW_JUMP_DISTANCE);
  }, []);

  const handleViewportResize = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const bottom = getViewportBottom(el);
    if (followBottomRef.current) {
      // Let an explicit jump finish unless layout invalidated its destination.
      if (jumpTargetRef.current !== bottom) pinToBottom(el, bottom);
    } else {
      setShowScrollToBottom(bottom - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [pinToBottom]);

  const handleJumpEnd = useCallback(() => {
    const el = viewportRef.current;
    const target = jumpTargetRef.current;
    if (!el || target === null) return;
    const bottom = getViewportBottom(el);
    if (el.scrollTop >= Math.min(target, bottom) - BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      // Native input can interrupt the smooth jump without moving upward.
      jumpTargetRef.current = null;
      followBottomRef.current = false;
      setShowScrollToBottom(bottom - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [pinToBottom]);

  const handleScrollToBottomClick = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const bottom = getViewportBottom(el);
    followBottomRef.current = true;
    lastScrollTopRef.current = el.scrollTop;
    if (bottom - el.scrollTop <= BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      jumpTargetRef.current = bottom;
      setShowScrollToBottom(false);
      el.scrollTo({ top: bottom, behavior: "smooth" });
    }
  }, [pinToBottom]);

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
  const hasFeed =
    Boolean(taskId) && (messages.length > 0 || Boolean(activeRun) || Boolean(pipelinePhase) || backgroundBusy);

  // Jump to the newest content when the task changes: cached conversations reuse the same
  // viewport node, so scrollTop would otherwise carry over to the incoming task.
  useLayoutEffect(() => {
    followBottomRef.current = true;
    const el = viewportRef.current;
    if (el) pinToBottom(el, getViewportBottom(el));
  }, [taskId, hasFeed, pinToBottom]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // Both content growth and changes to the available space can change the scroll range.
    const observer = new ResizeObserver(handleViewportResize);
    observer.observe(content);
    observer.observe(el);
    el.addEventListener("scrollend", handleJumpEnd);
    return () => {
      observer.disconnect();
      el.removeEventListener("scrollend", handleJumpEnd);
    };
  }, [hasFeed, handleViewportResize, handleJumpEnd]);

  if (!taskId || (messages.length === 0 && !activeRun && !pipelinePhase && !backgroundBusy)) {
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
        </Empty>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <ScrollArea
        className="min-h-0 flex-1"
        data-testid="message-feed"
        scrollFade
        viewportProps={{ ref: viewportRef, onScroll: handleViewportScroll }}
      >
        <div
          ref={contentRef}
          className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-8"
        >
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
                    <div className="mt-2 flex flex-col gap-1.5">
                      {msg.mentions && msg.mentions.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {msg.mentions.map((m) => (
                            <Badge key={`${m.path}:${m.startLine ?? ""}`} variant="outline" size="sm" className="font-mono">
                              <FileCode2 className="size-3" />
                              <span>
                                {m.path}
                                {m.startLine ? `:${m.startLine}` : ""}
                              </span>
                            </Badge>
                          ))}
                        </div>
                      )}
                      {msg.attachments && msg.attachments.length > 0 && (
                        <AttachmentPreview
                          attachments={msg.attachments}
                          urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
                        />
                      )}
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
                    <ReviewFindingsList
                      messageId={msg.id}
                      findings={rev.findings}
                      disabled={taskClosed}
                      onAskFixFindings={onAskFixFindings}
                    />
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

        {isLiveRunning && activeRun ? (
          <LiveRunStream projectId={projectId} taskId={taskId} run={activeRun} />
        ) : pipelinePhase ? (
          <BackgroundStatus label={pipelinePhaseLabel(pipelinePhase)} startedAt={pipelinePhase.startedAt} />
        ) : backgroundBusy ? (
          <BackgroundStatus label="后台处理中…" />
        ) : null}
        </div>
      </ScrollArea>

      {showScrollToBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
          <Button
            type="button"
            size="icon"
            variant="outline"
            title="滚动到底部"
            aria-label="滚动到底部"
            data-testid="scroll-to-bottom-btn"
            onClick={handleScrollToBottomClick}
            className="pointer-events-auto rounded-full shadow-md backdrop-blur"
          >
            <ArrowDown className="size-4" />
          </Button>
        </div>
      )}
    </div>
  );
}
