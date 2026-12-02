import { api } from "../../api.ts";
import { t } from "../../i18n.ts";
import { resetActiveProjectWorkspaceState, runBusy } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { ModalShell } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { ProjectDirectoryBrowser } from "./ProjectDirectoryBrowser.tsx";
import type { ModalCommonProps, ModalVariant } from "./shared.ts";

export function EditProjectModal({ m, common }: { m: ModalVariant<"edit_project">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, closeSubmitted, showToastKey, hub } = common;
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const hubRunning = (hub?.projects.find((p) => p.id === m.projectId)?.runningCount ?? 0) > 0;
  const streamRunning = Object.values(activeRuns).some(
    (r) => r.projectId === m.projectId || r.root === m.originalRoot,
  );
  const hasActiveRuns = hubRunning || streamRunning;

  const browseDir = async (targetPath?: string) => {
    try {
      const next = await api.browseFs(targetPath);
      setModal((prev) =>
        prev?.kind === "edit_project"
          ? { ...prev, browse: next, pathInput: next.currentPath }
          : prev,
      );
    } catch (err) {
      useUiStore.getState().showToastError(err);
    }
  };

  const submitEditProject = async () => {
    const originalUi = useUiStore.getState();
    const trimmedName = m.nameInput.trim();
    if (!trimmedName) {
      showToastKey("editProject.enterName", undefined, true);
      return;
    }
    const trimmedPath = m.pathInput.trim();
    if (!trimmedPath) {
      showToastKey("addProject.enterPath", undefined, true);
      return;
    }

    const res = await runBusy(async () => {
      const out = await api.updateHubProject(m.projectId, {
        name: trimmedName,
        ...(trimmedPath !== m.originalRoot ? { root: trimmedPath } : {}),
      });
      if (out.rootChanged && useUiStore.getState().activeProjectId === m.projectId) {
        resetActiveProjectWorkspaceState(m.projectId);
      }
      if (useUiStore.getState().modalInstanceId === originalUi.modalInstanceId) {
        closeSubmitted();
      }
      return out;
    });
    if (res) {
      showToastKey("editProject.saved", { name: res.project.name });
    }
  };

  return (
    <ModalShell onClose={close} wide testId="edit-project-modal" hasExplicitTitle>
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
          <DialogTitle className="flex items-center gap-2">
            <span>{t(language, "editProject.title")}</span>
          </DialogTitle>
        </div>
      </DialogHeader>

      <DialogPanel className="space-y-3">
        <div>
          <Label htmlFor="edit-project-name" className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "editProject.nameLabel")}
          </Label>
          <Input
            id="edit-project-name"
            data-testid="edit-project-name"
            autoFocus
            value={m.nameInput}
            placeholder={t(language, "editProject.namePlaceholder")}
            onChange={(e) =>
              setModal((prev) => (prev?.kind === "edit_project" ? { ...prev, nameInput: e.target.value } : prev))
            }
          />
        </div>

        <div>
          <Label htmlFor="edit-project-path" className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "editProject.pathLabel")}
          </Label>
          <div className="flex gap-2">
            <Input
              id="edit-project-path"
              data-testid="edit-project-path"
              disabled={hasActiveRuns}
              value={m.pathInput}
              placeholder="/home/tsien/code/your-project"
              onChange={(e) =>
                setModal((prev) => (prev?.kind === "edit_project" ? { ...prev, pathInput: e.target.value } : prev))
              }
            />
            <Button
              variant="outline"
              type="button"
              data-testid="edit-browse-go-btn"
              disabled={hasActiveRuns}
              onClick={() => void browseDir(m.pathInput)}
            >
              {t(language, "addProject.open")}
            </Button>
          </div>
          {hasActiveRuns && (
            <p className="mt-1.5 text-xs text-warning-foreground" data-testid="edit-project-path-locked-hint">
              {t(language, "editProject.pathLockedByRun")}
            </p>
          )}
        </div>

        <ProjectDirectoryBrowser
          browse={m.browse}
          language={language}
          disabled={hasActiveRuns}
          onBrowse={(targetPath) => void browseDir(targetPath)}
        />
      </DialogPanel>

      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="submit-edit-project-btn"
          disabled={busy}
          onAction={submitEditProject}
        >
          {t(language, "editProject.submit")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}
