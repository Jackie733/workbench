import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Check,
  FileEdit,
  FilePlus2,
  MessageSquarePlus,
  Pencil,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AddAnnotationActionPayload,
  AppendPlaybookActionPayload,
  CreateRequirementActionPayload,
  RequirementKind,
  RequirementSummary,
  RequirementTier,
  ThreadActionPayload,
  ThreadActionProposal,
  UpdateSpecActionPayload,
} from "../../core/types.ts";
import { t, type UiLanguage } from "../i18n.ts";
import {
  applyThreadActionAction,
  applyThreadActionsBatchAction,
  convertUpdateSpecToAnnotationAction,
  dismissThreadActionAction,
  openRequirement,
} from "../queries.ts";
import { Icon } from "./Icon.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Input } from "./ui/input.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { Textarea } from "./ui/textarea.tsx";

function summarizeAction(action: ThreadActionProposal): string {
  switch (action.kind) {
    case "create_requirement": {
      const p = action.payload as CreateRequirementActionPayload;
      return p.title;
    }
    case "add_annotation": {
      const p = action.payload as AddAnnotationActionPayload;
      return `${p.requirementId}${p.anchor ? ` · ${p.anchor}` : ""}：${p.message}`;
    }
    case "update_spec": {
      const p = action.payload as UpdateSpecActionPayload;
      return `${p.requirementId}${p.summary ? `：${p.summary}` : ""}`;
    }
    case "append_playbook": {
      const p = action.payload as AppendPlaybookActionPayload;
      return p.lesson;
    }
  }
}

function actionIcon(kind: ThreadActionProposal["kind"]) {
  switch (kind) {
    case "create_requirement":
      return FilePlus2;
    case "add_annotation":
      return MessageSquarePlus;
    case "update_spec":
      return FileEdit;
    case "append_playbook":
      return BookOpen;
  }
}

function appliedMessageKey(kind: ThreadActionProposal["kind"]):
  | "threadAction.appliedCreate"
  | "threadAction.appliedAnnotation"
  | "threadAction.appliedSpec"
  | "threadAction.appliedPlaybook" {
  switch (kind) {
    case "create_requirement":
      return "threadAction.appliedCreate";
    case "add_annotation":
      return "threadAction.appliedAnnotation";
    case "update_spec":
      return "threadAction.appliedSpec";
    case "append_playbook":
      return "threadAction.appliedPlaybook";
  }
}

export function ThreadActionList({
  threadId,
  messageId,
  actions,
  requirements,
  language,
  busy,
}: {
  threadId: string;
  messageId: string;
  actions: ThreadActionProposal[];
  requirements: RequirementSummary[];
  language: UiLanguage;
  busy: boolean;
}) {
  const pendingCreates = useMemo(
    () => actions.filter((a) => a.status === "pending" && a.kind === "create_requirement"),
    [actions],
  );
  const hasBatchCreate = pendingCreates.length >= 2;
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [draftsById, setDraftsById] = useState<Record<string, ThreadActionPayload>>({});

  useEffect(() => {
    setSelectedIds((prev) => {
      const next: Record<string, boolean> = {};
      for (const act of pendingCreates) {
        next[act.id] = prev[act.id] ?? true;
      }
      return next;
    });
  }, [pendingCreates]);

  const checkedCreates = pendingCreates.filter((a) => selectedIds[a.id] !== false);

  const runBatch = async (startDesign: boolean) => {
    if (checkedCreates.length === 0) return;
    await applyThreadActionsBatchAction(threadId, {
      messageId,
      items: checkedCreates.map((act) => ({
        actionId: act.id,
        payload: draftsById[act.id] ?? act.payload,
        ...(startDesign ? { startDesign: true } : {}),
      })),
    });
  };

  return (
    <div className="thread-action-list" data-testid="thread-action-list">
      {hasBatchCreate && (
        <div className="thread-action-batch-bar" data-testid="thread-action-batch-bar">
          <div className="thread-action-batch-title">
            <Icon icon={Sparkles} size={14} />
            <span>{t(language, "threadAction.batchTitle", { count: pendingCreates.length })}</span>
          </div>
          <div className="thread-action-batch-btns">
            <AsyncButton
              size="xs"
              type="button"
              variant="default"
              data-testid="thread-action-batch-apply-btn"
              disabled={busy || checkedCreates.length === 0}
              onAction={() => runBatch(false)}
            >
              <Icon icon={Check} size={14} />{" "}
              {t(language, "threadAction.batchApply", { count: checkedCreates.length })}
            </AsyncButton>
            <AsyncButton
              size="xs"
              type="button"
              variant="outline"
              data-testid="thread-action-batch-design-btn"
              disabled={busy || checkedCreates.length === 0}
              onAction={() => runBatch(true)}
            >
              {t(language, "threadAction.batchApplyDesign", { count: checkedCreates.length })}
            </AsyncButton>
          </div>
        </div>
      )}

      {actions.map((action) => (
        <ThreadActionCard
          key={action.id}
          threadId={threadId}
          messageId={messageId}
          action={action}
          requirements={requirements}
          language={language}
          busy={busy}
          showCheckbox={hasBatchCreate && action.status === "pending" && action.kind === "create_requirement"}
          checked={selectedIds[action.id] !== false}
          onCheckedChange={(next) => setSelectedIds((prev) => ({ ...prev, [action.id]: next }))}
          editedPayload={draftsById[action.id]}
          onEditedPayloadChange={(next) => setDraftsById((prev) => ({ ...prev, [action.id]: next }))}
        />
      ))}
    </div>
  );
}

function ThreadActionCard({
  threadId,
  messageId,
  action,
  requirements,
  language,
  busy,
  showCheckbox,
  checked,
  onCheckedChange,
  editedPayload,
  onEditedPayloadChange,
}: {
  threadId: string;
  messageId: string;
  action: ThreadActionProposal;
  requirements: RequirementSummary[];
  language: UiLanguage;
  busy: boolean;
  showCheckbox: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  editedPayload?: ThreadActionPayload;
  onEditedPayloadChange: (payload: ThreadActionPayload) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [needsApprovalConfirm, setNeedsApprovalConfirm] = useState(false);

  const payload = editedPayload ?? action.payload;

  const targetReqSummary = useMemo(() => {
    if (action.kind !== "update_spec" && action.kind !== "add_annotation") return null;
    const reqId = (payload as UpdateSpecActionPayload | AddAnnotationActionPayload).requirementId;
    return requirements.find((r) => r.id === reqId) ?? null;
  }, [action.kind, payload, requirements]);

  const likelyApprovedOrCoding = useMemo(() => {
    if (action.kind !== "update_spec") return false;
    if (needsApprovalConfirm) return true;
    return targetReqSummary?.stage === "coding";
  }, [action.kind, needsApprovalConfirm, targetReqSummary]);

  if (action.status === "applied") {
    const reqId = action.result?.requirementId;
    return (
      <div className="thread-action-card is-applied" data-testid={`thread-action-applied-${action.id}`}>
        <div className="thread-action-applied-row">
          <Badge variant="success" size="sm">
            <Icon icon={Check} size={14} />{" "}
            {t(language, appliedMessageKey(action.kind), { id: reqId ?? "" })}
          </Badge>
          {reqId && (
            <Button
              size="xs"
              type="button"
              variant="ghost"
              className="h-6 px-2 text-[11.5px]"
              data-testid="thread-action-jump-req"
              onClick={() => void openRequirement(reqId)}
            >
              {t(language, "threadAction.jumpReq")} <Icon icon={ArrowUpRight} size={14} />
            </Button>
          )}
        </div>
        {action.result?.warning && (
          <div className="text-[11.5px] text-muted-foreground">{action.result.warning}</div>
        )}
      </div>
    );
  }

  if (action.status === "dismissed") {
    return (
      <div className="thread-action-card is-dismissed" data-testid={`thread-action-dismissed-${action.id}`}>
        <span>{t(language, "threadAction.dismissed", { summary: summarizeAction(action).slice(0, 72) })}</span>
      </div>
    );
  }

  const KindIcon = actionIcon(action.kind);

  const handleApply = async (opts: { startDesign?: boolean; confirmInvalidateApproval?: boolean } = {}) => {
    const res = await applyThreadActionAction(threadId, action.id, {
      messageId,
      payload,
      ...(opts.startDesign ? { startDesign: true } : {}),
      ...(opts.confirmInvalidateApproval || likelyApprovedOrCoding ? { confirmInvalidateApproval: true } : {}),
    });
    if (!res.ok && res.confirmInvalidateApprovalRequired) {
      setNeedsApprovalConfirm(true);
    }
  };

  return (
    <div className="thread-action-card" data-testid="thread-action-card" data-action-kind={action.kind}>
      <div className="thread-action-head">
        <div className="thread-action-head-left">
          {showCheckbox && (
            <Checkbox
              checked={checked}
              onCheckedChange={(val) => onCheckedChange(Boolean(val))}
              aria-label={summarizeAction(action)}
              data-testid={`thread-action-check-${action.id}`}
            />
          )}
          <Badge variant="outline" size="sm">
            <Icon icon={KindIcon} size={14} /> {t(language, `threadAction.kind.${action.kind}`)}
          </Badge>
          {action.kind === "create_requirement" && (
            <Badge variant="secondary" size="sm">
              {(payload as CreateRequirementActionPayload).kind ?? "feature"}
            </Badge>
          )}
          {(action.kind === "add_annotation" || action.kind === "update_spec") && (
            <Badge variant="secondary" size="sm">
              {(payload as AddAnnotationActionPayload | UpdateSpecActionPayload).requirementId}
            </Badge>
          )}
        </div>
        <Button
          size="xs"
          type="button"
          variant="ghost"
          className="h-6 px-2 text-[11px]"
          data-testid="thread-action-edit-btn"
          onClick={() => setEditing((v) => !v)}
        >
          <Icon icon={Pencil} size={14} />{" "}
          {t(language, editing ? "threadAction.cancelEdit" : "threadAction.edit")}
        </Button>
      </div>

      {action.rationale && !editing && (
        <div className="text-[11.5px] text-muted-foreground">{action.rationale}</div>
      )}

      {!editing ? (
        <div className="thread-action-preview">
          {action.kind === "create_requirement" && (
            <>
              <div className="font-medium text-foreground">
                {(payload as CreateRequirementActionPayload).title}
              </div>
              <ScrollArea className="thread-action-spec-preview h-auto" overscrollContain>
                {(payload as CreateRequirementActionPayload).spec}
              </ScrollArea>
            </>
          )}
          {action.kind === "add_annotation" && (
            <>
              {(payload as AddAnnotationActionPayload).anchor && (
                <div className="text-[11px] font-mono text-muted-foreground">
                  {(payload as AddAnnotationActionPayload).anchor}
                </div>
              )}
              <ScrollArea className="thread-action-spec-preview h-auto" overscrollContain>
                {(payload as AddAnnotationActionPayload).message}
              </ScrollArea>
            </>
          )}
          {action.kind === "update_spec" && (
            <ScrollArea className="thread-action-spec-preview h-auto" overscrollContain>
              {(payload as UpdateSpecActionPayload).spec}
            </ScrollArea>
          )}
          {action.kind === "append_playbook" && (
            <ScrollArea className="thread-action-spec-preview h-auto" overscrollContain>
              {(payload as AppendPlaybookActionPayload).lesson}
            </ScrollArea>
          )}
        </div>
      ) : (
        <div className="thread-action-editor" data-testid="thread-action-editor">
          {action.kind === "create_requirement" && (() => {
            const p = payload as CreateRequirementActionPayload;
            return (
              <>
                <label className="thread-action-field">
                  <span>{t(language, "threadAction.fieldTitle")}</span>
                  <Input
                    value={p.title}
                    data-testid="thread-action-input-title"
                    onChange={(e) => onEditedPayloadChange({ ...p, title: e.target.value })}
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <label className="thread-action-field flex-1 min-w-[110px]">
                    <span>{t(language, "threadAction.fieldKind")}</span>
                    <SimpleSelect
                      size="sm"
                      value={p.kind ?? "feature"}
                      onValueChange={(next) =>
                        onEditedPayloadChange({ ...p, kind: next as RequirementKind })
                      }
                      options={[
                        { value: "feature", label: "Feature" },
                        { value: "bug", label: "Bug" },
                      ]}
                    />
                  </label>
                  <label className="thread-action-field flex-1 min-w-[110px]">
                    <span>{t(language, "threadAction.fieldTier")}</span>
                    <SimpleSelect
                      size="sm"
                      value={p.tier ?? "standard"}
                      onValueChange={(next) =>
                        onEditedPayloadChange({ ...p, tier: next as RequirementTier })
                      }
                      options={[
                        { value: "standard", label: "Standard" },
                        { value: "sota", label: "SOTA" },
                      ]}
                    />
                  </label>
                </div>
                <label className="thread-action-field">
                  <span>{t(language, "threadAction.fieldSpec")}</span>
                  <Textarea
                    rows={4}
                    value={p.spec}
                    data-testid="thread-action-input-spec"
                    onChange={(e) => onEditedPayloadChange({ ...p, spec: e.target.value })}
                  />
                </label>
              </>
            );
          })()}

          {action.kind === "add_annotation" && (() => {
            const p = payload as AddAnnotationActionPayload;
            return (
              <>
                <label className="thread-action-field">
                  <span>{t(language, "threadAction.fieldAnchor")}</span>
                  <Input
                    value={p.anchor ?? ""}
                    onChange={(e) =>
                      onEditedPayloadChange({
                        ...p,
                        anchor: e.target.value || undefined,
                      })
                    }
                  />
                </label>
                <label className="thread-action-field">
                  <span>{t(language, "threadAction.fieldMessage")}</span>
                  <Textarea
                    rows={3}
                    value={p.message}
                    data-testid="thread-action-input-message"
                    onChange={(e) => onEditedPayloadChange({ ...p, message: e.target.value })}
                  />
                </label>
              </>
            );
          })()}

          {action.kind === "update_spec" && (() => {
            const p = payload as UpdateSpecActionPayload;
            return (
              <label className="thread-action-field">
                <span>{t(language, "threadAction.fieldSpec")}</span>
                <Textarea
                  rows={4}
                  value={p.spec}
                  data-testid="thread-action-input-spec"
                  onChange={(e) => onEditedPayloadChange({ ...p, spec: e.target.value })}
                />
              </label>
            );
          })()}

          {action.kind === "append_playbook" && (() => {
            const p = payload as AppendPlaybookActionPayload;
            return (
              <label className="thread-action-field">
                <span>{t(language, "threadAction.fieldLesson")}</span>
                <Textarea
                  rows={2}
                  value={p.lesson}
                  data-testid="thread-action-input-lesson"
                  onChange={(e) => onEditedPayloadChange({ lesson: e.target.value })}
                />
              </label>
            );
          })()}
        </div>
      )}

      {likelyApprovedOrCoding && action.kind === "update_spec" && (
        <Alert variant="warning" className="py-1.5 text-[11.5px]" data-testid="thread-action-approval-warning">
          <Icon icon={AlertTriangle} size={14} />
          <AlertDescription className="text-foreground">
            {t(language, "threadAction.approvalWarning", {
              id: (payload as UpdateSpecActionPayload).requirementId,
            })}
          </AlertDescription>
        </Alert>
      )}

      <div className="thread-action-foot">
        <AsyncButton
          size="xs"
          type="button"
          variant={likelyApprovedOrCoding ? "destructive" : "default"}
          data-testid="thread-action-apply-btn"
          disabled={busy}
          onAction={() => handleApply({ confirmInvalidateApproval: likelyApprovedOrCoding })}
        >
          <Icon icon={Check} size={14} />{" "}
          {action.kind === "create_requirement"
            ? t(language, "threadAction.applyCreate")
            : action.kind === "add_annotation"
              ? t(language, "threadAction.applyAnnotation")
              : action.kind === "update_spec"
                ? t(language, likelyApprovedOrCoding ? "threadAction.applySpecForce" : "threadAction.applySpec")
                : t(language, "threadAction.applyPlaybook")}
        </AsyncButton>

        {action.kind === "create_requirement" && (
          <AsyncButton
            size="xs"
            type="button"
            variant="outline"
            data-testid="thread-action-apply-design-btn"
            disabled={busy}
            onAction={() => handleApply({ startDesign: true })}
          >
            {t(language, "threadAction.applyCreateDesign")}
          </AsyncButton>
        )}

        {action.kind === "update_spec" && likelyApprovedOrCoding && (
          <AsyncButton
            size="xs"
            type="button"
            variant="outline"
            data-testid="thread-action-convert-annotation-btn"
            disabled={busy}
            onAction={() => {
              const p = payload as UpdateSpecActionPayload;
              return convertUpdateSpecToAnnotationAction(threadId, action.id, messageId, p.requirementId, p.spec);
            }}
          >
            {t(language, "threadAction.convertToAnnotation")}
          </AsyncButton>
        )}

        <AsyncButton
          size="xs"
          type="button"
          variant="ghost"
          className="ml-auto text-muted-foreground"
          data-testid="thread-action-dismiss-btn"
          disabled={busy}
          onAction={() => dismissThreadActionAction(threadId, action.id, messageId)}
        >
          <Icon icon={X} size={14} /> {t(language, "threadAction.dismiss")}
        </AsyncButton>
      </div>
    </div>
  );
}
