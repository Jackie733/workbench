import { useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  Bug,
  Check,
  ChevronDown,
  Ellipsis,
  FileText,
  History,
  PanelRightClose,
  PanelRightOpen,
  Zap,
} from "lucide-react";
import type { AgentRunRecord, BannerAction, RequirementDetail } from "../../../core/types.ts";
import { api, type ProjectInfoResponse } from "../../api.ts";

type RequirementDetailPayload = Awaited<ReturnType<typeof api.getRequirement>>;
type DeliveryPreviewPayload = Awaited<ReturnType<typeof api.getDelivery>>;
import {
  formatAgentActionLabel,
  formatAgentStatusLabel,
  formatPrStateLabel,
  t,
  translateRef,
  type UiLanguage,
} from "../../i18n.ts";
import {
  guardRequirementRunLock,
  handleBannerAction,
  notifyCascadeSyncResults,
  openHandoff,
  openRequirement,
  openRunConsole,
  runBusy,
  setRequirementTierAction,
} from "../../queries.ts";
import { completionLabel, formatDurationHuman, STAGE_META } from "../../state.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon, STAGE_ICONS } from "../Icon.tsx";
import { WorkspaceSandbox } from "../WorkspaceSandbox.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";
import { StageStepper, mapTone } from "../workspace/shared.tsx";

export type TimelineFilterMode = "all" | "dialogue";

export function CenterStageHeader({
  d,
  reqData,
  project,
  deliveryPreview,
  language,
  runningThis,
  activeAskRun,
  pendingAnnotationsCount,
  runs,
  timelineFilter,
  onTimelineFilterChange,
  filteredOtherActions,
  allStageActionIds,
  canRunModel,
  canMerge,
  canSyncPr,
  canApplySandbox,
  deliveryOptions,
  stageMenuLabel,
  isGiteeProject,
  isArchived,
  completionStatus,
  onRunBannerAction,
  onOpenDeliverModal,
  onSyncPrStatus,
  onApplySandboxChanges,
  onOpenRestoreDialog,
}: {
  d: RequirementDetail;
  reqData: RequirementDetailPayload;
  project: ProjectInfoResponse | undefined;
  deliveryPreview: DeliveryPreviewPayload | undefined;
  language: UiLanguage;
  runningThis: boolean;
  activeAskRun: boolean;
  pendingAnnotationsCount: number;
  runs: readonly AgentRunRecord[];
  timelineFilter: TimelineFilterMode;
  onTimelineFilterChange: (mode: TimelineFilterMode) => void;
  filteredOtherActions: readonly BannerAction[];
  allStageActionIds: Set<string>;
  canRunModel: boolean;
  canMerge: boolean;
  canSyncPr: boolean;
  canApplySandbox: boolean;
  deliveryOptions: boolean;
  stageMenuLabel: string;
  isGiteeProject: boolean;
  isArchived: boolean;
  completionStatus: string;
  onRunBannerAction: (action: BannerAction) => Promise<void> | void;
  onOpenDeliverModal: (preferPr?: boolean, explicitMode?: "local" | "pr" | "local_merge") => void;
  onSyncPrStatus: () => Promise<void>;
  onApplySandboxChanges: () => Promise<void>;
  onOpenRestoreDialog: () => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const busy = useUiStore((s) => s.busy);
  const drawerOpen = useUiStore((s) => s.drawerOpen);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const moreMenuOpen = useUiStore((s) => s.moreMenuOpen);
  const setMoreMenuOpen = useUiStore((s) => s.setMoreMenuOpen);
  const setModal = useUiStore((s) => s.setModal);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const startEditSpec = useDraftStore((s) => s.startEditSpec);
  const startEditDesign = useDraftStore((s) => s.startEditDesign);

  const moreMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuAnchorRef = useRef<HTMLSpanElement | null>(null);
  const [execOpen, setExecOpen] = useState(false);

  const { state: s, validity } = d;
  const stageMeta = STAGE_META[s.stage];
  const tier = s.tier ?? "standard";
  const hasFailedVerify = validity.coverage.items.some((item) => item.state === "failed");
  const derivedPill =
    s.stage === "planning" && s.designHash
      ? { label: t(language, "ws.derived.awaitingApproval"), tone: "warning" as const }
      : s.stage === "coding" && hasFailedVerify
        ? { label: t(language, "ws.derived.verifyFailed"), tone: "error" as const }
        : s.stage === "coding" && validity.manualCheckPending
          ? { label: t(language, "ws.derived.manualCheckPending"), tone: "warning" as const }
          : s.stage === "coding" && validity.acceptanceGate.ok
            ? { label: t(language, "ws.derived.readyAccept"), tone: "success" as const }
            : null;

  return (
    <header className="center-stage-header" data-testid="center-stage-header">
      <div className="center-stage-title-left">
        <span className="center-stage-id">{s.id}</span>
        <h1 className="center-stage-title ws-title" title={s.title}>
          {s.title}
        </h1>

        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                className="center-stage-pill-btn"
                data-testid="stage-progress-trigger"
                title={t(language, "center.stageProgressTitle")}
              />
            }
          >
            {s.kind === "bug" && (
              <Badge size="sm" className="ws-bug-badge" variant="error" data-testid="bug-kind-badge">
                <Icon icon={Bug} size={14} /> {t(language, "kind.bugBadge")}
              </Badge>
            )}
            <Badge size="sm" className="ws-stage-badge" variant={mapTone(stageMeta.tone)} data-testid="ws-stage-badge">
              <Icon icon={STAGE_ICONS[s.stage]} size={14} />
              <span>{stageMeta.labels[language]}</span>
            </Badge>
            {derivedPill && (
              <Badge size="sm" className="ws-derived-badge" variant={derivedPill.tone} data-testid="ws-derived-status-badge">
                {derivedPill.label}
              </Badge>
            )}
            {s.stage === "done" && (
              <Badge size="sm" variant={completionStatus === "complete" ? "success" : "warning"} data-testid="ws-completion-badge">
                {completionLabel(d.completion, language)}
              </Badge>
            )}
          </PopoverTrigger>
          <PopoverPopup align="start" sideOffset={6} className="w-auto max-w-none" viewportClassName="py-2 [--viewport-inline-padding:--spacing(2.5)]">
            <div className="flex flex-col gap-2 whitespace-nowrap">
              <div className="text-xs font-medium text-muted-foreground">{t(language, "center.stageProgressTitle")}</div>
              <StageStepper d={d} running={runningThis} />
            </div>
          </PopoverPopup>
        </Popover>
      </div>

      <div className="center-stage-header-right">
        {reqData.sandbox && (
          <WorkspaceSandbox
            key={`${activeProjectId}:${s.id}`}
            d={d}
            sandbox={reqData.sandbox}
            drift={reqData.sandboxDrift}
            running={runningThis}
          />
        )}

        <Popover open={execOpen} onOpenChange={setExecOpen}>
          <PopoverTrigger
            render={
              <Button
                size="sm"
                type="button"
                variant="ghost"
                className={`center-exec-trigger ${timelineFilter === "dialogue" ? "is-filtered" : ""}`}
                data-testid="exec-popover-btn"
              />
            }
          >
            <Icon icon={Activity} size={14} />
            <span>
              {runs.length > 0
                ? t(language, "center.execTrigger", { count: runs.length })
                : t(language, "center.execEmpty")}
            </span>
            <Icon icon={ChevronDown} size={14} />
          </PopoverTrigger>
          <PopoverPopup align="end" sideOffset={6} className="w-68" viewportClassName="py-1.5 [--viewport-inline-padding:--spacing(1.5)]" data-testid="exec-popover">
            <div className="exec-popover-section">
              <div className="exec-popover-label">{t(language, "center.viewFilterLabel")}</div>
              <button
                type="button"
                className="exec-popover-item"
                data-testid="timeline-filter-all"
                onClick={() => {
                  onTimelineFilterChange("all");
                  setExecOpen(false);
                }}
              >
                <span className="exec-popover-item-left">{t(language, "center.timelineAll")}</span>
                {timelineFilter === "all" && <Icon icon={Check} size={14} className="text-primary" />}
              </button>
              <button
                type="button"
                className="exec-popover-item"
                data-testid="timeline-filter-dialogue"
                onClick={() => {
                  onTimelineFilterChange("dialogue");
                  setExecOpen(false);
                }}
              >
                <span className="exec-popover-item-left">{t(language, "center.timelineDialogue")}</span>
                {timelineFilter === "dialogue" && <Icon icon={Check} size={14} className="text-primary" />}
              </button>
            </div>

            <div className="exec-popover-sep" />

            <div className="exec-popover-section">
              <div className="exec-popover-label">
                {t(language, "center.runsSectionLabel", { count: runs.length })}
              </div>
              {runs.length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">{t(language, "center.noRunsYet")}</div>
              ) : (
                <div className="max-h-48 overflow-y-auto flex flex-col gap-0.5">
                  {runs.map((run, idx) => {
                    const dotClass =
                      run.status === "running"
                        ? "running"
                        : run.status === "succeeded"
                          ? "ready"
                          : run.status === "failed"
                            ? "approval-pending"
                            : "";
                    const duration =
                      run.durationMs !== undefined && run.durationMs > 0
                        ? formatDurationHuman(run.durationMs)
                        : formatAgentStatusLabel(language, run.status);
                    return (
                      <button
                        key={run.id}
                        type="button"
                        className="exec-popover-item"
                        data-testid={`exec-run-jump-${run.id}`}
                        onClick={() => {
                          onTimelineFilterChange("all");
                          setExecOpen(false);
                          void openRunConsole(s.id, run.id);
                        }}
                      >
                        <span className="exec-popover-item-left">
                          <span className={`sb-dot ${dotClass}`} aria-hidden="true" />
                          <span className="font-mono text-xs text-muted-foreground">#{idx + 1}</span>
                          <span className="truncate">
                            {formatAgentActionLabel(language, run.action)} · {run.harness}
                          </span>
                        </span>
                        <span className="exec-popover-item-meta">{duration}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="exec-popover-sep" />

            <div className="exec-popover-section">
              <div className="exec-popover-label">{t(language, "center.deepViewsLabel")}</div>
              <button
                type="button"
                className="exec-popover-item"
                data-testid="exec-open-audit-btn"
                onClick={() => {
                  setWorkspaceTab("audit");
                  setDrawerOpen(true);
                  setExecOpen(false);
                }}
              >
                <span className="exec-popover-item-left">
                  <Icon icon={BarChart3} size={14} />
                  <span>{t(language, "center.openAudit")}</span>
                </span>
              </button>
              <button
                type="button"
                className="exec-popover-item"
                data-testid="exec-open-timeline-btn"
                onClick={() => {
                  setWorkspaceTab("timeline");
                  setDrawerOpen(true);
                  setExecOpen(false);
                }}
              >
                <span className="exec-popover-item-left">
                  <Icon icon={History} size={14} />
                  <span>{t(language, "center.openTimeline")}</span>
                </span>
              </button>
              <button
                type="button"
                className="exec-popover-item"
                data-testid="view-handoff-btn"
                onClick={() => {
                  setExecOpen(false);
                  void openHandoff(s.id);
                }}
              >
                <span className="exec-popover-item-left">
                  <Icon icon={FileText} size={14} />
                  <span>{t(language, "drawer.handoff")}</span>
                </span>
              </button>
            </div>
          </PopoverPopup>
        </Popover>

        <div className="more-wrap">
          <Menu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
            <span ref={moreMenuAnchorRef} className="inline-flex shrink-0" data-testid="more-menu-anchor">
              <MenuTrigger
                render={
                  <Button
                    ref={moreMenuButtonRef}
                    size="icon-sm"
                    variant="ghost"
                    type="button"
                    className="text-muted-foreground hover:text-foreground"
                    title={t(language, "ws.more")}
                    aria-label={t(language, "ws.more")}
                    data-testid="more-menu-btn"
                  >
                    <Icon icon={Ellipsis} size={14} />
                  </Button>
                }
              />
            </span>
            <MenuPopup
              align="end"
              anchor={moreMenuAnchorRef}
              className="min-w-44"
              data-testid="more-menu"
              finalFocus={moreMenuButtonRef}
              side="bottom"
              sideOffset={6}
            >
              {runningThis && (
                <div className="xs muted" data-testid="more-menu-lock-hint" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  {t(language, "ws.runLockMenuHint")}
                </div>
              )}
              {!runningThis && s.stage !== "done" && s.lastFeedback && canRunModel && (
                <div className="xs muted" data-testid="more-menu-last-feedback" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  <strong>{t(language, "ws.lastFeedback")}</strong>{" "}
                  <span className="whitespace-pre-wrap">{s.lastFeedback}</span>
                </div>
              )}
              {!runningThis && s.stage === "done" && (
                <div className="xs muted" data-testid="completion-details" style={{ padding: "6px 8px", maxWidth: 280 }}>
                  {completionLabel(d.completion, language)}
                  {d.completion?.reason ? ` · ${d.completion.reason}` : completionStatus === "unknown" ? ` · ${t(language, "ws.completionUnknownHint")}` : ""}
                </div>
              )}
              {!runningThis && (filteredOtherActions.length > 0 || deliveryOptions) && (
                <>
                  <MenuGroup>
                    <MenuGroupLabel>{stageMenuLabel}</MenuGroupLabel>
                    {filteredOtherActions.map((action) => {
                      const label = translateRef(language, action.labelKey, action.label, action.labelParams);
                      return (
                        <MenuItem
                          key={`${s.id}:${action.id}`}
                          nativeButton
                          disabled={busy || runningThis || Boolean(action.disabledReason)}
                          title={action.disabledReason ?? label}
                          onClick={() => void onRunBannerAction(action)}
                          render={<button type="button" data-testid={`action-${action.id}`} />}
                        >
                          {label}
                        </MenuItem>
                      );
                    })}
                    {canMerge && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => onOpenDeliverModal(false, "local_merge")}
                        render={<button type="button" data-testid="merge-local-btn" />}
                      >
                        {t(language, "ws.mergeLocalBtn")}
                      </MenuItem>
                    )}
                    {canSyncPr && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => void onSyncPrStatus()}
                        render={<button type="button" data-testid="sync-pr-btn" />}
                      >
                        {t(language, reqData.sandbox ? "ws.syncPrCleanup" : "ws.syncPr")}
                      </MenuItem>
                    )}
                    {canApplySandbox && (
                      <MenuItem
                        nativeButton
                        disabled={busy || runningThis}
                        onClick={() => void onApplySandboxChanges()}
                        render={<button type="button" data-testid="apply-sandbox-btn" />}
                      >
                        {t(language, deliveryPreview?.canCreatePr ? "ws.applySandboxLocal" : "ws.applySandbox")}
                      </MenuItem>
                    )}
                  </MenuGroup>
                  <MenuSeparator />
                </>
              )}
              {!isArchived && (
                <>
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    onClick={() => {
                      setWorkspaceTab("spec");
                      setDrawerOpen(true);
                      startEditSpec(
                        s.title,
                        d.specMarkdown,
                        s.criteria.map((c) => ({
                          id: c.id,
                          description: c.description,
                          required: c.required,
                          kind: c.kind,
                          command: c.command ?? "",
                          steps: c.steps ?? "",
                        })),
                      );
                    }}
                    render={<button type="button" data-testid="menu-edit-req-btn" />}
                  >
                    {t(language, "ws.menu.editReq")}
                  </MenuItem>
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    onClick={() => {
                      setWorkspaceTab("spec");
                      setDrawerOpen(true);
                      startEditDesign(d.designMarkdown);
                    }}
                    render={<button type="button" data-testid="menu-edit-design-btn" />}
                  >
                    {t(language, "ws.menu.editDesign")}
                  </MenuItem>
                </>
              )}
              <MenuItem
                nativeButton
                onClick={() => void openHandoff(s.id)}
                render={<button type="button" />}
              >
                {t(language, "ws.menu.handoff")}
              </MenuItem>
              {!reqData.sandbox &&
                project?.git?.isGitRepo &&
                s.stage !== "done" &&
                s.stage !== "cancelled" && (
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    onClick={async () => {
                      const requestProjectId = useUiStore.getState().activeProjectId;
                      if (guardRequirementRunLock(s.id)) return;
                      const out = await runBusy(() => api.createRequirementSandbox(s.id, undefined, requestProjectId));
                      if (out) {
                        showToastKey("ws.sandboxEnabledToast", {
                          id: s.id,
                          branch: out.sandbox.branch,
                        });
                      }
                    }}
                    render={<button type="button" data-testid="menu-enable-sandbox-btn" />}
                  >
                    {t(language, "ws.menu.enableSandbox")}
                  </MenuItem>
                )}
              {!isArchived && (!s.github?.issue ? (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    setModal({
                      kind: "link_issue",
                      requirementId: s.id,
                      provider: isGiteeProject ? "gitee" : "github",
                      mode: isGiteeProject ? "link" : "create",
                      issueRef: "",
                    });
                  }}
                  render={<button type="button" data-testid="menu-link-issue-btn" />}
                >
                  {t(language, isGiteeProject ? "ws.menu.linkGitee" : "ws.menu.linkIssue")}
                </MenuItem>
              ) : s.github.provider !== "gitee" ? (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={async () => {
                    const requestProjectId = useUiStore.getState().activeProjectId;
                    if (guardRequirementRunLock(s.id)) return;
                    const out = await runBusy(() => api.syncRequirementIssue(s.id, undefined, requestProjectId));
                    if (out) {
                      showToastKey("toast.gitHubSynced", { number: s.github!.issue!.number });
                    }
                  }}
                  render={<button type="button" data-testid="menu-sync-issue-btn" />}
                >
                  {t(language, "ws.menu.syncIssue", { number: s.github.issue.number })}
                </MenuItem>
              ) : null)}
              {s.stage === "planning" && !allStageActionIds.has("authorize_fast_track") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => void handleBannerAction(d, "fast_track")}
                  render={<button type="button" data-testid="menu-fast-track-btn" />}
                >
                  {t(language, "ws.menu.fastTrack")}
                </MenuItem>
              )}
              {s.stage === "coding" && !allStageActionIds.has("revise_plan") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => void handleBannerAction(d, "revise_plan")}
                  render={<button type="button" data-testid="menu-revise-plan-btn" />}
                >
                  {t(language, "ws.menu.revisePlan")}
                </MenuItem>
              )}
              {s.stage !== "done" && s.stage !== "cancelled" && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    disabled={runningThis}
                    nativeButton
                    variant="destructive"
                    onClick={() => setModal({ kind: "lifecycle", action: "cancel", reason: "" })}
                    render={<button type="button" data-testid="menu-cancel-btn" />}
                  >
                    {t(language, "ws.menu.cancel")}
                  </MenuItem>
                </>
              )}
              {!isArchived && (s.stage === "done" || s.stage === "cancelled") && !allStageActionIds.has("reopen") && (
                <MenuItem
                  disabled={runningThis}
                  nativeButton
                  onClick={() => {
                    setModal({
                      kind: "lifecycle",
                      action: "reopen",
                      reason: "",
                      preserveApproval: d.validity.approval.valid,
                    });
                  }}
                  render={<button type="button" data-testid="menu-reopen-btn" />}
                >
                  {t(language, "ws.menu.reopen")}
                </MenuItem>
              )}
              {isArchived && (
                <MenuItem
                  nativeButton
                  disabled={busy || runningThis}
                  onClick={onOpenRestoreDialog}
                  render={<button type="button" data-testid="menu-restore-btn" />}
                >
                  {t(language, "archive.restore")}
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem
                nativeButton
                onClick={() => {
                  setModal({
                    kind: "debug_info",
                    text: JSON.stringify(
                      {
                        projectRoot: project?.root,
                        projectId: project?.project?.projectId,
                        id: s.id,
                        revision: s.revision,
                        specHash: s.specHash,
                        designVersion: s.designVersion,
                        designHash: s.designHash,
                        baseline: s.baseline,
                      },
                      null,
                      2,
                    ),
                  });
                }}
                render={<button type="button" />}
              >
                {t(language, "ws.menu.debug")}
              </MenuItem>
              <MenuSeparator />
              {s.parentId && (
                <MenuItem nativeButton onClick={() => void openRequirement(s.parentId!)} render={<button type="button" data-testid="ws-parent-link" />}>
                  {t(language, "ws.parentLink", { id: s.parentId })}
                </MenuItem>
              )}
              {s.github?.issue && (
                <MenuItem render={<a href={s.github.issue.url} target="_blank" rel="noreferrer" data-testid="ws-github-issue-link" title={s.github.issue.title} />}>
                  Issue #{s.github.issue.number}
                </MenuItem>
              )}
              {s.github?.pr && (
                <MenuItem render={<a href={s.github.pr.url} target="_blank" rel="noreferrer" data-testid="ws-github-pr-link" title={s.github.pr.title} />}>
                  PR #{s.github.pr.number} · {formatPrStateLabel(language, s.github.pr.state)}
                </MenuItem>
              )}
              {!isArchived && (
                <MenuItem
                  nativeButton
                  disabled={busy || runningThis || s.stage === "done" || s.stage === "cancelled"}
                  onClick={() => void setRequirementTierAction(d, tier === "sota" ? "standard" : "sota")}
                  render={<button type="button" data-testid="ws-tier-badge" title={t(language, "tier.toggleTitle")} />}
                >
                  <Icon icon={Zap} size={14} /> {t(language, tier === "sota" ? "tier.sota" : "tier.standard")}
                </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        </div>

        <Button
          size={pendingAnnotationsCount > 0 ? "sm" : "icon-sm"}
          type="button"
          variant="ghost"
          className={`ws-drawer-toggle text-muted-foreground hover:text-foreground ${pendingAnnotationsCount > 0 ? "px-2 gap-1.5" : ""} ${drawerOpen ? "open" : ""}`}
          data-action="toggle-drawer"
          data-testid="toggle-drawer-btn"
          aria-expanded={drawerOpen}
          aria-label={t(language, drawerOpen ? "center.inspectorClose" : "center.inspectorOpen")}
          title={t(language, drawerOpen ? "center.inspectorClose" : "center.inspectorOpen")}
          onClick={() => setDrawerOpen(!drawerOpen)}
        >
          <span className="drawer-toggle-icon">
            <Icon icon={drawerOpen ? PanelRightClose : PanelRightOpen} size={14} />
            {(runningThis || activeAskRun) && (
              <span className="pulse-dot" aria-hidden="true" />
            )}
          </span>
          {pendingAnnotationsCount > 0 && (
            <span className="ws-drawer-annot-badge" data-testid="ws-drawer-annot-badge">
              {pendingAnnotationsCount}
            </span>
          )}
        </Button>
      </div>
    </header>
  );
}
