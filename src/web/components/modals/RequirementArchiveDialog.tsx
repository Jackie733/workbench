import { useEffect, useRef, useState } from "react";
import { matchesRequirementScope } from "../../../core/completion.ts";
import type { RequirementDetail } from "../../../core/types.ts";
import { describeClientError, t } from "../../i18n.ts";
import { createManagementOperationId } from "../../lib/management_operation_id.ts";
import {
  queryClient,
  queryKeys,
  useHubStateQuery,
  useManagementOperationsQuery,
  useReconcileManagementOperationMutation,
  useRequirementArchivePreviewQuery,
  useSetRequirementArchiveMutation,
} from "../../queries.ts";
import { getRequirementArchiveDisabledReason } from "../../queries/requirement_execution.ts";
import { completionLabel, formatDateTime, STAGE_META } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Button } from "../ui/button.tsx";

export function RequirementArchiveDialog({
  projectId,
  id,
  archived,
  onClose,
}: {
  projectId: string;
  id: string;
  archived: boolean;
  onClose: () => void;
}) {
  const language = useUiStore((s) => s.language);
  const { data: hub } = useHubStateQuery();
  const disabledReason = getRequirementArchiveDisabledReason(hub, projectId);
  const projectNodeId = hub?.projects.find((project) => project.id === projectId)?.nodeId ?? "local";
  const connectedAt = hub?.nodes?.find((node) => node.nodeId === projectNodeId)?.connectedAt;
  const connection = `${projectNodeId}:${connectedAt ?? "local"}`;
  const [operationId, setOperationId] = useState<string | null>(null);
  const submittedRef = useRef(false);
  const finishedRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    document.querySelector<HTMLElement>('[data-testid="more-menu-btn"]') ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  );
  const preview = useRequirementArchivePreviewQuery(projectId, id, connection, !disabledReason && !operationId);
  const write = useSetRequirementArchiveMutation();
  const reconcile = useReconcileManagementOperationMutation();
  const history = useManagementOperationsQuery(preview.data?.nodeId, Boolean(operationId));
  const candidates = [reconcile.data?.operation, write.data?.operation, history.data?.operations.find((row) => row.operationId === operationId)]
    .filter((row) => row?.operationId === operationId && row?.projectId === projectId && row?.requirementId === id);
  const operation = candidates.find((row) => row?.status === "succeeded") ?? candidates[0];
  const pending = write.isPending || reconcile.isPending;
  const snapshot = preview.data;
  const eligible = snapshot && (archived
    ? snapshot.archivedAt === null && (snapshot.stage === "cancelled" || (snapshot.stage === "done" && snapshot.acceptedAt !== null))
    : snapshot.archivedAt !== null);
  const fresh = preview.isFetchedAfterMount && !preview.isFetching && !preview.isError && snapshot?.projectId === projectId;
  const uncertain = Boolean(operationId && !pending && operation?.status !== "succeeded" && operation?.status !== "rejected");

  useEffect(() => {
    if (operation?.status !== "succeeded" || finishedRef.current) return;
    finishedRef.current = true;
    void (async () => {
      const cacheProjectId = projectId === "default" ? null : projectId;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.requirement(cacheProjectId, id) }),
        queryClient.invalidateQueries({ queryKey: ["requirements", cacheProjectId] }),
      ]);
      const ui = useUiStore.getState();
      const currentProject = ui.activeProjectId ?? (hub?.hubMode ? hub.activeProjectId : "default");
      const current = queryClient.getQueryData<{ detail: RequirementDetail }>(queryKeys.requirement(cacheProjectId, id));
      const moved = current && !matchesRequirementScope({ stage: current.detail.state.stage, archivedAt: current.detail.state.archivedAt, completion: current.detail.completion }, ui.scope === "decisions" ? "active" : ui.scope);
      if (currentProject === projectId && ui.selectedId === id && moved) {
        ui.setSelectedId(null);
      }
      onClose();
    })();
  }, [operation, projectId, id, archived, hub, onClose]);

  const confirm = () => {
    if (submittedRef.current || !snapshot || !fresh || !eligible || disabledReason) return;
    submittedRef.current = true;
    const nextId = createManagementOperationId();
    setOperationId(nextId);
    write.mutate({ projectId, id, input: { archived, expectedRevision: snapshot.revision, operationId: nextId } });
  };

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <AlertDialogPopup data-testid="requirement-archive-dialog" initialFocus={cancelRef} finalFocus={returnFocusRef} className="max-w-xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{t(language, archived ? "archive.archive" : "archive.restore")}</AlertDialogTitle>
          <AlertDialogDescription>{t(language, archived ? "archive.description" : "archive.restoreDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 px-6 pb-5 text-sm">
          {disabledReason && <p role="status">{t(language, disabledReason)}</p>}
          {snapshot && (
            <div data-testid="archive-preview" className="space-y-2 break-words">
              <p className="font-semibold">{snapshot.title}</p>
              <p>{t(language, "archive.target", { node: snapshot.nodeId, project: snapshot.projectId, id })}</p>
              <p>{t(language, "archive.snapshot", { stage: STAGE_META[snapshot.stage].labels[language], revision: snapshot.revision })}</p>
              {snapshot.acceptedAt !== null && <p>{t(language, "archive.acceptedAt", { time: formatDateTime(snapshot.acceptedAt, language) })}</p>}
              {snapshot.archivedAt !== null && <p>{t(language, "archive.archivedAt", { time: formatDateTime(snapshot.archivedAt, language) })}</p>}
              <p>{t(language, "archive.completion", { status: completionLabel(snapshot.completion, language) })}</p>
              <p>{t(language, `archive.sandbox.${snapshot.sandbox.status}`)}</p>
              {snapshot.sandbox.branch && <p>{t(language, "archive.branch", { branch: snapshot.sandbox.branch })}</p>}
            </div>
          )}
          <p data-testid="archive-retained-warning" className="font-medium">{t(language, "archive.retained")}</p>
          {!operationId && !disabledReason && (!fresh || !eligible) && <p role="status">{t(language, !fresh ? "archive.previewFailed" : "archive.ineligible")}</p>}
          {preview.error && <p role="alert">{describeClientError(language, preview.error)}</p>}
          {!operationId && <Button type="button" size="sm" variant="outline" data-testid="archive-refresh-btn" disabled={Boolean(disabledReason) || preview.isFetching} onClick={() => void preview.refetch()}>{t(language, "archive.refresh")}</Button>}
          {operationId && <p className="font-mono text-xs break-all">{t(language, "archive.operationId", { id: operationId })}</p>}
          {uncertain && <p role="status" data-testid="archive-unknown">{t(language, "archive.unknown")}</p>}
          {operation?.status === "rejected" && <p role="alert">{t(language, "archive.rejected")}</p>}
          {(write.error || reconcile.error) && <p role="alert">{describeClientError(language, reconcile.error ?? write.error)}</p>}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button ref={cancelRef} type="button" variant="ghost" disabled={pending} data-testid="archive-cancel-btn" />}>{t(language, "common.cancel")}</AlertDialogClose>
          {operationId && (
            <Button type="button" data-testid="archive-reconcile-btn" disabled={pending || operation?.status === "rejected"} onClick={() => reconcile.mutate(operationId)}>{t(language, "archive.reconcile")}</Button>
          )}
          <Button type="button" data-testid="archive-confirm-btn" disabled={pending || Boolean(operationId) || Boolean(disabledReason) || !fresh || !eligible} onClick={confirm}>{t(language, archived ? "archive.archive" : "archive.restore")}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
