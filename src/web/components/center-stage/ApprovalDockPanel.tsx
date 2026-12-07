import { useEffect, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  FileEdit,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { ApprovalDecision, PendingApprovalItem } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { shortenDisplayPath } from "../../lib/consoleFormat.ts";
import { Icon } from "../Icon.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { resolveRunApprovalAction } from "../../queries.ts";

function isRedundantCommandTitle(toolName: string, command?: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return true;
  if (trimmed.length > 36 || /[\n\r]|&&|\|\||;\s*/.test(trimmed)) return true;
  if (command) {
    const normCmd = command.replace(/\s+/g, " ").trim();
    const normTool = trimmed.replace(/\s+/g, " ").trim();
    if (normCmd.startsWith(normTool) || normTool.startsWith(normCmd.slice(0, 24))) {
      return true;
    }
  }
  return false;
}

function approvalKindIcon(kind: PendingApprovalItem["kind"]) {
  switch (kind) {
    case "command":
      return Terminal;
    case "file_write":
      return FileEdit;
    default:
      return Wrench;
  }
}

export function ApprovalDockPanel({
  items,
  language,
  onStopRun,
  onHeaderClick,
}: {
  items: readonly PendingApprovalItem[];
  language: UiLanguage;
  onStopRun?: () => Promise<unknown>;
  onHeaderClick?: () => void;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [reasonsById, setReasonsById] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<ApprovalDecision | null>(null);
  const [copiedCommandId, setCopiedCommandId] = useState<string | null>(null);
  const [showAllPathsById, setShowAllPathsById] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(items.length - 1);
    }
  }, [activeIndex, items.length]);

  const item = items[Math.min(activeIndex, Math.max(0, items.length - 1))];
  if (!item) return null;

  const isHigh = item.riskLevel === "high";
  const reason = reasonsById[item.approvalId] ?? "";
  const kindKey =
    item.kind === "file_write"
      ? "approval.kind.file_write"
      : item.kind === "command"
        ? "approval.kind.command"
        : "approval.kind.other";
  const KindIcon = approvalKindIcon(item.kind);
  const showToolName = !isRedundantCommandTitle(item.toolName, item.command);

  const paths = item.paths ?? [];
  const showAllPaths = Boolean(showAllPathsById[item.approvalId]);
  const visiblePaths = showAllPaths ? paths : paths.slice(0, 3);
  const hiddenPathCount = Math.max(0, paths.length - visiblePaths.length);

  const handleDecision = async (decision: ApprovalDecision) => {
    if (submitting) return;
    setSubmitting(decision);
    try {
      await resolveRunApprovalAction(item, decision, decision === "deny" ? reason : undefined);
    } finally {
      setSubmitting(null);
    }
  };

  const handleCopyCommand = async () => {
    if (!item.command) return;
    const ok = await copyTextToClipboard(item.command);
    if (!ok) return;
    setCopiedCommandId(item.approvalId);
    window.setTimeout(() => {
      setCopiedCommandId((curr) => (curr === item.approvalId ? null : curr));
    }, 1600);
  };

  return (
    <div
      className={`approval-dock-panel ${isHigh ? "is-high" : "is-medium"}`}
      data-testid="approval-inline-stack"
    >
      <div className="approval-dock-head">
        <div className="approval-dock-head-left">
          <button
            type="button"
            className="approval-dock-status-pill"
            data-testid="banner-approval-btn"
            onClick={onHeaderClick}
          >
            <span className={`approval-dock-dot ${isHigh ? "is-high" : "is-medium"}`} aria-hidden="true" />
            <span>{t(language, "sidebar.inboxApprovalBadge")}</span>
            <span className="approval-dock-count" data-testid="drawer-console-approval-badge">
              {items.length}
            </span>
          </button>

          <span className="approval-dock-kind">
            <Icon icon={KindIcon} size={14} className="text-muted-foreground" />
            <span>{t(language, kindKey)}</span>
          </span>

          {showToolName && <span className="approval-dock-tool">{item.toolName}</span>}

          <Badge size="sm" variant={isHigh ? "error" : "warning"}>
            <Icon icon={ShieldAlert} size={14} />
            <span>{t(language, isHigh ? "approval.risk.high" : "approval.risk.medium")}</span>
          </Badge>
        </div>

        <div className="approval-dock-head-right">
          {items.length > 1 && (
            <div className="approval-dock-pager">
              <Button
                size="icon-xs"
                type="button"
                variant="ghost"
                disabled={activeIndex <= 0}
                aria-label={language === "en" ? "Previous approval" : "上一条待审批"}
                onClick={() => setActiveIndex((idx) => Math.max(0, idx - 1))}
              >
                <Icon icon={ChevronLeft} size={14} />
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums">
                {activeIndex + 1}/{items.length}
              </span>
              <Button
                size="icon-xs"
                type="button"
                variant="ghost"
                disabled={activeIndex >= items.length - 1}
                aria-label={language === "en" ? "Next approval" : "下一条待审批"}
                onClick={() => setActiveIndex((idx) => Math.min(items.length - 1, idx + 1))}
              >
                <Icon icon={ChevronRight} size={14} />
              </Button>
            </div>
          )}

          {onStopRun && (
            <AsyncButton
              size="xs"
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive-foreground"
              data-testid="workspace-stop-run-btn"
              onAction={onStopRun}
            >
              <Icon icon={Square} size={14} />
              <span>{t(language, "drawer.stop")}</span>
            </AsyncButton>
          )}
        </div>
      </div>

      <div
        className="approval-dock-body"
        data-testid="approval-inline-card"
        data-approval-id={item.approvalId}
        data-risk-level={item.riskLevel}
        data-rule-key={item.ruleKey}
      >
        {item.reason && <p className="approval-dock-reason">{item.reason}</p>}

        {item.command && (
          <div className="approval-dock-code-shell">
            <ScrollArea
              className="h-auto"
              scrollFade
              overscrollContain
              viewportProps={{ className: "max-h-[128px]" }}
            >
              <pre className="approval-dock-code">{item.command}</pre>
            </ScrollArea>
            <Button
              size="icon-xs"
              type="button"
              variant="ghost"
              className="approval-dock-copy-btn"
              title={t(language, copiedCommandId === item.approvalId ? "console.copied" : "console.copy")}
              aria-label={t(language, copiedCommandId === item.approvalId ? "console.copied" : "console.copy")}
              onClick={() => void handleCopyCommand()}
            >
              <Icon icon={copiedCommandId === item.approvalId ? Check : Copy} size={14} />
            </Button>
          </div>
        )}

        {paths.length > 0 && (
          <div className="approval-dock-paths" aria-label={t(language, "approval.pathsLabel")}>
            {visiblePaths.map((p) => (
              <span key={p} className="approval-dock-path-chip" title={p}>
                <Icon icon={FileCode2} size={14} className="text-muted-foreground" />
                <span className="truncate">{shortenDisplayPath(p)}</span>
              </span>
            ))}
            {hiddenPathCount > 0 && (
              <button
                type="button"
                className="approval-dock-path-more"
                onClick={() =>
                  setShowAllPathsById((prev) => ({ ...prev, [item.approvalId]: true }))
                }
              >
                +{hiddenPathCount}
              </button>
            )}
          </div>
        )}

        <div className="approval-dock-footer">
          <div className="approval-dock-actions">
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
              variant="secondary"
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
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              data-testid="approval-allow-all-btn"
              disabled={submitting !== null}
              loading={submitting === "allow_all_for_run"}
              onClick={() => void handleDecision("allow_all_for_run")}
            >
              <span>{t(language, "approval.allowAllForRun")}</span>
            </Button>
          </div>

          <div className="approval-dock-deny-group">
            <input
              type="text"
              className="approval-dock-reason-input"
              value={reason}
              disabled={submitting !== null}
              data-testid="approval-reason-input"
              placeholder={t(language, "approval.reasonPlaceholder")}
              onChange={(e) =>
                setReasonsById((prev) => ({ ...prev, [item.approvalId]: e.target.value }))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.stopPropagation();
                  void handleDecision("deny");
                }
              }}
            />
            <Button
              size="xs"
              type="button"
              variant="destructive-outline"
              data-testid="approval-deny-btn"
              disabled={submitting !== null}
              loading={submitting === "deny"}
              onClick={() => void handleDecision("deny")}
            >
              <Icon icon={X} size={14} />
              <span>{t(language, "approval.deny")}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
