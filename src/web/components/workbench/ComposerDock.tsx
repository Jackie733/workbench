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

function ApprovalCard({
  item,
  projectId,
}: {
  item: PendingApprovalItem;
  projectId: string | null;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);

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
    <Alert variant="warning" data-testid={`approval-card-${item.approvalId}`} className="text-xs">
      <ShieldQuestion />
      <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          <span>{item.title || "需要权限确认"}</span>
          <Badge size="sm" variant={item.riskLevel === "high" ? "error" : "warning"}>
            {item.riskLevel === "high" ? "高风险" : "中风险"}
          </Badge>
        </span>
        <span className="font-mono text-[11px] font-normal text-muted-foreground">{item.toolName}</span>
      </AlertTitle>
      <AlertDescription className="gap-2 text-foreground/85">
        <p>{item.reason}</p>
        {item.command && (
          <pre className="max-h-24 overflow-auto rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 font-mono text-[11px]">
            {item.command}
          </pre>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" disabled={busy} onClick={() => void decide("allow_once")}>
            允许本次
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void decide("allow_for_run")}>
            本轮同类放行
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
    <Alert variant="info" data-testid={`elicitation-card-${item.elicitationId}`} className="text-xs">
      <HelpCircle />
      <AlertTitle>{item.message || "Agent 需要你确认以下信息"}</AlertTitle>
      <AlertDescription className="gap-2.5 text-foreground">
        {item.fields.map((field) => (
          <div key={field.key} className="flex flex-col gap-1">
            <Label className="text-xs text-foreground/90">{field.title}</Label>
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
