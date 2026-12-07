import { refreshQueries } from "../queries/updates.ts";
import { AlertTriangle, GitBranch, XCircle } from "lucide-react";
import type { SandboxRecord } from "../../core/sandbox.ts";
import type { RequirementDetail, SandboxDriftInfo } from "../../core/types.ts";
import { api, type ProjectSandboxesResponse } from "../api.ts";
import { t } from "../i18n.ts";
import {
  dispatchSyncBaseWithAgent,
  guardRequirementRunLock,
  openRequirement,
  queryClient,
  queryKeys,
  runBusy,
  syncSandboxBaseAction,
} from "../queries.ts";
import { completionLabel } from "../state.ts";
import { sandboxSyncKey, useUiStore } from "../stores/uiStore.ts";
import { CALLOUT_TONE_ICONS, Icon } from "./Icon.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverDescription, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover.tsx";

export function WorkspaceSandbox({
  d,
  sandbox,
  drift,
  running,
  canApplySandbox = false,
  applyLabel,
  onApplySandboxChanges,
}: {
  d: RequirementDetail;
  sandbox: SandboxRecord;
  drift?: SandboxDriftInfo | null;
  running: boolean;
  canApplySandbox?: boolean;
  applyLabel?: string;
  onApplySandboxChanges?: () => Promise<void>;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const busy = useUiStore((s) => s.busy);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const { id, stage, designHash } = d.state;
  const isSyncing = useUiStore((s) => Boolean(s.syncingSandboxes[sandboxSyncKey(s.activeProjectId, id)]));
  const cancelled = stage === "cancelled";
  const wrappingUp = stage === "done" && d.completion?.status === "pending_wrapup";
  const setupFailed = sandbox.setupStatus === "failed";
  const activeDrift = !cancelled && !wrappingUp && drift && (
    drift.behindCount > 0 || drift.conflictFiles.length > 0 || Boolean(drift.siblingConflicts?.length)
  ) ? drift : null;
  const hasTrueConflict = Boolean(activeDrift?.conflictFiles.length);
  const siblingList = activeDrift?.siblingConflicts ?? [];
  const hasSiblingTrueConflict = siblingList.some((sibling) => sibling.conflictFiles.length > 0);
  const isAutoMergeable = !hasTrueConflict && activeDrift?.driftStatus === "auto_mergeable";
  const canAgentResolve = hasTrueConflict && (
    stage === "coding" || stage === "done" || (stage === "planning" && designHash !== "")
  );
  const disabled = busy || running || isSyncing;
  const syncDisabled = running || isSyncing;
  const separator = language === "en" ? ", " : "、";
  const sandboxLabel = t(language, "ws.sandboxStatus.label");
  const danger = setupFailed || hasTrueConflict || hasSiblingTrueConflict;
  const warning = cancelled || wrappingUp || Boolean(activeDrift);
  const statusLabel = setupFailed
    ? t(language, "ws.sandboxStatus.setupFailed")
    : hasTrueConflict || hasSiblingTrueConflict
      ? t(language, "ws.sandboxStatus.conflict")
      : cancelled
        ? t(language, "ws.sandboxStatus.retained")
        : wrappingUp
          ? completionLabel(d.completion, language)
          : activeDrift && activeDrift.behindCount > 0
            ? t(language, "ws.sandboxStatus.behind", { count: activeDrift.behindCount })
            : activeDrift
              ? t(language, "ws.sandboxStatus.overlap")
              : sandboxLabel;

  async function handleSetup(action: "retry" | "ignore") {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(id)) return;
    const res = await runBusy(() => api.retryOrIgnoreSandboxSetup(id, action, requestProjectId));
    if (res) {
      showToastKey(action === "retry" ? "sandbox.setupFailed.retriedToast" : "sandbox.setupFailed.ignoredToast");
    }
  }

  async function discardSandbox() {
    const requestProjectId = useUiStore.getState().activeProjectId;
    if (guardRequirementRunLock(id)) return;
    const res = await runBusy(() => api.discardSandbox(id, requestProjectId));
    if (res) {
      showToastKey("ws.discardSandboxDone");
    }
  }

  return (
    <Popover>
      <PopoverTrigger
        data-testid="sandbox-status-btn"
        title={statusLabel}
        aria-label={statusLabel === sandboxLabel ? sandboxLabel : `${sandboxLabel}: ${statusLabel}`}
        render={
          <Button
            size="sm"
            variant={danger || warning ? "outline" : "ghost"}
            type="button"
            className={`ws-sandbox-trigger${danger ? " is-danger" : warning ? " is-warning" : " text-muted-foreground hover:text-foreground"}`}
          />
        }
      >
        <Icon icon={danger ? XCircle : warning ? AlertTriangle : GitBranch} size={14} />
        <span className="truncate">{statusLabel}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" className="ws-popup-content w-96 max-w-(--available-width)">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle>{sandboxLabel}</PopoverTitle>
          <AsyncButton
            size="xs"
            type="button"
            variant="ghost"
            data-testid="refresh-sandboxes-remote-btn"
            disabled={disabled}
            onAction={async () => {
              const fresh = await runBusy(() => api.getProjectSandboxes(activeProjectId, true));
              if (fresh) {
                queryClient.setQueryData<ProjectSandboxesResponse>(
                  queryKeys.projectSandboxes(activeProjectId),
                  fresh,
                );
                refreshQueries({ projectId: activeProjectId, requirementIds: [id], areas: ["requirement"] }, true);
              }
            }}
          >
            {t(language, "ws.sandboxRefresh")}
          </AsyncButton>
        </div>
        {!activeDrift && !cancelled && (
          <PopoverDescription className="mt-1 wrap-anywhere">
            {t(language, "ws.sandboxTitle", { branch: sandbox.branch })}
          </PopoverDescription>
        )}
        {setupFailed && (
          <section className="mt-3" data-testid="sandbox-setup-failed-banner">
            <strong>{t(language, "sandbox.setupFailed.title")}</strong>
            {sandbox.setupError && (
              <p className="mt-1 wrap-anywhere text-muted-foreground">{sandbox.setupError}</p>
            )}
            <div className="ws-popup-actions">
              <AsyncButton
                size="xs"
                type="button"
                data-testid="sandbox-setup-retry-btn"
                disabled={disabled}
                onAction={() => handleSetup("retry")}
              >
                {t(language, "sandbox.setupFailed.retryBtn")}
              </AsyncButton>
              <AsyncButton
                size="xs"
                variant="outline"
                type="button"
                data-testid="sandbox-setup-ignore-btn"
                disabled={disabled}
                onAction={() => handleSetup("ignore")}
              >
                {t(language, "sandbox.setupFailed.ignoreBtn")}
              </AsyncButton>
            </div>
          </section>
        )}
        {activeDrift && (
          <section className="mt-3" data-testid="sandbox-drift-callout">
            <div className="flex flex-wrap items-center gap-1.5">
              <strong className="wrap-anywhere">
                {activeDrift.behindCount > 0
                  ? t(language, "ws.sandboxDrift.title", { branch: activeDrift.branch, count: activeDrift.behindCount })
                  : t(language, "ws.sandboxDrift.radarOnlyTitle", { branch: activeDrift.branch })}
              </strong>
              {hasTrueConflict && (
                <Badge variant="error">
                  <Icon icon={AlertTriangle} size={14} />
                  {t(language, "ws.sandboxDrift.conflictBadge", { count: activeDrift.conflictFiles.length })}
                </Badge>
              )}
              {isAutoMergeable && (
                <Badge variant="info">
                  <Icon icon={CALLOUT_TONE_ICONS.info} size={14} />
                  {t(language, "ws.sandboxDrift.autoMergeBadge", { count: activeDrift.overlapFiles.length })}
                </Badge>
              )}
            </div>
            {hasTrueConflict ? (
              <p className="mt-1 wrap-anywhere">
                {t(language, "ws.sandboxDrift.conflictDetail", { files: activeDrift.conflictFiles.join(separator) })}
              </p>
            ) : isAutoMergeable ? (
              <p className="mt-1 wrap-anywhere text-muted-foreground">
                {t(language, "ws.sandboxDrift.autoMergeDetail", { files: activeDrift.overlapFiles.join(separator) })}
              </p>
            ) : activeDrift.behindCount > 0 ? (
              <p className="mt-1 text-muted-foreground">{t(language, "ws.sandboxDrift.safeDetail")}</p>
            ) : null}
            {siblingList.length > 0 && (
              <div className="mt-2" data-testid="sibling-conflict-radar">
                <strong className={`flex items-center gap-1 ${hasSiblingTrueConflict ? "danger-text" : "muted"}`}>
                  <Icon icon={hasSiblingTrueConflict ? AlertTriangle : CALLOUT_TONE_ICONS.info} size={14} />
                  {t(language, "ws.sandboxDrift.siblingTitle")}
                </strong>
                <ul className="mt-1 grid gap-1">
                  {siblingList.map((sibling) => {
                    const hasConflict = sibling.conflictFiles.length > 0;
                    const files = hasConflict ? sibling.conflictFiles : sibling.overlapFiles;
                    return (
                      <li key={sibling.requirementId}>
                        <Badge
                          className="h-auto max-w-full whitespace-normal text-left sm:h-auto"
                          render={<button type="button" onClick={() => void openRequirement(sibling.requirementId)} />}
                          variant={hasConflict ? "error" : "secondary"}
                        >
                          <span className="wrap-anywhere">
                            {t(language, hasConflict ? "ws.sandboxDrift.siblingConflict" : "ws.sandboxDrift.siblingAuto", {
                              id: sibling.requirementId,
                              files: files.join(separator),
                            })}
                          </span>
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {hasTrueConflict && !canAgentResolve && (
              <p className="mt-1 text-muted-foreground">{t(language, "ws.sandboxDrift.needDesignFirst")}</p>
            )}
            {(activeDrift.canAutoSync || canAgentResolve) && (
              <div className="ws-popup-actions">
                {activeDrift.canAutoSync && (
                  <AsyncButton
                    size="xs"
                    type="button"
                    data-testid="sync-sandbox-base-btn"
                    disabled={syncDisabled}
                    loading={isSyncing}
                    onAction={() => syncSandboxBaseAction(id, { projectId: activeProjectId })}
                  >
                    {t(language, isAutoMergeable ? "ws.sandboxDrift.syncAutoMerge" : "ws.sandboxDrift.sync")}
                  </AsyncButton>
                )}
                {canAgentResolve && (
                  <AsyncButton
                    size="xs"
                    type="button"
                    data-testid="agent-sync-sandbox-btn"
                    disabled={syncDisabled}
                    loading={isSyncing}
                    onAction={() => dispatchSyncBaseWithAgent(d, activeDrift, { projectId: activeProjectId })}
                  >
                    {t(language, stage === "planning"
                      ? "ws.sandboxDrift.approveAndSyncWithAgent"
                      : "ws.sandboxDrift.syncWithAgent")}
                  </AsyncButton>
                )}
              </div>
            )}
          </section>
        )}
        {cancelled && (
          <section className="mt-3" data-testid="cancelled-sandbox-callout">
            <strong className="wrap-anywhere">{t(language, "ws.cancelledSandboxTitle", { branch: sandbox.branch })}</strong>
            <p className="mt-1 text-muted-foreground">{t(language, "ws.cancelledSandboxDesc")}</p>
            <div className="ws-popup-actions">
              <AsyncButton
                size="xs"
                variant="outline"
                type="button"
                data-testid="discard-sandbox-btn"
                disabled={disabled}
                onAction={discardSandbox}
              >
                {t(language, "ws.discardSandboxBtn")}
              </AsyncButton>
            </div>
          </section>
        )}
        {canApplySandbox && onApplySandboxChanges && (
          <section className="mt-3 pt-2.5 border-t border-border" data-testid="sandbox-apply-section">
            <div className="ws-popup-actions mt-0">
              <AsyncButton
                size="xs"
                variant="outline"
                type="button"
                data-testid="sandbox-apply-btn"
                disabled={disabled}
                onAction={onApplySandboxChanges}
              >
                {applyLabel ?? t(language, "ws.applySandbox")}
              </AsyncButton>
            </div>
          </section>
        )}
      </PopoverPopup>
    </Popover>
  );
}

/**
 * 未启用独立沙箱时的统一 Git 工作区入口：
 * 将原本藏在 `...` 菜单里的「启用沙箱」统一收口到顶栏 Git/Sandbox 胶囊中。
 */
export function WorkspaceSandboxEnableButton({
  reqId,
  running,
}: {
  reqId: string;
  running: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const disabled = busy || running;

  return (
    <Popover>
      <PopoverTrigger
        data-testid="sandbox-status-btn"
        title={t(language, "ws.sandboxOffTitle")}
        aria-label={t(language, "ws.sandboxOffTitle")}
        render={
          <Button
            size="sm"
            variant="ghost"
            type="button"
            className="ws-sandbox-trigger text-muted-foreground hover:text-foreground"
          />
        }
      >
        <Icon icon={GitBranch} size={14} />
        <span className="truncate">{t(language, "ws.sandboxOffLabel")}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" className="ws-popup-content w-80 max-w-(--available-width)">
        <PopoverTitle>{t(language, "ws.sandboxOffTitle")}</PopoverTitle>
        <PopoverDescription className="mt-1">
          {t(language, "ws.sandboxOffDesc")}
        </PopoverDescription>
        <div className="ws-popup-actions">
          <AsyncButton
            size="xs"
            type="button"
            data-testid="menu-enable-sandbox-btn"
            disabled={disabled}
            onAction={async () => {
              const requestProjectId = useUiStore.getState().activeProjectId;
              if (guardRequirementRunLock(reqId)) return;
              const out = await runBusy(() => api.createRequirementSandbox(reqId, undefined, requestProjectId));
              if (out) {
                showToastKey("ws.sandboxEnabledToast", {
                  id: reqId,
                  branch: out.sandbox.branch,
                });
              }
            }}
          >
            {t(language, "ws.menu.enableSandbox")}
          </AsyncButton>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
