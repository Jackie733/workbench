import { useState } from "react";
import {
  CornerDownRight,
  FileCode2,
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
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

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
    <div
      data-testid={`approval-card-${item.approvalId}`}
      className="flex flex-col gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <ShieldQuestion className="size-4 text-amber-600 dark:text-amber-400" />
          <span>{item.title || "需要权限确认"}</span>
          <Badge size="sm" variant={item.riskLevel === "high" ? "error" : "warning"}>
            {item.riskLevel === "high" ? "高风险" : "中风险"}
          </Badge>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">{item.toolName}</span>
      </div>
      <p className="text-foreground/85">{item.reason}</p>
      {item.command && (
        <pre className="max-h-24 overflow-auto rounded-lg bg-background/80 px-2.5 py-1.5 font-mono text-[11px]">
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
    </div>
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
    <div
      data-testid={`elicitation-card-${item.elicitationId}`}
      className="flex flex-col gap-2 rounded-xl border border-blue-500/35 bg-blue-500/8 p-3 text-xs"
    >
      <div className="font-semibold text-foreground">{item.message || "Agent 需要你确认以下信息"}</div>
      <div className="flex flex-col gap-2">
        {item.fields.map((field) => (
          <div key={field.key} className="flex flex-col gap-1">
            <label className="font-medium text-foreground/90">{field.title}</label>
            {field.options && field.options.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {field.options.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setValues((prev) => ({ ...prev, [field.key]: opt.value }))}
                    className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      values[field.key] === opt.value
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background hover:bg-accent"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : (
              <input
                value={values[field.key] ?? ""}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-ring"
              />
            )}
          </div>
        ))}
      </div>
      <div className="flex gap-1.5">
        <Button size="xs" disabled={busy} onClick={() => void submit("accept")}>
          确认并继续
        </Button>
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void submit("decline")}>
          跳过
        </Button>
      </div>
    </div>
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

  // Renders NOTHING when idle — zero visual clutter!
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
    <div data-testid="composer-dock" className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5">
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
              className="flex items-center justify-between gap-2 rounded-lg bg-muted/60 px-2.5 py-1 text-xs"
            >
              <span className="min-w-0 flex-1 truncate text-foreground/90">{q.text}</span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  title="立即插话（Steer）"
                  onClick={() => void handleSteerQueued(q.id)}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-blue-600 hover:bg-blue-500/10 dark:text-blue-400"
                >
                  <CornerDownRight className="size-3" />
                  <span>立即插话</span>
                </button>
                <button
                  type="button"
                  title="移除"
                  onClick={() => void handleRemoveQueued(q.id)}
                  className="rounded p-0.5 text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {(skillName || mentions.length > 0 || attachments.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {skillName && (
            <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/12 px-2 py-0.5 text-xs text-blue-700 dark:text-blue-300">
              <Sparkles className="size-3" />
              <span>skill:{skillName}</span>
              <button type="button" onClick={onClearSkill} className="hover:opacity-70">
                <X className="size-3" />
              </button>
            </span>
          )}
          {mentions.map((m) => (
            <span
              key={`${m.path}:${m.startLine ?? ""}`}
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground/85"
            >
              <FileCode2 className="size-3 text-muted-foreground" />
              <span>{m.path}{m.startLine ? `:${m.startLine}` : ""}</span>
              <button type="button" onClick={() => onRemoveMention(m.path)} className="text-muted-foreground hover:text-foreground">
                <X className="size-3" />
              </button>
            </span>
          ))}
          {attachments.map((att) => (
            <span
              key={att.id}
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-foreground/85"
            >
              <Paperclip className="size-3 text-muted-foreground" />
              <span className="max-w-[160px] truncate">{att.name}</span>
              <button type="button" onClick={() => onRemoveAttachment(att.id)} className="text-muted-foreground hover:text-foreground">
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
