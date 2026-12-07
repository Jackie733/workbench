import { useUiStore } from "../../stores/uiStore.ts";
import { AlertTriangle, Trash2 } from "lucide-react";
import type { Track } from "../../../core/types.ts";
import { api } from "../../api.ts";
import {
  guardRequirementRunLock,
  runBusy,
  submitAcceptance,
  submitAcceptOverride,
  submitLifecycle,
  submitParentComplete,
  submitRevisePlan,
} from "../../queries.ts";
import { t } from "../../i18n.ts";
import { Icon } from "../Icon.tsx";
import { ModalShell, RunLockNotice } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Radio, RadioGroup } from "../ui/radio-group.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Textarea } from "../ui/textarea.tsx";
import type { ModalCommonProps, ModalVariant } from "./shared.ts";

export function AcceptModal({ m, common }: { m: ModalVariant<"accept"> | ModalVariant<"accept_override">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, detail, runLocked } = common;
  const ordinary = m.kind === "accept";
  const isBlock = !ordinary && m.verdict === "block";
  const requiresReason = isBlock || (!ordinary && m.verdict === "stale");
  const title = ordinary ? t(language, "accept.exitAccept") : isBlock
    ? t(language, "acceptOverride.titleBlock")
    : m.verdict === "concern"
      ? t(language, "acceptOverride.titleConcern")
      : t(language, "acceptOverride.titleStale");
  return (
    <ModalShell onClose={close} testId={ordinary ? "accept-modal" : "accept-override-modal"} hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {!ordinary && <Icon icon={AlertTriangle} size={20} />}
          <span>{title}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {runLocked && <RunLockNotice />}
        {detail && (
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/35 px-3 py-2 text-xs text-muted-foreground tabular-nums"
            data-testid="accept-modal-recap"
          >
            <span className="font-mono font-medium text-foreground">{detail.state.id}</span>
            <span>·</span>
            <span>
              {t(language, "accept.coverageLine", {
                passed: detail.validity.coverage.requiredPassed,
                total: detail.validity.coverage.requiredTotal,
              })}
            </span>
            {detail.state.reviewReport && (
              <>
                <span>·</span>
                <span>
                  {detail.validity.reviewValidity.effectiveState === "current"
                    ? detail.state.reviewReport.verdict === "pass"
                      ? t(language, "accept.reviewPassed")
                      : detail.state.reviewReport.verdict === "block"
                        ? t(language, "accept.reviewBlock")
                        : t(language, "accept.reviewConcern")
                    : t(language, "accept.reviewStale")}
                </span>
              </>
            )}
          </div>
        )}
        {!ordinary && <Alert variant={requiresReason ? "error" : "warning"}>
          <Icon icon={AlertTriangle} size={14} />
          <AlertDescription className="space-y-1.5">
            <div>
              <strong>{t(language, "acceptOverride.summary")}</strong>
              {m.summary}
            </div>
            {m.acceptedRisks.length > 0 && (
              <ul className="m-0 list-disc pl-4">
                {m.acceptedRisks.slice(0, 8).map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
          </AlertDescription>
        </Alert>}
        <div>
          <Label htmlFor="acceptance-note" className="mb-1 block text-xs text-muted-foreground font-normal">
            {ordinary ? t(language, "accept.note") : requiresReason ? t(language, "acceptOverride.reasonBlockLabel") : t(language, "acceptOverride.reasonConcernLabel")}
          </Label>
          <Textarea
            id="acceptance-note"
            data-testid={ordinary ? "accept-summary-note" : "accept-override-reason"}
            autoFocus
            value={m.reason}
            placeholder={
              ordinary ? undefined : requiresReason
                ? t(language, "acceptOverride.reasonBlockPlaceholder")
                : t(language, "acceptOverride.reasonConcernPlaceholder")
            }
            onChange={(e) =>
              setModal((prev) => (prev?.kind === m.kind ? { ...prev, reason: e.target.value } : prev))
            }
          />
        </div>
        <Label className="flex items-center gap-2 text-[13px] font-normal">
          <Checkbox
            data-testid={ordinary ? "accept-and-deliver-checkbox" : "accept-override-open-deliver"}
            checked={Boolean(m.openDeliverAfter)}
            onCheckedChange={(checked) =>
              setModal((prev) =>
                prev?.kind === m.kind ? { ...prev, openDeliverAfter: Boolean(checked) } : prev,
              )
            }
          />
          <span>{t(language, "accept.openDeliverAfter")}</span>
        </Label>
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, ordinary ? "common.cancel" : "acceptOverride.back")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid={ordinary ? "acceptance-exit-accept-btn" : "confirm-accept-override-btn"}
          disabled={busy || runLocked || (requiresReason && !m.reason.trim())}
          onAction={() =>
            detail && ordinary ? submitAcceptance(detail, m) : detail && !ordinary
              ? submitAcceptOverride(detail, m.verdict, m.reason, m.acceptedRisks, {
                  openDeliverAfter: Boolean(m.openDeliverAfter),
                })
              : undefined
          }
        >
          {t(language, ordinary ? "accept.exitAccept" : "acceptOverride.confirm")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function ParentCompleteModal({ m, common }: { m: ModalVariant<"parent_complete">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, detail, runLocked } = common;
  const aggregate = detail?.parentAggregate;
  const hasCommandCriteria = Boolean(detail?.state.criteria.some((criterion) => Boolean(criterion.command)));
  return (
    <ModalShell onClose={close} testId="parent-complete-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "parentComplete.title")}</span>
        </DialogTitle>
        <DialogDescription>{t(language, "parentComplete.desc")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {runLocked && <RunLockNotice />}
        {detail && (
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/35 px-3 py-2 text-xs text-muted-foreground tabular-nums"
            data-testid="parent-complete-recap"
          >
            <span className="font-mono font-medium text-foreground">{detail.state.id}</span>
            <span>·</span>
            <span>
              {t(language, "parentComplete.recap", {
                completed: aggregate?.completedCount ?? 0,
                cancelled: aggregate?.cancelledCount ?? 0,
              })}
            </span>
          </div>
        )}
        <div>
          <Label htmlFor="parent-complete-note" className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "parentComplete.noteLabel")}
          </Label>
          <Textarea
            id="parent-complete-note"
            data-testid="parent-complete-note"
            value={m.note}
            placeholder={t(language, "parentComplete.notePlaceholder")}
            onChange={(e) =>
              setModal((prev) => (prev?.kind === "parent_complete" ? { ...prev, note: e.target.value } : prev))
            }
          />
        </div>
        {hasCommandCriteria && (
          <Label className="flex items-start gap-2 text-[13px] font-normal">
            <Checkbox
              data-testid="parent-complete-run-verify"
              checked={m.runVerification}
              onCheckedChange={(checked) =>
                setModal((prev) =>
                  prev?.kind === "parent_complete" ? { ...prev, runVerification: Boolean(checked) } : prev,
                )
              }
            />
            <span>
              <span className="block">{t(language, "parentComplete.runVerify")}</span>
              <span className="muted xs mt-0.5 block font-normal">
                {t(language, "parentComplete.verifyHint")}
              </span>
            </span>
          </Label>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="confirm-parent-complete-btn"
          disabled={busy || runLocked}
          onAction={() =>
            detail
              ? submitParentComplete(detail, m.note, { runVerification: m.runVerification })
              : undefined
          }
        >
          {t(language, "parentComplete.confirm")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function RevisePlanModal({ m, common }: { m: ModalVariant<"revise_plan">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, detail, runLocked } = common;
  return (
    <ModalShell onClose={close} testId="revise-plan-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "revisePlan.title")}</span>
        </DialogTitle>
        <DialogDescription>{t(language, "revisePlan.desc")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {runLocked && <RunLockNotice />}
        <Textarea
          id="revise-plan-reason"
          data-testid="revise-plan-reason"
          autoFocus
          value={m.reason}
          placeholder={t(language, "revisePlan.placeholder")}
          onChange={(e) =>
            setModal((prev) => (prev?.kind === "revise_plan" ? { ...prev, reason: e.target.value } : prev))
          }
        />
        <Label className="flex items-center gap-2 text-[13px] font-normal">
          <Checkbox
            checked={m.dispatchAgent}
            onCheckedChange={(checked) =>
              setModal((prev) =>
                prev?.kind === "revise_plan" ? { ...prev, dispatchAgent: Boolean(checked) } : prev,
              )
            }
          />
          <span>{t(language, "revisePlan.dispatchLabel")}</span>
        </Label>
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="confirm-revise-plan-btn"
          disabled={busy || runLocked || !m.reason.trim()}
          onAction={() => (detail ? submitRevisePlan(detail, m.reason, m.dispatchAgent) : undefined)}
        >
          {t(language, "revisePlan.confirm")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function LifecycleModal({ m, common }: { m: ModalVariant<"lifecycle">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, detail, runLocked } = common;
  const title =
    m.action === "cancel"
      ? t(language, "lifecycle.cancelTitle")
      : t(language, "lifecycle.reopenTitle");
  const canPreserveApproval = m.action === "reopen" && Boolean(detail?.validity.approval.valid);
  const keepApproval = canPreserveApproval ? m.preserveApproval !== false : false;
  return (
    <ModalShell onClose={close} hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{title}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        {runLocked && <RunLockNotice />}
        {canPreserveApproval && (
          <RadioGroup
            className="gap-2"
            value={keepApproval ? "keep" : "reset"}
            onValueChange={(next) =>
              setModal((prev) =>
                prev?.kind === "lifecycle" ? { ...prev, preserveApproval: next === "keep" } : prev,
              )
            }
          >
            <Label
              className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-3 has-data-checked:border-primary/48 has-data-checked:bg-accent/50"
              data-testid="reopen-keep-approval-option"
            >
              <Radio className="mt-0.5" value="keep" />
              <div>
                <div className="text-[13px] font-semibold">{t(language, "lifecycle.reopenKeepApprovalTitle")}</div>
                <div className="muted xs mt-0.5 font-normal">
                  {t(language, "lifecycle.reopenKeepApprovalDesc")}
                </div>
              </div>
            </Label>
            <Label
              className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-3 has-data-checked:border-primary/48 has-data-checked:bg-accent/50"
              data-testid="reopen-reset-draft-option"
            >
              <Radio className="mt-0.5" value="reset" />
              <div>
                <div className="text-[13px] font-semibold">{t(language, "lifecycle.reopenResetDraftTitle")}</div>
                <div className="muted xs mt-0.5 font-normal">
                  {t(language, "lifecycle.reopenResetDraftDesc")}
                </div>
              </div>
            </Label>
          </RadioGroup>
        )}
        <Textarea
          id="lifecycle-reason"
          autoFocus
          value={m.reason}
          placeholder={t(language, "lifecycle.reasonPlaceholder")}
          onChange={(e) =>
            setModal((prev) => (prev?.kind === "lifecycle" ? { ...prev, reason: e.target.value } : prev))
          }
        />
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="lifecycle-confirm-btn"
          disabled={busy || runLocked}
          onAction={() =>
            detail ? submitLifecycle(detail, m.action, m.reason, { preserveApproval: keepApproval }) : undefined
          }
        >
          {t(language, "common.confirm")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

export function SpawnChildrenModal({ m, common }: { m: ModalVariant<"spawn_children">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, closeSubmitted, showToastKey, runLocked } = common;
  const validItems = m.items.filter((it) => it.title.trim().length > 0);
  const submitSpawn = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(m.parentId)) return;
    if (validItems.length === 0) {
      showToastKey("spawn.emptyError", undefined, true);
      return;
    }
    const res = await runBusy(() =>
      api.spawnSubRequirements(m.parentId, {
        items: validItems.map((it) => ({ title: it.title.trim(), goal: it.goal.trim() || it.title.trim() })),
        track: m.track,
      }, requestProjectId),
    );
    if (res) {
      closeSubmitted();
      showToastKey("spawn.createdToast", { count: res.created.length });
    }
  };
  return (
    <ModalShell onClose={close} wide testId="spawn-children-modal" hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "spawn.title")}</span>
        </DialogTitle>
        <DialogDescription>{t(language, "spawn.desc")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px]">
            <span className="muted xs">{t(language, "spawn.trackLabel")}</span>
            <SimpleSelect
              size="sm"
              data-testid="spawn-track-select"
              value={m.track}
              onValueChange={(next) =>
                setModal((prev) =>
                  prev?.kind === "spawn_children" ? { ...prev, track: next as Track } : prev,
                )
              }
              options={[
                { value: "plan_first", label: t(language, "spawn.trackPlan") },
                { value: "fast_track", label: t(language, "spawn.trackFast") },
              ]}
            />
          </div>
          <Button
            variant="outline"
            size="xs"
            type="button"
            data-testid="spawn-add-item-btn"
            onClick={() =>
              setModal((prev) =>
                prev?.kind === "spawn_children"
                  ? { ...prev, items: [...prev.items, { title: "", goal: "" }] }
                  : prev,
              )
            }
          >
            {t(language, "spawn.addItem")}
          </Button>
        </div>
        <ScrollArea
          className="h-auto max-h-80"
          viewportProps={{ className: "max-h-80" }}
          contentProps={{ className: "flex flex-col gap-2" }}
          overscrollContain
        >
          {m.items.map((item, idx) => (
            <div
              key={idx}
              className="flex flex-col gap-1.5 rounded-lg border p-2"
            >
              <div className="flex items-center gap-1.5">
                <Input
                  data-testid={`spawn-item-title-${idx}`}
                  value={item.title}
                  placeholder={t(language, "spawn.itemTitlePlaceholder")}
                  onChange={(e) =>
                    setModal((prev) => {
                      if (prev?.kind !== "spawn_children") return prev;
                      const next = [...prev.items];
                      next[idx] = { ...next[idx]!, title: e.target.value };
                      return { ...prev, items: next };
                    })
                  }
                />
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  aria-label={t(language, "common.delete")}
                  onClick={() =>
                    setModal((prev) =>
                      prev?.kind === "spawn_children"
                        ? { ...prev, items: prev.items.filter((_, i) => i !== idx) }
                        : prev,
                    )
                  }
                >
                  <Icon icon={Trash2} size={14} />
                </Button>
              </div>
              <Textarea
                rows={2}
                data-testid={`spawn-item-goal-${idx}`}
                value={item.goal}
                placeholder={t(language, "spawn.itemGoalPlaceholder")}
                onChange={(e) =>
                  setModal((prev) => {
                    if (prev?.kind !== "spawn_children") return prev;
                    const next = [...prev.items];
                    next[idx] = { ...next[idx]!, goal: e.target.value };
                    return { ...prev, items: next };
                  })
                }
              />
            </div>
          ))}
        </ScrollArea>
        {runLocked && <RunLockNotice />}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="spawn-submit-btn"
          disabled={busy || runLocked || validItems.length === 0}
          onAction={submitSpawn}
        >
          {t(language, "spawn.submit", { count: validItems.length })}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}
