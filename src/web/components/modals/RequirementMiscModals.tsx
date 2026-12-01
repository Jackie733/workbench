import { useUiStore } from "../../stores/uiStore.ts";
import { AlertTriangle, Info, Link2, MessageSquare, Plus, X } from "lucide-react";
import { api } from "../../api.ts";
import {
  guardRequirementRunLock,
  runBusy,
  submitAnnotation,
  submitFeedback,
} from "../../queries.ts";
import { formatGiteeStatusReason, formatGitHubStatusReason, t } from "../../i18n.ts";
import { formatReviewFixFeedback } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { MarkdownView, ModalShell, RunLockNotice } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Textarea } from "../ui/textarea.tsx";
import type { ModalCommonProps, ModalVariant } from "./shared.ts";

export function AnnotateAnchorModal({ m, common }: { m: ModalVariant<"annotate_anchor">; common: ModalCommonProps }) {
  const { language, setModal, close, detail, askLock, threadRunLock } = common;
  const askRunning = askLock !== null || threadRunLock !== null;
  return (
    <div
      className="annotate-dock-card"
      role="dialog"
      aria-modal="false"
      aria-label={t(language, "annotate.title")}
      data-testid="annotate-modal"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="annotate-dock-head">
        <div className="annotate-dock-title">
          <Icon icon={MessageSquare} size={16} />
          <span>{t(language, "annotate.title")}</span>
        </div>
        <Button
          size="icon-xs"
          type="button"
          variant="ghost"
          aria-label={t(language, "common.close")}
          onClick={close}
        >
          <Icon icon={X} size={14} />
        </Button>
      </div>
      <div className="annotate-dock-anchor">
        {t(language, "annotate.anchor", { anchor: m.anchor })}
      </div>
      {askRunning && (
        <div className="xs muted" style={{ marginBottom: 6 }}>
          {t(language, "drawer.askLockHint")}
        </div>
      )}
      <Textarea
        id="annotate-msg"
        data-testid="annotate-msg"
        autoFocus
        rows={3}
        value={m.message}
        placeholder={t(language, "annotate.placeholder")}
        onChange={(e) =>
          setModal((prev) =>
            prev?.kind === "annotate_anchor" ? { ...prev, message: e.target.value } : prev,
          )
        }
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing && detail) {
            e.preventDefault();
            void submitAnnotation(detail.state.id, m.anchor, m.message, "refine");
          }
        }}
      />
      <div className="annotate-dock-foot" data-slot="dialog-footer">
        <span className="xs muted">{t(language, "annotate.shortcutHint")}</span>
        <div className="annotate-dock-actions">
          <Button variant="ghost" size="xs" type="button" data-testid="annotate-cancel-btn" onClick={close}>
            {t(language, "common.cancel")}
          </Button>
          <AsyncButton
            variant="outline"
            size="xs"
            type="button"
            data-testid="annotate-ask-btn"
            disabled={askRunning}
            onAction={() => (detail ? submitAnnotation(detail.state.id, m.anchor, m.message, "ask") : undefined)}
          >
            {t(language, "annotate.ask")}
          </AsyncButton>
          <AsyncButton
            variant="default"
            size="xs"
            type="button"
            data-testid="annotate-queue-btn"
            onAction={() => (detail ? submitAnnotation(detail.state.id, m.anchor, m.message, "refine") : undefined)}
          >
            {t(language, "annotate.queue")}
          </AsyncButton>
        </div>
      </div>
    </div>
  );
}

export function HandoffPreviewModal({ m, common }: { m: ModalVariant<"handoff_preview">; common: ModalCommonProps }) {
  const { language, close } = common;
  return (
    <ModalShell onClose={close} wide testId="handoff-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "handoff.title")}</span>
        </DialogTitle>
        <DialogDescription>{t(language, "handoff.desc")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ScrollArea
          className="handoff-preview-box h-auto"
          viewportProps={{ className: "max-h-[55vh]" }}
          contentProps={{ className: "p-3" }}
          overscrollContain
        >
          <MarkdownView markdown={m.markdown} />
        </ScrollArea>
      </DialogPanel>
    </ModalShell>
  );
}

export function FeedbackModal({ m, common }: { m: ModalVariant<"feedback">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, detail, runLocked } = common;
  const isDesignStage = detail?.state.stage === "planning";
  const reviewReport = detail?.state.reviewReport;
  return (
    <ModalShell onClose={close} testId="feedback-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{isDesignStage ? t(language, "feedback.titleDesign") : t(language, "feedback.titleFix")}</span>
        </DialogTitle>
        <DialogDescription>
          {isDesignStage ? t(language, "feedback.descDesign") : t(language, "feedback.descFix")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {runLocked && <RunLockNotice />}
        {!isDesignStage && reviewReport && (
          <div>
            <Button
              variant="outline"
              size="xs"
              type="button"
              data-testid="feedback-fill-review-btn"
              onClick={() => {
                const snippet = formatReviewFixFeedback(reviewReport);
                setModal((prev) => (prev?.kind === "feedback" ? { ...prev, feedback: snippet } : prev));
              }}
            >
              {t(language, "feedback.fillReview")}
            </Button>
          </div>
        )}
        <Textarea
          id="feedback-input"
          autoFocus
          value={m.feedback}
          placeholder={
            isDesignStage ? t(language, "feedback.placeholderDesign") : t(language, "feedback.placeholderFix")
          }
          onChange={(e) =>
            setModal((prev) => (prev?.kind === "feedback" ? { ...prev, feedback: e.target.value } : prev))
          }
        />
        <Label className="flex items-center gap-2 text-[13px] font-normal">
          <Checkbox
            id="feedback-dispatch"
            checked={m.dispatchAgent}
            onCheckedChange={(checked) =>
              setModal((prev) =>
                prev?.kind === "feedback" ? { ...prev, dispatchAgent: Boolean(checked) } : prev,
              )
            }
          />
          <span>
            {isDesignStage ? t(language, "feedback.dispatchDesign") : t(language, "feedback.dispatchFix")}
          </span>
        </Label>
        <Label className="flex items-center gap-2 text-[13px] font-normal">
          <Checkbox
            data-testid="feedback-remember-lesson"
            checked={Boolean(m.rememberLesson)}
            onCheckedChange={(checked) =>
              setModal((prev) =>
                prev?.kind === "feedback" ? { ...prev, rememberLesson: Boolean(checked) } : prev,
              )
            }
          />
          <span>{t(language, "playbook.rememberLabel")}</span>
        </Label>
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="feedback-submit-btn"
          disabled={busy || runLocked}
          onAction={() =>
            detail
              ? submitFeedback(detail, m.feedback, m.dispatchAgent, { rememberLesson: Boolean(m.rememberLesson) })
              : undefined
          }
        >
          {isDesignStage ? t(language, "feedback.submitDesign") : t(language, "feedback.submitFix")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function LinkIssueModal({ m, common }: { m: ModalVariant<"link_issue">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, closeSubmitted, showToastKey, runLocked, githubStatus, giteeStatus, isGiteeProject } = common;
  const linkProvider = m.provider ?? (isGiteeProject ? "gitee" : "github");
  const isGiteeLink = linkProvider === "gitee";
  const remoteReady = isGiteeLink ? giteeStatus?.authenticated : githubStatus?.ready;
  const remoteReason = isGiteeLink
    ? giteeStatus
      ? formatGiteeStatusReason(language, giteeStatus)
      : null
    : githubStatus
      ? formatGitHubStatusReason(language, githubStatus)
      : null;

  const submitLinkIssue = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(m.requirementId)) return;
    if ((isGiteeLink || m.mode === "link") && !m.issueRef.trim()) {
      showToastKey(isGiteeLink ? "gitee.linkNeedRef" : "linkIssue.needRef", undefined, true);
      return;
    }
    const res = await runBusy(() =>
      api.linkRequirementIssue(
        m.requirementId,
        isGiteeLink
          ? { provider: "gitee", issueRef: m.issueRef.trim() }
          : m.mode === "link"
            ? { provider: "github", issueRef: m.issueRef.trim() }
            : { provider: "github" }, requestProjectId
      ),
    );
    if (res) {
      closeSubmitted();

      const num = res.detail.state.github?.issue?.number;
      if (isGiteeLink) {
        if (num) showToastKey("gitee.linkDoneNum", { num });
        else showToastKey("gitee.linkDone");
      } else {
        if (num) showToastKey("linkIssue.linkedNum", { num });
        else showToastKey("linkIssue.linked");
      }
    }
  };

  return (
    <ModalShell onClose={close} testId="link-issue-modal" hasExplicitTitle>
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
          <DialogTitle className="flex items-center gap-2">
            <span>{t(language, isGiteeLink ? "gitee.linkTitle" : "linkIssue.title")}</span>
          </DialogTitle>
          {!isGiteeLink && (
            <SegmentedControl
              size="sm"
              render={
                <RadioGroupPrimitive
                  className="flex items-center"
                  value={m.mode}
                  onValueChange={(next) => {
                    if (next === "create" || next === "link") {
                      setModal((prev) => (prev?.kind === "link_issue" ? { ...prev, mode: next } : prev));
                    }
                  }}
                />
              }
            >
              <SegmentedControlItem render={<RadioPrimitive.Root value="create" />}>
                <Icon icon={Plus} size={14} /> {t(language, "linkIssue.modeCreate")}
              </SegmentedControlItem>
              <SegmentedControlItem render={<RadioPrimitive.Root value="link" />}>
                <Icon icon={Link2} size={14} /> {t(language, "linkIssue.modeLink")}
              </SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {!isGiteeLink && m.mode === "create" ? (
          <Alert variant="info">
            <Icon icon={Info} size={14} />
            <AlertDescription>
              {t(language, "linkIssue.createDescPrefix")}
              <strong>{m.requirementId}</strong>
              {t(language, "linkIssue.createDescMiddle")}
              {githubStatus?.repo ? ` (${githubStatus.repo}) ` : " "}
              {t(language, "linkIssue.createDescSuffix")}
            </AlertDescription>
          </Alert>
        ) : (
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, isGiteeLink ? "gitee.linkRefLabel" : "linkIssue.refLabel")}
            </Label>
            <Input
              data-testid="link-issue-ref-input"
              autoFocus
              value={m.issueRef}
              placeholder={t(language, isGiteeLink ? "gitee.linkRefPlaceholder" : "linkIssue.refPlaceholder")}
              onChange={(e) =>
                setModal((prev) => (prev?.kind === "link_issue" ? { ...prev, issueRef: e.target.value } : prev))
              }
            />
          </div>
        )}
        {(isGiteeLink ? giteeStatus && !giteeStatus.authenticated : githubStatus && !githubStatus.ready) && (
          <Alert variant="warning">
            <Icon icon={AlertTriangle} size={14} />
            <AlertDescription>{remoteReason}</AlertDescription>
          </Alert>
        )}
        {runLocked && <RunLockNotice />}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="submit-link-issue-btn"
          disabled={busy || runLocked || remoteReady === false}
          onAction={submitLinkIssue}
        >
          {isGiteeLink
            ? t(language, "gitee.linkSubmit")
            : m.mode === "create"
              ? t(language, "linkIssue.submitCreate")
              : t(language, "linkIssue.submitLink")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}
