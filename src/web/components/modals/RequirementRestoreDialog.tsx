import { useRef } from "react";
import { matchesRequirementScope } from "../../../core/completion.ts";
import { describeClientError, t } from "../../i18n.ts";
import { createArchiveOperationId } from "../../lib/archive_operation_id.ts";
import {
  useRequirementArchivePreviewQuery,
  useSetRequirementArchiveMutation,
} from "../../queries.ts";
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

export function RequirementRestoreDialog({
  projectId,
  id,
  onClose,
}: {
  projectId: string;
  id: string;
  onClose: () => void;
}) {
  const language = useUiStore((s) => s.language);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    document.querySelector<HTMLElement>('[data-testid="more-menu-btn"]') ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  );
  const preview = useRequirementArchivePreviewQuery(projectId, id);
  const write = useSetRequirementArchiveMutation();
  const pending = write.isPending;
  const snapshot = preview.data;
  const eligible = snapshot && snapshot.archivedAt !== null;
  const fresh = preview.isFetchedAfterMount && !preview.isFetching && !preview.isError;
  const operation = useRef<{ projectId: string; id: string; expectedRevision: number; operationId: string } | null>(null);

  const confirm = async () => {
    if (pending || !snapshot || !fresh || !eligible) return;
    if (!operation.current || operation.current.projectId !== projectId || operation.current.id !== id || operation.current.expectedRevision !== snapshot.revision) {
      operation.current = { projectId, id, expectedRevision: snapshot.revision, operationId: createArchiveOperationId() };
    }
    try {
      const { detail } = await write.mutateAsync({ projectId, id, input: { archived: false, expectedRevision: snapshot.revision, operationId: operation.current.operationId } });
      const ui = useUiStore.getState();
      if ((ui.activeProjectId ?? "default") === projectId && ui.selectedId === id && !matchesRequirementScope(
        { stage: detail.state.stage, archivedAt: detail.state.archivedAt, completion: detail.completion },
        ui.scope === "decisions" ? "active" : ui.scope,
      )) {
        ui.setSelectedId(null);
      }
      onClose();
    } catch {
      // The mutation error remains visible; refresh the snapshot before retrying.
    }
  };

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <AlertDialogPopup data-testid="requirement-restore-dialog" initialFocus={cancelRef} finalFocus={returnFocusRef} className="max-w-xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{t(language, "archive.restore")}</AlertDialogTitle>
          <AlertDialogDescription>{t(language, "archive.restoreDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 px-6 pb-5 text-sm">
          {snapshot && (
            <div data-testid="archive-preview" className="space-y-2 break-words">
              <p className="font-semibold">{snapshot.title}</p>
              <p>{t(language, "archive.target", { project: projectId, id })}</p>
              <p>{t(language, "archive.snapshot", { stage: STAGE_META[snapshot.stage].labels[language], revision: snapshot.revision })}</p>
              {snapshot.acceptedAt !== null && <p>{t(language, "archive.acceptedAt", { time: formatDateTime(snapshot.acceptedAt, language) })}</p>}
              {snapshot.archivedAt !== null && <p>{t(language, "archive.archivedAt", { time: formatDateTime(snapshot.archivedAt, language) })}</p>}
              <p>{t(language, "archive.completion", { status: completionLabel(snapshot.completion, language) })}</p>
              <p>{t(language, `archive.sandbox.${snapshot.sandbox.status}`)}</p>
              {snapshot.sandbox.branch && <p>{t(language, "archive.branch", { branch: snapshot.sandbox.branch })}</p>}
            </div>
          )}
          <p data-testid="archive-retained-warning" className="font-medium">{t(language, "archive.retained")}</p>
          {!fresh || !eligible ? <p role="status">{t(language, !fresh ? "archive.previewFailed" : "archive.ineligible")}</p> : null}
          {preview.error && <p role="alert">{describeClientError(language, preview.error)}</p>}
          {write.error && <p role="alert">{describeClientError(language, write.error)}</p>}
          <Button type="button" size="sm" variant="outline" data-testid="archive-refresh-btn" disabled={pending || preview.isFetching} onClick={() => { write.reset(); void preview.refetch(); }}>{t(language, "archive.refresh")}</Button>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button ref={cancelRef} type="button" variant="ghost" disabled={pending} data-testid="archive-cancel-btn" />}>{t(language, "common.cancel")}</AlertDialogClose>
          <Button type="button" data-testid="archive-confirm-btn" disabled={pending || !fresh || !eligible} onClick={() => void confirm()}>{t(language, "archive.restore")}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
