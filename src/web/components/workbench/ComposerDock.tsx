import { useState } from "react";
import {
  CornerDownRight,
  FileCode2,
  HelpCircle,
  Paperclip,
  ShieldQuestion,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  ApprovalDecision,
  AttachmentMeta,
  PendingApprovalItem,
  PendingElicitationItem,
  QueuedTurn,
  TaskFileMention,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { invalidateProjectTasks } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ComposerHeader } from "../ui/composer.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

function normalizeApprovalHeaderText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isRedundantToolName(toolName: string, title: string, command?: string): boolean {
  const cleanTool = normalizeApprovalHeaderText(toolName);
  if (!cleanTool) return true;
  const cleanTitle = normalizeApprovalHeaderText(title);
  const cleanCmd = command ? normalizeApprovalHeaderText(command) : "";
  if (cleanTool === cleanTitle || cleanTitle.startsWith(cleanTool) || cleanTool.startsWith(cleanTitle)) {
    return true;
  }
  if (cleanCmd && (cleanTool === cleanCmd || cleanCmd.startsWith(cleanTool) || cleanTool.startsWith(cleanCmd))) {
    return true;
  }
  return false;
}

function ApprovalCard({
  item,
  projectId,
}: {
  item: PendingApprovalItem;
  projectId: string | null;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);

  const rawTitle = normalizeApprovalHeaderText(item.title || "");
  const cleanCmd = item.command ? normalizeApprovalHeaderText(item.command) : "";
  const titleDuplicatesCommand =
    Boolean(cleanCmd) &&
    Boolean(rawTitle) &&
    (rawTitle === cleanCmd ||
      cleanCmd.startsWith(rawTitle) ||
      rawTitle.startsWith(cleanCmd.slice(0, Math.min(48, cleanCmd.length))));
  const displayTitle = titleDuplicatesCommand
    ? item.kind === "command"
      ? "执行命令需要权限确认"
      : item.kind === "file_write"
        ? "文件写入需要权限确认"
        : "需要权限确认"
    : rawTitle || "需要权限确认";
  const showToolName = !isRedundantToolName(item.toolName, displayTitle, item.command) && !isRedundantToolName(item.toolName, rawTitle, item.command);

  const decide = async (decision: ApprovalDecision) => {
    setBusy(true);
    try {
      await api.resolveApproval(item.runId, item.approvalId, decision, undefined, projectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "提交审批失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert
      variant="warning"
      data-testid={`approval-card-${item.approvalId}`}
      className="min-w-0 overflow-hidden text-xs"
    >
      <ShieldQuestion />
      <AlertTitle className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate" title={rawTitle || displayTitle}>
            {displayTitle}
          </span>
          <Badge size="sm" variant={item.riskLevel === "high" ? "error" : "warning"} className="shrink-0">
            {item.riskLevel === "high" ? "高风险" : "中风险"}
          </Badge>
        </span>
        {showToolName && (
          <span
            className="max-w-[160px] shrink-0 truncate font-mono text-[11px] font-normal text-muted-foreground"
            title={item.toolName}
          >
            {item.toolName}
          </span>
        )}
      </AlertTitle>
      <AlertDescription className="min-w-0 gap-2 text-foreground/85">
        <p className="break-words">{item.reason}</p>
        {item.command && (
          <pre
            data-testid={`approval-command-${item.approvalId}`}
            className="max-h-28 w-full max-w-full overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed"
          >
            {item.command}
          </pre>
        )}
        {!item.command && item.paths && item.paths.length > 0 && (
          <div className="max-h-24 w-full max-w-full overflow-auto break-all rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed">
            {item.paths.join("\n")}
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" disabled={busy} onClick={() => void decide("allow_once")}>
            允许本次
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void decide("allow_for_run")}>
            本轮同类放行
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void decide("allow_all_for_run")}>
            本轮全部放行
          </Button>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => void decide("deny")}>
            拒绝
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function ElicitationCard({
  item,
  projectId,
}: {
  item: PendingElicitationItem;
  projectId: string | null;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of item.fields) {
      if (f.defaultValue !== undefined) init[f.key] = String(f.defaultValue);
      else if (f.options?.[0]) init[f.key] = f.options[0].value;
      else init[f.key] = "";
    }
    return init;
  });
  const [busy, setBusy] = useState(false);

  const submit = async (action: "accept" | "decline") => {
    setBusy(true);
    try {
      await api.resolveElicitation(
        item.runId,
        item.elicitationId,
        action === "accept" ? { action: "accept", content: values } : { action: "decline" },
        projectId,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "提交回复失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert variant="info" data-testid={`elicitation-card-${item.elicitationId}`} className="min-w-0 overflow-hidden text-xs">
      <HelpCircle />
      <AlertTitle className="break-words">{item.message || "Agent 需要你确认以下信息"}</AlertTitle>
      <AlertDescription className="min-w-0 gap-2.5 text-foreground">
        {item.fields.map((field) => (
          <div key={field.key} className="flex min-w-0 flex-col gap-1">
            <Label className="break-words text-xs text-foreground/90">{field.title}</Label>
            {field.options && field.options.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {field.options.map((opt) => (
                  <Button
                    key={opt.value}
                    type="button"
                    size="xs"
                    variant={values[field.key] === opt.value ? "default" : "outline"}
                    onClick={() => setValues((prev) => ({ ...prev, [field.key]: opt.value }))}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            ) : (
              <Input
                size="sm"
                value={values[field.key] ?? ""}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              />
            )}
          </div>
        ))}
        <div className="flex gap-1.5">
          <Button size="xs" disabled={busy} onClick={() => void submit("accept")}>
            确认并继续
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => void submit("decline")}>
            跳过
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

export function ComposerDock({
  projectId,
  taskId,
  pendingApprovals,
  pendingElicitations,
  queuedTurns,
  attachments,
  mentions,
  skillName,
  onRemoveAttachment,
  onRemoveMention,
  onClearSkill,
}: {
  projectId: string | null;
  taskId: string | null;
  pendingApprovals: PendingApprovalItem[];
  pendingElicitations: PendingElicitationItem[];
  queuedTurns: QueuedTurn[];
  attachments: AttachmentMeta[];
  mentions: TaskFileMention[];
  skillName: string | null;
  onRemoveAttachment: (id: string) => void;
  onRemoveMention: (path: string) => void;
  onClearSkill: () => void;
}) {
  const showToast = useUiStore((s) => s.showToast);

  const hasContent =
    pendingApprovals.length > 0 ||
    pendingElicitations.length > 0 ||
    queuedTurns.length > 0 ||
    attachments.length > 0 ||
    mentions.length > 0 ||
    Boolean(skillName);

  // Renders NOTHING when idle — zero visual clutter.
  if (!hasContent) return null;

  const handleSteerQueued = async (qId: string) => {
    if (!taskId) return;
    try {
      await api.promoteQueuedTurnToSteer(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "立即插话失败", "error");
    }
  };

  const handleRemoveQueued = async (qId: string) => {
    if (!taskId) return;
    try {
      await api.removeQueuedTurn(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "取消排队失败", "error");
    }
  };

  return (
    <ComposerHeader data-testid="composer-dock" className="gap-2">
      {pendingApprovals.map((item) => (
        <ApprovalCard key={item.approvalId} item={item} projectId={projectId} />
      ))}

      {pendingElicitations.map((item) => (
        <ElicitationCard key={item.elicitationId} item={item} projectId={projectId} />
      ))}

      {queuedTurns.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="queued-turns-bar">
          <div className="text-[11px] font-medium text-muted-foreground">
            待发队列（{queuedTurns.length}）· 当前轮次结束后自动执行
          </div>
          {queuedTurns.map((q) => (
            <div
              key={q.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/50 px-2.5 py-1 text-xs"
            >
              <span className="min-w-0 flex-1 truncate text-foreground/90">{q.text}</span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  title="立即插话（Steer）"
                  onClick={() => void handleSteerQueued(q.id)}
                >
                  <CornerDownRight className="size-3" />
                  <span>立即插话</span>
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title="移除"
                  onClick={() => void handleRemoveQueued(q.id)}
                >
                  <Trash2 className="size-3" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {(skillName || mentions.length > 0 || attachments.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {skillName && (
            <Badge variant="info" size="sm" className="gap-1">
              <Sparkles className="size-3" />
              <span>skill:{skillName}</span>
              <button type="button" onClick={onClearSkill} className="hover:opacity-70">
                <X className="size-3" />
              </button>
            </Badge>
          )}
          {mentions.map((m) => (
            <Badge key={`${m.path}:${m.startLine ?? ""}`} variant="secondary" size="sm" className="gap-1 font-mono">
              <FileCode2 className="size-3" />
              <span>
                {m.path}
                {m.startLine ? `:${m.startLine}` : ""}
              </span>
              <button
                type="button"
                onClick={() => onRemoveMention(m.path)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </Badge>
          ))}
          {attachments.map((att) => (
            <Badge key={att.id} variant="secondary" size="sm" className="gap-1">
              <Paperclip className="size-3" />
              <span className="max-w-[160px] truncate">{att.name}</span>
              <button
                type="button"
                onClick={() => onRemoveAttachment(att.id)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </Badge>
          ))}
        </div>
      )}
    </ComposerHeader>
  );
}
