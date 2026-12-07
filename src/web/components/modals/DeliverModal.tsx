import { sandboxSyncKey, useUiStore } from "../../stores/uiStore.ts";
import { AlertTriangle, GitCommit, GitPullRequest, Info } from "lucide-react";
import { api } from "../../api.ts";
import {
  dispatchSyncBaseWithAgent,
  guardRequirementRunLock,
  runBusy,
  syncSandboxBaseAction,
  notifyCascadeSyncResults,
} from "../../queries.ts";
import { formatGitFileStatusLabel, resolveWarningParam, t } from "../../i18n.ts";
import { Icon } from "../Icon.tsx";
import { ModalShell, RunLockNotice } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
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

export function DeliverModal({ m, common }: { m: ModalVariant<"deliver">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, closeSubmitted, showToastKey, detail, runLocked, deliveryPreview, githubStatus, giteeStatus, isGiteeProject } = common;
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const isSyncing = useUiStore((s) =>
    detail ? Boolean(s.syncingSandboxes[sandboxSyncKey(s.activeProjectId, detail.state.id)]) : false,
  );
  if (!detail) return null;
  const candidates = deliveryPreview?.candidates ?? [];
  const selectedSet = new Set(m.selectedFiles);
  const sandboxActive = Boolean(deliveryPreview?.sandboxActive);
  const isGiteeDelivery = deliveryPreview?.remoteProvider === "gitee" || isGiteeProject;
  const prAvailable = Boolean(
    deliveryPreview?.canCreatePr || (isGiteeDelivery ? giteeStatus?.ready : githubStatus?.ready),
  );
  const effectiveMode: "local" | "pr" | "local_merge" = sandboxActive
    ? (m.deliveryMode === "local_merge" ? "local_merge" : m.deliveryMode === "pr" ? "pr" : m.createPr === false || !prAvailable ? "local_merge" : "pr")
    : m.createPr
      ? "pr"
      : "local";
  const createPr = effectiveMode === "pr";
  const isLocalMerge = effectiveMode === "local_merge";
  const canSubmitExistingCommits =
    (createPr || isLocalMerge) && candidates.length === 0 && (deliveryPreview?.aheadCommitsCount ?? 0) > 0;
  const prPlatformLabel = isGiteeDelivery ? "Gitee" : "GitHub";
  const wipCount = deliveryPreview?.wipCommitCount ?? 0;
  const treeMismatch = deliveryPreview?.treeMatchesAcceptance === false;
  const drift = deliveryPreview?.sandboxDrift ?? null;
  const showWipHint = sandboxActive && wipCount > 0;
  const showDriftHint = sandboxActive && Boolean(drift && (drift.behindCount > 0 || drift.conflictFiles.length > 0));
  // 本地合入且存在 WIP 检查点时，压缩提示已说明提交去向，不再重复「已有先行提交」。
  const showExistingCommitsHint = canSubmitExistingCommits && !(isLocalMerge && wipCount > 0);
  const showTopHints = treeMismatch || showWipHint || showDriftHint || showExistingCommitsHint;

  const toggleFile = (filePath: string) => {
    setModal((prev) => {
      if (prev?.kind !== "deliver") return prev;
      const next = new Set(prev.selectedFiles);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return { ...prev, selectedFiles: [...next] };
    });
  };
  const selectPreset = (mode: "accepted" | "all" | "none") => {
    const files =
      mode === "none"
        ? []
        : mode === "accepted"
          ? candidates.filter((c) => c.inAcceptedSnapshot).map((c) => c.path)
          : candidates.map((c) => c.path);
    setModal((prev) => (prev?.kind === "deliver" ? { ...prev, selectedFiles: files } : prev));
  };
  const submitDeliver = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(detail.state.id)) return;
    const msg = m.commitMessage.trim();
    if (isLocalMerge) {
      if (!msg) {
        showToastKey("deliver.needMessage", undefined, true);
        return;
      }
      const res = await runBusy(() =>
        api.mergeSandboxLocal(detail.state.id, {
          commitMessage: msg,
          expectedRevision: detail.state.revision,
          note: m.note.trim() || undefined,
        }, requestProjectId),
      );
      if (res) {
        closeSubmitted();

        showToastKey(
          res.restartRecommended
            ? "deliver.mergedLocalRestart"
            : res.webBundleRebuilt
              ? "deliver.mergedLocalBundle"
              : res.webReloaded
                ? "deliver.mergedLocalReload"
                : "deliver.mergedLocal",
          { hash: res.delivery.shortHash, count: res.delivery.files.length },
        );
        notifyCascadeSyncResults(res.cascadeResults);
      }
      return;
    }
    const files = m.selectedFiles.filter((f) => candidates.some((c) => c.path === f));
    if (files.length === 0 && !canSubmitExistingCommits) {
      showToastKey("deliver.needFiles", undefined, true);
      return;
    }
    if (files.length > 0 && !msg) {
      showToastKey("deliver.needMessage", undefined, true);
      return;
    }
    const res = await runBusy(() =>
      api.deliver(detail.state.id, {
        files,
        commitMessage: msg,
        expectedRevision: detail.state.revision,
        note: m.note.trim() || undefined,
        ...(createPr
          ? {
              createPr: true,
              branchName: m.branchName?.trim() || undefined,
              baseBranch: m.baseBranch?.trim() || undefined,
              prTitle: m.prTitle?.trim() || undefined,
              ...(m.forceWithLease || deliveryPreview?.remoteBranchDiverged ? { forceWithLease: m.forceWithLease ?? true } : {}),
            }
          : {}),
      }, requestProjectId),
    );
    if (res) {
      closeSubmitted();

      if (res.pr) {
        if (res.githubSyncWarning) {
          showToastKey(
            "deliver.prCreatedWarn",
            {
              num: res.pr.number,
              warning: resolveWarningParam(res.githubSyncWarning, res.githubSyncWarningRef),
            },
            true,
          );
        } else {
          showToastKey("deliver.prCreated", { num: res.pr.number });
        }
      } else {
        showToastKey(
          res.restartRecommended
            ? "deliver.committedRestart"
            : res.webBundleRebuilt
              ? "deliver.committedBundle"
              : res.webReloaded
                ? "deliver.committedReload"
                : "deliver.committed",
          { hash: res.delivery.shortHash, count: res.delivery.files.length },
        );
      }
    }
    // 部分交付失败后的预览核对由 API 按原项目作用域调度。
  };

  return (
    <ModalShell onClose={close} testId="deliver-modal" hasExplicitTitle>
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
          <DialogTitle className="flex items-center gap-2">
            <span>
              {isLocalMerge
                ? t(language, "deliver.titleLocalMerge")
                : createPr
                  ? t(language, "deliver.titlePrPlatform", { platform: prPlatformLabel })
                  : t(language, "deliver.titleLocal")}
            </span>
          </DialogTitle>
          {sandboxActive ? (
            <SegmentedControl
              size="sm"
              aria-label={t(language, "deliver.modeAria")}
              render={
                <RadioGroupPrimitive
                  className="flex items-center"
                  value={effectiveMode}
                  onValueChange={(next) => {
                    if (next === "local_merge") {
                      setModal((prev) =>
                        prev?.kind === "deliver" ? { ...prev, deliveryMode: "local_merge", createPr: false } : prev,
                      );
                    } else if (next === "pr" && prAvailable) {
                      setModal((prev) =>
                        prev?.kind === "deliver" ? { ...prev, deliveryMode: "pr", createPr: true } : prev,
                      );
                    }
                  }}
                />
              }
            >
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="local_merge" data-testid="deliver-mode-local-merge" />}
              >
                <Icon icon={GitCommit} size={14} /> {t(language, "deliver.modeLocalMerge")}
              </SegmentedControlItem>
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="pr" data-testid="deliver-mode-pr" disabled={!prAvailable} />}
              >
                <Icon icon={GitPullRequest} size={14} /> {t(language, "deliver.modePr")}
              </SegmentedControlItem>
            </SegmentedControl>
          ) : (
            <SegmentedControl
              size="sm"
              aria-label={t(language, "deliver.modeAria")}
              render={
                <RadioGroupPrimitive
                  className="flex items-center"
                  value={createPr ? "pr" : "local"}
                  onValueChange={(next) => {
                    if (next === "local") {
                      setModal((prev) => (prev?.kind === "deliver" ? { ...prev, createPr: false } : prev));
                    } else if (next === "pr" && prAvailable) {
                      setModal((prev) => (prev?.kind === "deliver" ? { ...prev, createPr: true } : prev));
                    }
                  }}
                />
              }
            >
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="local" data-testid="deliver-mode-local" />}
              >
                <Icon icon={GitCommit} size={14} /> {t(language, "deliver.modeLocal")}
              </SegmentedControlItem>
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="pr" data-testid="deliver-mode-pr" disabled={!prAvailable} />}
              >
                <Icon icon={GitPullRequest} size={14} /> {t(language, "deliver.modePr")}
              </SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>
        <DialogDescription>
          {t(language, "deliver.targetPrefix")}
          <strong>{detail.state.id}</strong>
          {t(language, "deliver.targetMiddle")}
          <code>{deliveryPreview?.branch ?? "HEAD"}</code>
          {deliveryPreview?.githubRepo ? t(language, "deliver.repo", { repo: deliveryPreview.githubRepo }) : ""}
          {!createPr && !isLocalMerge && t(language, "deliver.localNote")}
        </DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-3">
        {showTopHints && (
          <div className="space-y-1.5" data-testid="deliver-hints">
            {treeMismatch && (
              <Alert
                variant="error"
                className="rounded-lg px-3 py-2 text-xs"
                data-testid="deliver-tree-mismatch-warn"
              >
                <Icon icon={AlertTriangle} size={14} />
                <AlertDescription>
                  <span>{deliveryPreview?.treeMismatchReason || t(language, "deliver.treeMismatchWarn")}</span>
                </AlertDescription>
              </Alert>
            )}

            {showWipHint && (
              <div
                className="rounded-lg border border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
                data-testid="deliver-wip-squash-hint"
              >
                <div className="flex items-start gap-2 leading-relaxed">
                  <Icon icon={Info} size={14} className="mt-0.5 shrink-0 opacity-70" />
                  <span>{t(language, "deliver.wipSquashHint", { count: wipCount })}</span>
                </div>
              </div>
            )}

            {showDriftHint && drift && (
              <Alert
                variant={drift.conflictFiles.length > 0 ? "error" : "warning"}
                className="items-center rounded-lg px-3 py-2 text-xs"
                data-testid="deliver-drift-callout"
              >
                <Icon icon={AlertTriangle} size={14} />
                <AlertDescription className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <span className="min-w-0 flex-1">
                    {t(language, isLocalMerge ? "deliver.driftWarnLocalMerge" : "deliver.driftWarn", {
                      count: drift.behindCount,
                      conflict:
                        drift.conflictFiles.length > 0
                          ? t(language, "deliver.driftConflictSuffix", {
                              count: drift.conflictFiles.length,
                            })
                          : "",
                    })}
                  </span>
                  {drift.canAutoSync ? (
                    <AsyncButton
                      variant="default"
                      size="xs"
                      type="button"
                      data-testid="deliver-sync-base-btn"
                      disabled={isSyncing || runLocked}
                      loading={isSyncing}
                      onAction={() => syncSandboxBaseAction(detail.state.id, { projectId: activeProjectId })}
                    >
                      {t(language, "deliver.driftSyncBtn")}
                    </AsyncButton>
                  ) : (
                    <AsyncButton
                      variant="default"
                      size="xs"
                      type="button"
                      data-testid="deliver-resolve-conflict-btn"
                      disabled={isSyncing || runLocked}
                      loading={isSyncing}
                      onAction={async () => {
                        await dispatchSyncBaseWithAgent(detail, drift, { projectId: activeProjectId });
                        closeSubmitted();
                      }}
                    >
                      {t(language, "deliver.driftResolveBtn")}
                    </AsyncButton>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {showExistingCommitsHint && (
              <div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
                <div className="flex items-start gap-2 leading-relaxed">
                  <Icon icon={Info} size={14} className="mt-0.5 shrink-0 opacity-70" />
                  <span>
                    {t(language, "deliver.existingCommitsPrefix")}
                    <strong className="font-medium">{deliveryPreview?.aheadCommitsCount}</strong>
                    {t(
                      language,
                      isLocalMerge
                        ? "deliver.existingCommitsLocalMergeSuffix"
                        : "deliver.existingCommitsSuffix",
                    )}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {!isLocalMerge && (candidates.length > 0 || !canSubmitExistingCommits) && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-[13px]">
                {t(language, "deliver.selectFiles", {
                  selected: m.selectedFiles.length,
                  total: candidates.length,
                })}
              </strong>
              <div className="flex gap-1.5">
                {candidates.some((c) => c.inAcceptedSnapshot) && (
                  <Button variant="outline" size="xs" type="button" onClick={() => selectPreset("accepted")}>
                    {t(language, "deliver.selectAccepted")}
                  </Button>
                )}
                <Button variant="outline" size="xs" type="button" onClick={() => selectPreset("all")}>
                  {t(language, "deliver.selectAll")}
                </Button>
                <Button variant="outline" size="xs" type="button" onClick={() => selectPreset("none")}>
                  {t(language, "deliver.clear")}
                </Button>
              </div>
            </div>
            <ScrollArea
              className="h-auto max-h-48 rounded-lg border"
              viewportProps={{ className: "max-h-48" }}
              contentProps={{ className: "flex flex-col gap-1.5 p-2" }}
              overscrollContain
            >
              {candidates.length === 0 ? (
                <div className="muted xs">{t(language, "deliver.noChanges")}</div>
              ) : (
                candidates.map((c) => (
                  <Label
                    key={c.path}
                    className="flex cursor-pointer items-center gap-2 text-xs font-normal"
                  >
                    <Checkbox
                      data-testid={`deliver-file-${c.path}`}
                      checked={selectedSet.has(c.path)}
                      onCheckedChange={() => toggleFile(c.path)}
                    />
                    <code className="flex-1 truncate">
                      {c.path}
                    </code>
                    <Badge variant="secondary" size="sm" title={c.status} data-testid={`deliver-status-${c.path}`}>
                      {formatGitFileStatusLabel(language, c.status)}
                    </Badge>
                    {deliveryPreview && deliveryPreview.acceptedSnapshotFileCount > 0 && (
                      <Badge variant={c.inAcceptedSnapshot ? "success" : "warning"} size="sm">
                        {c.inAcceptedSnapshot
                          ? t(language, "deliver.acceptedBadge")
                          : t(language, "deliver.otherBadge")}
                      </Badge>
                    )}
                  </Label>
                ))
              )}
            </ScrollArea>
          </div>
        )}

        {(isLocalMerge || candidates.length > 0 || !canSubmitExistingCommits || (sandboxActive && createPr && wipCount > 0)) && (
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "deliver.commitLabel")}
            </Label>
            <Textarea
              rows={3}
              data-testid="deliver-commit-message"
              value={m.commitMessage}
              onChange={(e) =>
                setModal((prev) => (prev?.kind === "deliver" ? { ...prev, commitMessage: e.target.value } : prev))
              }
            />
          </div>
        )}

        {createPr && (
          <div className="space-y-2 border-t pt-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "deliver.branchLabel")}
                </Label>
                <Input
                  data-testid="deliver-pr-branch"
                  readOnly={sandboxActive}
                  value={m.branchName ?? deliveryPreview?.suggestedBranch ?? ""}
                  onChange={(e) =>
                    setModal((prev) => (prev?.kind === "deliver" ? { ...prev, branchName: e.target.value } : prev))
                  }
                />
              </div>
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "deliver.baseLabel")}
                </Label>
                <Input
                  data-testid="deliver-pr-base"
                  value={m.baseBranch ?? deliveryPreview?.baseBranch ?? "main"}
                  onChange={(e) =>
                    setModal((prev) => (prev?.kind === "deliver" ? { ...prev, baseBranch: e.target.value } : prev))
                  }
                />
              </div>
            </div>
            {!sandboxActive &&
              (deliveryPreview?.aheadCommitsCount ?? 0) >= 20 &&
              (m.baseBranch ?? deliveryPreview?.baseBranch) === deliveryPreview?.baseBranch && (
                <Alert variant="warning" className="rounded-lg px-3 py-2 text-xs" data-testid="deliver-large-ahead-warn">
                  <Icon icon={AlertTriangle} size={14} />
                  <AlertDescription>
                    {t(language, "deliver.largeAheadWarn", {
                      count: deliveryPreview!.aheadCommitsCount,
                      base: deliveryPreview!.baseBranch ?? "main",
                    })}
                  </AlertDescription>
                </Alert>
              )}
            <div>
              <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                {t(language, "deliver.prTitleLabelPlatform", { platform: prPlatformLabel })}
              </Label>
              <Input
                data-testid="deliver-pr-title"
                value={m.prTitle ?? `${detail.state.id}: ${detail.state.title}`}
                onChange={(e) =>
                  setModal((prev) => (prev?.kind === "deliver" ? { ...prev, prTitle: e.target.value } : prev))
                }
              />
            </div>
            {detail.state.github?.issue && (
              <div className="xs muted">
                {t(language, "deliver.prBodyNotePrefix")}
                <code>Closes #{detail.state.github.issue.number}</code>
                {t(language, isGiteeDelivery ? "deliver.prBodyNoteSuffixGitee" : "deliver.prBodyNoteSuffix")}
              </div>
            )}
            {(sandboxActive || deliveryPreview?.remoteBranchExists || deliveryPreview?.remoteBranchDiverged) && (
              <div>
                <Label className="flex items-center gap-2 text-xs font-normal">
                  <Checkbox
                    data-testid="deliver-force-lease"
                    checked={m.forceWithLease ?? Boolean(deliveryPreview?.remoteBranchDiverged)}
                    onCheckedChange={(checked) =>
                      setModal((prev) =>
                        prev?.kind === "deliver" ? { ...prev, forceWithLease: Boolean(checked) } : prev,
                      )
                    }
                  />
                  <span>{t(language, "deliver.forceWithLeaseLabel")}</span>
                </Label>
                {deliveryPreview?.remoteBranchDiverged && (
                  <div className="xs muted ps-5.5 mt-0.5">
                    {t(language, "deliver.forceWithLeaseWarn")}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div>
          <Label className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "deliver.noteLabel")}
          </Label>
          <Input
            data-testid="deliver-note"
            value={m.note}
            placeholder={t(language, "deliver.notePlaceholder")}
            onChange={(e) =>
              setModal((prev) => (prev?.kind === "deliver" ? { ...prev, note: e.target.value } : prev))
            }
          />
        </div>
        {runLocked && <RunLockNotice />}
      </DialogPanel>

      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="submit-deliver-btn"
          disabled={busy || isSyncing || runLocked || treeMismatch || (!isLocalMerge && !canSubmitExistingCommits && m.selectedFiles.length === 0)}
          onAction={submitDeliver}
        >
          {isLocalMerge
            ? t(language, "deliver.submitLocalMerge")
            : createPr
              ? t(language, "deliver.submitPrPlatform", { platform: prPlatformLabel })
              : t(language, "deliver.submitLocal")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}
