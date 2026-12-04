import { useEffect, useRef, useState } from "react";
import { Lock, ShieldAlert } from "lucide-react";
import type { AgentRunRecord, DriverCapabilities, RequirementDetail, ReviewVerifiedCheck, Stage } from "../../../core/types.ts";
import { t } from "../../i18n.ts";
import { cancelRun } from "../../queries.ts";
import { STAGE_META } from "../../state.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { LiveTimer, ModalShell } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Label } from "../ui/label.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";

export function mapTone(tone: string) {
  if (tone === "danger") return "error" as const;
  if (tone === "neutral") return "secondary" as const;
  return tone as "info" | "success" | "warning" | "error" | "secondary";
}

export function StageStepper({ d, running }: { d: RequirementDetail; running: boolean }) {
  const language = useUiStore((s) => s.language);
  const stage = d.state.stage;
  const delivered = d.completion?.status === "complete";
  const steps = [
    { key: "planning", label: STAGE_META.planning.labels[language] },
    { key: "coding", label: STAGE_META.coding.labels[language] },
    { key: "done", label: t(language, "ws.step.accept") },
    { key: "delivered", label: t(language, "ws.step.deliver") },
  ];
  const order: Record<Stage, number> = {
    planning: 0,
    coding: 1,
    done: 3,
    cancelled: 0,
  };
  const idx = order[stage];

  return (
    <ScrollArea className="h-auto w-auto max-w-full min-w-0 shrink" scrollbarGutter>
    <div className="stepper" data-testid="stage-stepper">
      {steps.map((st, i) => {
        const cls =
          stage === "done"
            ? delivered
              ? "done"
              : i < 3
                ? "done"
                : "active"
            : i < idx
              ? "done"
              : i === idx
                ? running
                  ? "active step-running"
                  : "active"
                : "";
        return (
          <div key={st.key} style={{ display: "contents" }}>
            {i > 0 && <div className="step-line" />}
            <div className={`step-item ${cls}`} data-testid={`stage-step-${st.key}`}>
              <span className="step-dot" />
              <span>{st.label}</span>
            </div>
          </div>
        );
      })}
    </div>
    </ScrollArea>
  );
}

function latestOutputLine(log: string): string {
  let end = log.length;
  while (end > 0) {
    const start = log.lastIndexOf("\n", end - 1) + 1;
    const line = log.slice(start, end).trim();
    if (line && !line.startsWith("$ ")) return line.slice(0, 140);
    end = start - 1;
  }
  return "";
}

export function WorkspaceTitle({ title }: { title: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const heading = ref.current;
    if (!heading) return;
    const measure = () => setTruncated(heading.scrollWidth > heading.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(heading);
    return () => observer.disconnect();
  }, [title]);

  return (
    <Tooltip>
      <TooltipTrigger disabled={!truncated} render={<h1 ref={ref} className="ws-title truncate" tabIndex={truncated ? 0 : undefined} />}>
        {title}
      </TooltipTrigger>
      <TooltipPopup role="tooltip" side="bottom" align="start" className="max-w-[min(36rem,90vw)] [overflow-wrap:anywhere]">
        {title}
      </TooltipPopup>
    </Tooltip>
  );
}

export function BannerText({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setTruncated(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  return (
    <Tooltip>
      <TooltipTrigger
        disabled={!truncated}
        render={<div ref={ref} className="banner-text truncate" tabIndex={truncated ? 0 : undefined} />}
      >
        {text}
      </TooltipTrigger>
      <TooltipPopup role="tooltip" side="bottom" align="start" className="max-w-[min(36rem,90vw)] [overflow-wrap:anywhere]">
        {text}
      </TooltipPopup>
    </Tooltip>
  );
}

export type ConfirmApproval = (label: string, action: (resetSandbox: boolean) => Promise<void>) => Promise<void> | void;
export function ApprovalConfirmation({
  label, canResetSandbox, dirtyBaseline, disabled, onClose, onApprove,
}: {
  label: string;
  canResetSandbox: boolean;
  dirtyBaseline: boolean;
  disabled: boolean;
  onClose: () => void;
  onApprove: (resetSandbox: boolean) => Promise<void>;
}) {
  const language = useUiStore((s) => s.language);
  const [reset, setReset] = useState(false);

  return (
    <ModalShell onClose={onClose} testId="workspace-approval-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle>{label}</DialogTitle>
        {dirtyBaseline && (
          <DialogDescription data-testid="dirty-baseline-hint">{t(language, "ws.dirtyHint")}</DialogDescription>
        )}
      </DialogHeader>
      {canResetSandbox && (
        <DialogPanel>
          <Label className="flex items-center gap-2 text-sm">
            <Checkbox
              data-testid="approve-reset-sandbox-checkbox"
              checked={reset}
              disabled={disabled}
              onCheckedChange={(checked) => setReset(Boolean(checked))}
            />
            {t(language, "ws.resetSandboxCheckbox")}
          </Label>
        </DialogPanel>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{t(language, "common.cancel")}</Button>
        <AsyncButton
          type="button"
          data-testid="confirm-workspace-approval-btn"
          disabled={disabled}
          onAction={async () => {
            await onApprove(canResetSandbox && reset);
            onClose();
          }}
        >
          {t(language, "common.confirm")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function LiveAgentRows({ run, headline }: { run: AgentRunRecord & { capabilities?: DriverCapabilities }; headline: string }) {
  const language = useUiStore((s) => s.language);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const focusConsoleSteer = useUiStore((s) => s.focusConsoleSteer);
  const selectedId = useUiStore((s) => s.selectedId);
  const latestOutput = useStreamStore((s) => latestOutputLine(s.liveRunLogs[run.id] ?? ""));
  const liveSteerMode = useStreamStore((s) => s.activeRuns[run.id]?.capabilities?.steerMode);
  const pendingApprovalCount = useStreamStore((s) => s.pendingApprovalsByRun[run.id]?.length ?? 0);
  const steerMode = run.capabilities?.steerMode ?? liveSteerMode;
  const canSteer = steerMode === "native_mid_turn" || steerMode === "cancel_and_continue";

  const actionLabels: Record<string, string> = {
    design: t(language, "live.action.design"),
    implement: t(language, "live.action.implement"),
    fix: t(language, "live.action.fix"),
    review: t(language, "live.action.review"),
    ask: t(language, "live.action.ask"),
  };
  const latestLine = latestOutput || t(language, "live.waiting");
  const heading = t(language, "live.heading", { action: actionLabels[run.action] ?? run.action });
  const model = `${run.harness}/${run.effectiveModel ?? run.model}`;
  const modelHint = run.modelFallback && run.effectiveModel
    ? `${run.harness}/${run.model} · ${t(language, "live.fallback", { model: run.effectiveModel })}`
    : model;

  return (
    <>
      <div className="ws-execution-row" data-testid="live-agent-banner">
        <div className="ws-live-heading">
          <span className="pulse-dot" aria-hidden="true" />
          <strong className="truncate" title={heading}>{heading}</strong>
        </div>
        <div className="ws-inline-actions">
          <LiveTimer startedAt={run.startedAt} />
          {pendingApprovalCount > 0 && (
            <Button
              size="sm"
              variant="destructive"
              type="button"
              data-testid="banner-approval-btn"
              onClick={() => {
                if (selectedId) {
                  useStreamStore.getState().setSelectedRunForReq(selectedId, run.id);
                }
                setDrawerOpen(true);
                setDrawerTab("console");
              }}
            >
              <Icon icon={ShieldAlert} size={14} />
              <span>{t(language, "approval.bannerWaiting", { count: pendingApprovalCount })}</span>
            </Button>
          )}
          {canSteer && (
            <Button
              size="sm"
              variant="outline"
              type="button"
              data-testid="banner-steer-btn"
              onClick={() => {
                if (selectedId) {
                  useStreamStore.getState().setSelectedRunForReq(selectedId, run.id);
                }
                focusConsoleSteer();
              }}
            >
              {t(language, "live.steer")}
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive"
            type="button"
            data-testid="workspace-stop-run-btn"
            onClick={() => selectedId && void cancelRun(selectedId, run.id)}
          >
            {t(language, "live.stop")}
          </Button>
        </div>
      </div>
      <div className="ws-execution-row ws-live-context">
        <Badge variant={run.modelFallback ? "warning" : "info"} title={modelHint}>
          <span className="truncate">{run.modelFallback ? t(language, "live.fallback", { model }) : model}</span>
        </Badge>
        <button
          type="button"
          className="ws-live-preview truncate"
          data-testid="live-banner-preview"
          title={`${latestLine} · ${t(language, "live.previewHint")}`}
          aria-label={`${latestLine} · ${t(language, "live.previewHint")}`}
          onClick={() => {
            setDrawerOpen(true);
            setDrawerTab("console");
          }}
        >
          {latestLine}
        </button>
        <span className="ws-live-stage truncate" title={headline}>{headline}</span>
        <span className="ws-lock-summary" data-testid="run-lock-hint" role="status" title={t(language, "ws.runLockHint")}>
          <Icon icon={Lock} size={14} /> {t(language, "ws.runLockShort")}
        </span>
      </div>
    </>
  );
}

export function buildSpawnDrafts(d: RequirementDetail): Array<{ title: string; goal: string }> {
  const md = d.designMarkdown.trim();
  if (!md) return [{ title: "", goal: "" }];
  const skipRe = /^(?:总体思路|背景|概述|目标|验收|验证|目录|风险|回滚|overview|background|verification|testing|risks?)$/i;
  const out: Array<{ title: string; goal: string }> = [];
  let curTitle: string | null = null;
  let curLines: string[] = [];
  let inFence = false;
  const flush = () => {
    if (!curTitle) return;
    const clean = curTitle.replace(/^\d+(?:\.\d+)*[.)、\s]+/, "").trim() || curTitle;
    if (!skipRe.test(clean)) {
      const body = curLines.join("\n").trim();
      out.push({ title: clean.slice(0, 100), goal: body ? body.slice(0, 1200) : clean });
    }
    curTitle = null;
    curLines = [];
  };
  for (const line of md.split(/\r?\n/)) {
    if (line.trim().startsWith("```")) inFence = !inFence;
    if (!inFence) {
      const m = /^##\s+(.+?)\s*#*$/.exec(line.trim());
      if (m) {
        flush();
        curTitle = m[1]!.trim();
        continue;
      }
    }
    if (curTitle) curLines.push(line);
  }
  flush();
  return out.length > 0 ? out.slice(0, 12) : [{ title: "", goal: "" }];
}

const SUMMARY_HEADING_RE = /^(#{2,3})\s+(?:人类速览|方案速览|速览|human\s+summary|tl;?dr|executive\s+summary)\s*#*$/i;
const TRAILING_BLOCK_FENCE_RE = /^```(?:workbench-criteria|workbench-decisions)\b/i;

export function extractDesignSummary(designMarkdown: string): { summaryMarkdown: string | null; lineCount: number } {
  const trimmed = designMarkdown.trim();
  if (!trimmed) return { summaryMarkdown: null, lineCount: 0 };

  const lines = trimmed.split(/\r?\n/);
  let visibleLines = 0;
  let openFence: { char: "`" | "~"; len: number } | null = null;
  let inCriteriaOrDecisionFence = false;
  let captureLevel: number | null = null;
  const captured: string[] = [];

  for (const line of lines) {
    const tLine = line.trim();
    if (!openFence) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(tLine);
      if (openMatch) {
        const marker = openMatch[1]!;
        const char = marker[0] as "`" | "~";
        const info = openMatch[2] ?? "";
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (char === "~" || !info.includes("`")) {
          openFence = { char, len: marker.length };
          inCriteriaOrDecisionFence = TRAILING_BLOCK_FENCE_RE.test(tLine);
        }
      }
    } else {
      const closeMatch =
        openFence.char === "`" ? /^(`{3,})\s*$/.exec(tLine) : /^(~{3,})\s*$/.exec(tLine);
      if (closeMatch && closeMatch[1]!.length >= openFence.len) {
        openFence = null;
        if (inCriteriaOrDecisionFence) {
          inCriteriaOrDecisionFence = false;
          continue;
        }
      }
    }

    if (!inCriteriaOrDecisionFence) {
      visibleLines += 1;
    }

    if (!openFence) {
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(tLine);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        if (captureLevel !== null) {
          if (level <= captureLevel) {
            captureLevel = null;
          }
        }
        if (captureLevel === null && captured.length === 0) {
          const summaryMatch = SUMMARY_HEADING_RE.exec(tLine);
          if (summaryMatch) {
            captureLevel = summaryMatch[1]!.length;
            continue;
          }
        }
      }
    }

    if (captureLevel !== null && !inCriteriaOrDecisionFence) {
      captured.push(line);
    }
  }

  const summaryMarkdown = captured.join("\n").trim() || null;
  return {
    summaryMarkdown,
    lineCount: visibleLines > 0 ? visibleLines : lines.length,
  };
}

export const DESIGN_AUTO_COLLAPSE_MIN_LINES = 16;

export function shouldCollapseDesignByDefault(summary: {
  summaryMarkdown: string | null;
  lineCount: number;
}): boolean {
  return Boolean(summary.summaryMarkdown) || summary.lineCount >= DESIGN_AUTO_COLLAPSE_MIN_LINES;
}

export function ReviewVerifiedChecksList({
  checks,
  language,
  testId,
  compact = false,
}: {
  checks: ReviewVerifiedCheck[];
  language: "zh-CN" | "en";
  testId: string;
  compact?: boolean;
}) {
  if (checks.length === 0) return null;
  return (
    <div className={compact ? "acceptance-subband space-y-2" : "mb-2.5 space-y-1.5"} data-testid={testId}>
      <div className="text-xs font-semibold text-muted-foreground">
        {t(language, "review.verifiedChecksTitle")}
      </div>
      <div className="space-y-1.5">
        {checks.map((chk, idx) => {
          const variant =
            chk.status === "passed" ? "success" : chk.status === "failed" ? "error" : "secondary";
          const statusLabel = t(language, `review.checkStatus.${chk.status}`);
          return (
            <div
              key={`${chk.criterionId}-${idx}`}
              className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs"
              data-testid={`${testId}-item-${chk.criterionId}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={variant} size="sm">{statusLabel}</Badge>
                <code className="font-mono text-xs font-semibold">{chk.criterionId}</code>
                {chk.method && <span className="font-mono text-xs text-muted-foreground">{chk.method}</span>}
              </div>
              {chk.evidence && (
                <div className="text-xs leading-snug text-muted-foreground">{chk.evidence}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
