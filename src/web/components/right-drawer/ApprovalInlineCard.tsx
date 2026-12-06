import { useState } from "react";
import { ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { ApprovalDecision, PendingApprovalItem } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { resolveRunApprovalAction } from "../../queries.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

export function ApprovalInlineCard({
  item,
  language,
}: {
  item: PendingApprovalItem;
  language: UiLanguage;
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState<ApprovalDecision | null>(null);

  const handleDecision = async (decision: ApprovalDecision) => {
    if (submitting) return;
    setSubmitting(decision);
    try {
      await resolveRunApprovalAction(item, decision, decision === "deny" ? reason : undefined);
    } finally {
      setSubmitting(null);
    }
  };

  const isHigh = item.riskLevel === "high";
  const kindKey =
    item.kind === "file_write"
      ? "approval.kind.file_write"
      : item.kind === "command"
        ? "approval.kind.command"
        : "approval.kind.other";

  return (
    <div
      className={`approval-inline-card ${isHigh ? "is-high" : "is-medium"}`}
      data-testid="approval-inline-card"
      data-approval-id={item.approvalId}
      data-risk-level={item.riskLevel}
      data-rule-key={item.ruleKey}
    >
      <div className="approval-inline-head">
        <div className="approval-inline-badges">
          <Badge size="sm" variant={isHigh ? "error" : "warning"}>
            <Icon icon={ShieldAlert} size={14} />{" "}
            {t(language, isHigh ? "approval.risk.high" : "approval.risk.medium")}
          </Badge>
          <Badge size="sm" variant="secondary">
            {t(language, kindKey)}
          </Badge>
          <span className="approval-inline-tool">{item.toolName}</span>
        </div>
      </div>

      <div className="approval-inline-reason">{item.reason}</div>

      {item.command && (
        <div className="approval-inline-detail">
          <span className="approval-inline-label">{t(language, "approval.commandLabel")}</span>
          <pre className="approval-inline-code">{item.command}</pre>
        </div>
      )}

      {item.paths && item.paths.length > 0 && (
        <div className="approval-inline-detail">
          <span className="approval-inline-label">{t(language, "approval.pathsLabel")}</span>
          <pre className="approval-inline-code">{item.paths.join("\n")}</pre>
        </div>
      )}

      <div className="approval-inline-input-row">
        <Input
          size="sm"
          value={reason}
          disabled={submitting !== null}
          data-testid="approval-reason-input"
          placeholder={t(language, "approval.reasonPlaceholder")}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <div className="approval-inline-actions">
        <Button
          size="xs"
          type="button"
          variant="default"
          data-testid="approval-allow-once-btn"
          disabled={submitting !== null}
          loading={submitting === "allow_once"}
          onClick={() => void handleDecision("allow_once")}
        >
          <Icon icon={ShieldCheck} size={14} />
          <span>{t(language, "approval.allowOnce")}</span>
        </Button>
        <Button
          size="xs"
          type="button"
          variant="outline"
          data-testid="approval-allow-for-run-btn"
          disabled={submitting !== null}
          loading={submitting === "allow_for_run"}
          onClick={() => void handleDecision("allow_for_run")}
        >
          <span>{t(language, "approval.allowForRun")}</span>
        </Button>
        <Button
          size="xs"
          type="button"
          variant="outline"
          data-testid="approval-allow-all-btn"
          disabled={submitting !== null}
          loading={submitting === "allow_all_for_run"}
          onClick={() => void handleDecision("allow_all_for_run")}
        >
          <span>{t(language, "approval.allowAllForRun")}</span>
        </Button>
        <Button
          size="xs"
          type="button"
          variant="destructive"
          data-testid="approval-deny-btn"
          disabled={submitting !== null}
          loading={submitting === "deny"}
          onClick={() => void handleDecision("deny")}
        >
          <Icon icon={XCircle} size={14} />
          <span>{t(language, "approval.deny")}</span>
        </Button>
      </div>
    </div>
  );
}

export function ApprovalInlineList({
  items,
  language,
}: {
  items: readonly PendingApprovalItem[];
  language: UiLanguage;
}) {
  if (items.length === 0) return null;
  return (
    <div className="approval-inline-stack" data-testid="approval-inline-stack">
      {items.map((item) => (
        <ApprovalInlineCard key={item.approvalId} item={item} language={language} />
      ))}
    </div>
  );
}
