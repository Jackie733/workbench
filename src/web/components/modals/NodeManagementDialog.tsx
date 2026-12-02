import { createContext, useContext, useRef, useState } from "react";
import { api } from "../../api.ts";
import { describeClientError, t } from "../../i18n.ts";
import { createManagementOperationId } from "../../lib/management_operation_id.ts";
import {
  queryClient, queryKeys, switchProject, useHubStateQuery,
  useManagementOperationsQuery, useNodeDiagnosticsQuery,
  useReconcileManagementOperationMutation, useRetireManagementOperationMutation, useSetNodeAdmissionMutation,
} from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog.tsx";
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "../ui/alert-dialog.tsx";

/** The sidebar owns the existing update confirmation and its eligibility checks. */
export const NodeUpdateEntryContext = createContext<((nodeId: string) => void) | null>(null);

export function NodeManagementDialog({ nodeId, open, onOpenChange }: { nodeId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const language = useUiStore((s) => s.language);
  const requestUpdate = useContext(NodeUpdateEntryContext);
  const { data: hub } = useHubStateQuery();
  const node = hub?.nodes?.find((item) => item.nodeId === nodeId);
  const online = Boolean(node?.connected && (node.isLocal || node.managementReady));
  const supportsDiagnostics = Boolean(node?.capabilities?.includes("node.diagnostics.v1"));
  const supportsAdmission = Boolean(node?.capabilities?.includes("node.admission.v1"));
  const diagnostics = useNodeDiagnosticsQuery(nodeId, node?.connectedAt, open && online && supportsDiagnostics);
  const history = useManagementOperationsQuery(nodeId, open);
  const admission = useSetNodeAdmissionMutation();
  const reconcile = useReconcileManagementOperationMutation();
  const retire = useRetireManagementOperationMutation();
  const [retirementId, setRetirementId] = useState<string | null>(null);
  const retirementCancel = useRef<HTMLButtonElement | null>(null);
  const retirementTrigger = useRef<HTMLButtonElement | null>(null);
  const [confirmation, setConfirmation] = useState<boolean | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const submitting = useRef(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmationTrigger = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);

  const fresh = online && diagnostics.isFetchedAfterMount && diagnostics.isSuccess && !diagnostics.isFetching;
  const snapshot = diagnostics.data;
  const state = fresh ? snapshot?.admission : null;
  const operation = attemptId ? (reconcile.data?.operation.operationId === attemptId ? reconcile.data.operation : history.data?.operations.find((item) => item.operationId === attemptId) ?? admission.data?.operation) : undefined;
  const uncertain = Boolean(attemptId && !admission.isPending && (!operation || operation.status === "unknown" || operation.status === "submitted"));
  const canChange = Boolean(fresh && supportsAdmission && state && !snapshot?.admissionError && !snapshot?.updateBlocksWork && !admission.isPending && !attemptId);
  const hubRevision = hub?.nodes?.find((item) => item.isLocal)?.revision;
  const canUpdate = Boolean(requestUpdate && node?.connected && node.updateEnabled && node.revision && hubRevision && node.revision !== hubRevision && !node.activeRuns.length && node.update?.phase !== "running");
  const projects = hub?.projects.filter((project) => (project.nodeId ?? "local") === nodeId) ?? [];
  const formatTime = (at: number | null | undefined) => at ? new Date(at).toLocaleString(language) : t(language, "common.unknown");

  function closeConfirmation(value: boolean) {
    if (value || admission.isPending) return;
    setConfirmation(null);
    setAttemptId(null);
    admission.reset();
    reconcile.reset();
  }

  async function submit() {
    if (!canChange || confirmation === null || !state || submitting.current) return;
    submitting.current = true;
    const operationId = createManagementOperationId();
    setAttemptId(operationId);
    try {
      const result = await admission.mutateAsync({ nodeId, input: { paused: confirmation, expectedRevision: state.revision, operationId } });
      if (result.operation.status === "succeeded") {
        setConfirmation(null);
        setAttemptId(null);
      }
    } catch {
      // Recover the original ID from the ledger; never generate a retry command.
      await queryClient.fetchQuery({ queryKey: queryKeys.managementOperations(nodeId), queryFn: ({ signal }) => api.listManagementOperations(nodeId, signal), staleTime: 0 }).catch(() => undefined);
    } finally {
      submitting.current = false;
    }
  }

  async function verify(operationId: string) {
    try {
      const result = await reconcile.mutateAsync(operationId);
      if (attemptId === operationId && result.operation.status === "succeeded") {
        setConfirmation(null);
        setAttemptId(null);
      }
    } catch (error) { useUiStore.getState().showToastError(error); }
  }

  async function retireUnknown() {
    if (!retirementId || retire.isPending) return;
    try {
      await retire.mutateAsync(retirementId);
      setRetirementId(null);
    } catch { /* The confirmation retains the error and original operation ID. */ }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-2xl" data-testid="node-management-dialog" finalFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>{t(language, "nodeManagement.title", { node: node?.name ?? nodeId })}</DialogTitle>
          <DialogDescription>{t(language, "nodeManagement.description")}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-6 text-sm">
          <section className="space-y-2">
            <h3 className="font-semibold">{t(language, "nodeManagement.connection")}</h3>
            <p>{node?.connected ? t(language, "common.online") : t(language, "common.offline")} · {node?.hostname ?? nodeId} · {node?.platform ?? t(language, "common.unknown")}</p>
            <p>{t(language, "nodeManagement.version")}: {node?.workbenchVersion ?? t(language, "common.unknown")} <code>{node?.revision?.slice(0, 12)}</code></p>
            <p>{t(language, "nodeManagement.connectedAt")}: {formatTime(node?.connectedAt)}</p>
            <p>{t(language, "nodeManagement.lastSeenAt")}: {formatTime(node?.lastSeenAt)}</p>
            <p className="break-words">{t(language, "nodeManagement.capabilities")}: {node?.capabilities?.join(", ") || t(language, "common.none")}</p>
            {!node?.connected && <p role="status">{t(language, "nodeManagement.offline")}</p>}
            {node?.connected && !node.isLocal && !node.managementReady && <p role="status">{t(language, "nodeManagement.handshake")}</p>}
            {!node?.isLocal && (!supportsDiagnostics || !supportsAdmission) && <p>{t(language, "nodeManagement.unsupported")}</p>}
            {!online && node?.capabilities?.length ? <p className="text-muted-foreground">{t(language, "nodeManagement.historicalCapabilities")}</p> : null}
            {canUpdate && <Button type="button" size="sm" variant="outline" onClick={() => { onOpenChange(false); requestUpdate?.(nodeId); }}>{t(language, "sidebar.nodeUpdateAction", { revision: hubRevision!.slice(0, 7) })}</Button>}
            {hub?.managementWarnings?.map((warning) => <p key={warning} role="alert">{t(language, "nodeManagement.warning")} <code>{warning}</code></p>)}
          </section>
          {!node?.isLocal && <section className="space-y-2" data-testid="node-management-diagnostics">
            <h3 className="font-semibold">{t(language, "nodeManagement.diagnostics")}</h3>
            {diagnostics.isFetching && <p role="status">{t(language, "common.loading")}</p>}
            {diagnostics.error && <p role="alert">{describeClientError(language, diagnostics.error)}</p>}
            {snapshot ? <>
              {!fresh && <p role="status">{t(language, "nodeManagement.stale")}</p>}
              <p>{t(language, "nodeManagement.observedAt")}: {formatTime(snapshot.observedAt)}</p>
              <p>{t(language, "nodeManagement.sourceRevision")}: {snapshot.sourceRevision ?? t(language, "common.unknown")}</p>
              <p>{t(language, "nodeManagement.uptime", { seconds: Math.floor(snapshot.uptimeSeconds) })}</p>
              <p>{t(language, "nodeManagement.workCounts", { runs: snapshot.activeRunCount, requests: snapshot.inFlightProjectRequests })}</p>
              <p>{t(language, "nodeManagement.admission")}: {fresh && snapshot.admission ? t(language, snapshot.admission.paused ? "nodeManagement.paused" : "nodeManagement.accepting") : t(language, "common.unknown")}</p>
              {fresh && snapshot.admission && <p>{t(language, "nodeManagement.admissionRevision", { revision: snapshot.admission.revision })} · {formatTime(snapshot.admission.changedAt)}</p>}
              {snapshot.admissionError && <p role="alert">{t(language, "nodeManagement.corrupt")}</p>}
              <p>{t(language, "nodeManagement.update")}: {fresh ? snapshot.updatePhase ?? t(language, "nodeManagement.updateNotConfigured") : t(language, "common.unknown")}</p>
              <p>{t(language, "nodeManagement.updateGate")}: {fresh ? t(language, snapshot.updateBlocksWork ? "common.yes" : "common.no") : t(language, "common.unknown")}</p>
              {fresh && snapshot.updateBlocksWork && <p>{t(language, "nodeManagement.updateBlocked")}</p>}
            </> : <p>{t(language, "nodeManagement.diagnosticsUnknown")}</p>}
            {node?.update && <p role="status">{t(language, `sidebar.nodeUpdate.${node.update.phase}`, { revision: node.update.revision.slice(0, 7) })}</p>}
            <p className="text-muted-foreground">{t(language, "nodeManagement.independentGates")}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" data-testid="node-management-pause" disabled={!canChange || state?.paused === true} onClick={(event) => { confirmationTrigger.current = event.currentTarget; setConfirmation(true); }}>{t(language, "nodeManagement.pause")}</Button>
              <Button type="button" size="sm" variant="outline" data-testid="node-management-resume" disabled={!canChange || state?.paused !== true} onClick={(event) => { confirmationTrigger.current = event.currentTarget; setConfirmation(false); }}>{t(language, "nodeManagement.resume")}</Button>
            </div>
          </section>}
          <section className="space-y-2">
            <h3 className="font-semibold">{t(language, "nodeManagement.projects")}</h3>
            {projects.length ? projects.map((project) => <Button key={project.id} type="button" variant="link" className="block max-w-full truncate" onClick={() => { void switchProject(project.id).then(() => { const ui = useUiStore.getState(); if (ui.activeProjectId !== project.id) return; ui.setSelectedId(null); ui.setScope("all"); onOpenChange(false); }).catch((error) => useUiStore.getState().showToastError(error)); }}>{project.name}</Button>) : <p>{t(language, "nodeManagement.noProjects")}</p>}
          </section>
          <section className="space-y-2" data-testid="node-management-history">
            <h3 className="font-semibold">{t(language, "nodeManagement.history")}</h3>
            <p className="text-muted-foreground">{t(language, "nodeManagement.historyDescription")}</p>
            {history.isPending && <p>{t(language, "common.loading")}</p>}
            {history.error && <p role="alert">{describeClientError(language, history.error)}</p>}
            {history.data?.operations.length === 0 && <p>{t(language, "nodeManagement.noHistory")}</p>}
            {history.data?.operations.map((item) => <div key={item.operationId} className="space-y-1 rounded-md border p-3" data-testid={`management-operation-${item.operationId}`}>
              <p>{t(language, `nodeManagement.action.${item.action}`)} · {t(language, `nodeManagement.status.${item.status}`)}</p>
              <p className="break-all font-mono text-xs">{item.operationId}</p>
              <p>{formatTime(item.requestedAt)}{item.finishedAt ? ` → ${formatTime(item.finishedAt)}` : ""}</p>
              {item.projectId && <p>{item.projectId} / {item.requirementId}</p>}
              <p>{t(language, "nodeManagement.expectedRevision", { revision: item.expectedRevision })}{item.receipt ? ` → ${item.receipt.appliedRevision}` : ""}</p>
              {item.errorCode && <p><code>{item.errorCode}</code></p>}
              {(item.status === "unknown" || item.status === "submitted" || item.status === "retired") && <Button type="button" size="sm" variant="outline" data-testid={`management-reconcile-${item.operationId}`} disabled={reconcile.isPending} onClick={() => void verify(item.operationId)}>{t(language, "nodeManagement.verify")}</Button>}
              {item.status === "unknown" && <Button type="button" size="sm" variant="outline" data-testid={`management-retire-${item.operationId}`} disabled={retire.isPending} onClick={(event) => { retirementTrigger.current = event.currentTarget; retire.reset(); setRetirementId(item.operationId); }}>{t(language, "nodeManagement.retire")}</Button>}
            </div>)}
          </section>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="node-management-refresh" disabled={history.isFetching || diagnostics.isFetching} onClick={() => { void history.refetch(); if (online && supportsDiagnostics) void diagnostics.refetch(); }}>{t(language, "nodeManagement.refresh")}</Button>
          <DialogClose data-testid="node-management-close" render={<Button type="button" variant="ghost" />}>{t(language, "common.close")}</DialogClose>
        </DialogFooter>
        <AlertDialog open={confirmation !== null} onOpenChange={closeConfirmation}>
          <AlertDialogPopup data-testid="node-admission-confirm-dialog" initialFocus={cancelRef} finalFocus={confirmationTrigger}>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(language, confirmation ? "nodeManagement.pause" : "nodeManagement.resume")}</AlertDialogTitle>
              <AlertDialogDescription>{t(language, confirmation ? "nodeManagement.pauseConfirm" : "nodeManagement.resumeConfirm", { node: node?.name ?? nodeId })}</AlertDialogDescription>
            </AlertDialogHeader>
            {admission.error && <p className="px-6" role="alert">{describeClientError(language, admission.error)}</p>}
            {uncertain && <div className="space-y-2 px-6" data-testid="node-management-unknown" role="status"><p>{t(language, "nodeManagement.unknownResult")}</p><code className="break-all">{attemptId}</code><Button type="button" variant="outline" data-testid={`node-admission-reconcile-${attemptId}`} disabled={reconcile.isPending || admission.isPending} onClick={() => attemptId && void verify(attemptId)}>{t(language, "nodeManagement.verify")}</Button></div>}
            {operation?.status === "rejected" && <p className="px-6" role="alert">{t(language, "nodeManagement.status.rejected")}</p>}
            <AlertDialogFooter>
              <AlertDialogClose ref={cancelRef} data-testid="node-admission-cancel" disabled={admission.isPending} render={<Button type="button" variant="ghost" />}>{t(language, "common.cancel")}</AlertDialogClose>
              <Button type="button" data-testid="node-admission-confirm" loading={admission.isPending} disabled={!canChange} onClick={() => void submit()}>{t(language, "common.confirm")}</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
        <AlertDialog open={retirementId !== null} onOpenChange={(value) => { if (!value && !retire.isPending) setRetirementId(null); }}>
          <AlertDialogPopup data-testid="management-retire-dialog" initialFocus={retirementCancel} finalFocus={retirementTrigger}>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(language, "nodeManagement.retire")}</AlertDialogTitle>
              <AlertDialogDescription>{t(language, "nodeManagement.retireConfirm")}</AlertDialogDescription>
            </AlertDialogHeader>
            <p className="break-all px-6 font-mono text-xs">{retirementId}</p>
            {retire.error && <p className="px-6" role="alert">{describeClientError(language, retire.error)}</p>}
            <AlertDialogFooter>
              <AlertDialogClose ref={retirementCancel} data-testid="management-retire-cancel" disabled={retire.isPending} render={<Button type="button" variant="ghost" />}>{t(language, "common.cancel")}</AlertDialogClose>
              <Button type="button" data-testid="management-retire-confirm" loading={retire.isPending} onClick={() => void retireUnknown()}>{t(language, "nodeManagement.retire")}</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </DialogPopup>
    </Dialog>
  );
}
