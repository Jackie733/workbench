import { Folder, GitBranch, Info, Laptop, Server } from "lucide-react";
import type { PrivacyMode } from "../../../core/types.ts";
import { api, setApiProjectScope } from "../../api.ts";
import { runBusy } from "../../queries.ts";
import { t } from "../../i18n.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { ModalShell } from "../Primitives.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import type { ModalCommonProps, ModalVariant } from "./shared.ts";

export function AddProjectModal({ m, common }: { m: ModalVariant<"add_project">; common: ModalCommonProps }) {
  const { language, busy, setModal, close, closeSubmitted, showToastKey, setActiveProjectId, setSelectedId, setSelectedDiffFile, setQuery, hub, project } = common;
  const browse = m.browse;
  const nodes = hub?.nodes ?? [];
  const connectedNodes = nodes.filter((n) => n.isLocal || n.connected);
  const selectedNodeId = m.nodeId || "local";
  const originHint = typeof window !== "undefined" ? window.location.origin : "http://<ubuntu-ip>:4318";

  const browseDir = async (targetPath?: string, nodeOverride?: string) => {
    const targetNode = nodeOverride ?? selectedNodeId;
    try {
      const next = await api.browseFs(targetPath, targetNode);
      setModal((prev) =>
        prev?.kind === "add_project"
          ? { ...prev, nodeId: targetNode, browse: next, pathInput: next.currentPath }
          : prev,
      );
    } catch (err) {
      setModal((prev) =>
        prev?.kind === "add_project"
          ? { ...prev, nodeId: targetNode, browse: null, pathInput: "" }
          : prev,
      );
      useUiStore.getState().showToastError(err);
    }
  };

  const submitAddProject = async () => {
    const originalUi = useUiStore.getState();
    const rootPath = m.pathInput.trim();
    if (!rootPath) {
      showToastKey("addProject.enterPath", undefined, true);
      return;
    }
    const res = await runBusy(async () => {
      const out = await api.addHubProject({
        root: rootPath,
        name: m.nameInput.trim() || undefined,
        initPrivacy: m.initPrivacy === "none" ? undefined : m.initPrivacy,
        ...(selectedNodeId !== "local" ? { nodeId: selectedNodeId } : {}),
      });
      if (useUiStore.getState().activeProjectId !== originalUi.activeProjectId || useUiStore.getState().modalInstanceId !== originalUi.modalInstanceId) return out;
      setApiProjectScope(out.project.id);
      closeSubmitted();
      setActiveProjectId(out.project.id);
      setSelectedId(null);
      setSelectedDiffFile(null);
      setQuery("");
      return out;
    });
    if (res) {
      showToastKey("addProject.switched", { name: res.project.name });
    }
  };

  return (
    <ModalShell onClose={close} wide testId="add-project-modal" hasExplicitTitle>
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
          <DialogTitle className="flex items-center gap-2">
            <span>{t(language, "addProject.title")}</span>
          </DialogTitle>
          <Button
            variant="ghost"
            size="xs"
            type="button"
            data-testid="toggle-node-help-btn"
            onClick={() =>
              setModal((prev) => (prev?.kind === "add_project" ? { ...prev, showNodeHelp: !prev.showNodeHelp } : prev))
            }
          >
            {m.showNodeHelp ? t(language, "addProject.helpClose") : t(language, "addProject.helpOpen")}
          </Button>
        </div>
      </DialogHeader>

      <DialogPanel className="space-y-3">
        {(connectedNodes.length > 1 || selectedNodeId !== "local") && (
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "addProject.nodeLabel")}
            </Label>
            <SegmentedControl
              size="sm"
              aria-label={t(language, "addProject.nodeAria")}
              data-testid="add-project-node-tabs"
              render={
                <RadioGroupPrimitive
                  className="flex flex-wrap items-center"
                  value={selectedNodeId}
                  onValueChange={(next) => {
                    if (next) void browseDir(undefined, next);
                  }}
                />
              }
            >
              {connectedNodes.map((n) => (
                <SegmentedControlItem
                  key={n.nodeId}
                  render={<RadioPrimitive.Root value={n.nodeId} data-testid={`add-project-node-${n.nodeId}`} />}
                >
                  <Icon icon={n.isLocal ? Server : Laptop} size={14} /> {n.name}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
        )}

        {m.showNodeHelp && (
          <Alert variant="info" data-testid="node-connect-guide">
            <Icon icon={Info} size={14} />
            <AlertTitle>{t(language, "addProject.helpTitle")}</AlertTitle>
            <AlertDescription className="space-y-1.5">
              <div>{t(language, "addProject.helpDesc")}</div>
              <pre className="whitespace-pre-wrap font-mono text-xs">
                {`wb node install --hub ${originHint} --token <${t(language, "addProject.installToken")}> --id wsl-work --name "WSL"`}
              </pre>
              <div className="muted">
                {t(language, "addProject.helpNotePrefix")}
                <code>wb service password</code>
                {t(language, "addProject.helpNoteSuffix")}
              </div>
            </AlertDescription>
          </Alert>
        )}

        <div>
          <Label htmlFor="add-project-path" className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "addProject.pathLabel")}
          </Label>
          <div className="flex gap-2">
            <Input
              id="add-project-path"
              data-testid="add-project-path"
              autoFocus
              value={m.pathInput}
              placeholder="/home/tsien/code/your-project"
              onChange={(e) =>
                setModal((prev) => (prev?.kind === "add_project" ? { ...prev, pathInput: e.target.value } : prev))
              }
            />
            <Button
              variant="outline"
              type="button"
              data-testid="browse-go-btn"
              onClick={() => void browseDir(m.pathInput)}
            >
              {t(language, "addProject.open")}
            </Button>
          </div>
        </div>

        <div className="browse-box" data-testid="fs-browse-list">
          {browse ? (
            <>
              <div className="browse-head">
                <span className="xs muted">{browse.currentPath}</span>
                <div className="flex items-center gap-1.5">
                  {browse.isGitRepo ? (
                    <Badge variant="success" size="sm">
                      <Icon icon={GitBranch} size={14} /> {t(language, "addProject.gitRepo")}
                    </Badge>
                  ) : (
                    <Badge variant="secondary" size="sm">{t(language, "addProject.plainDir")}</Badge>
                  )}
                  {browse.workbenchInitialized && (
                    <Badge variant="info" size="sm">{t(language, "addProject.initialized")}</Badge>
                  )}
                  {browse.parentPath && (
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      onClick={() => void browseDir(browse.parentPath!)}
                    >
                      {t(language, "addProject.parent")}
                    </Button>
                  )}
                </div>
              </div>
              <ScrollArea className="browse-entries h-auto" viewportProps={{ className: "max-h-[210px]" }} overscrollContain>
                {browse.entries.length === 0 ? (
                  <div className="muted xs p-2.5">
                    {t(language, "addProject.noSubdirs")}
                  </div>
                ) : (
                  browse.entries.map((e) => (
                    <div key={e.path} className="browse-entry" onClick={() => void browseDir(e.path)}>
                      <span className="browse-entry-name">
                        <Icon icon={Folder} size={14} /> {e.name}
                      </span>
                      <span className="flex gap-1.5">
                        {e.isGitRepo && <Badge variant="success" size="sm">git</Badge>}
                        {e.workbenchInitialized && <Badge variant="info" size="sm">wb</Badge>}
                      </span>
                    </div>
                  ))
                )}
              </ScrollArea>
            </>
          ) : (
            <div className="muted xs p-3">
              {t(language, "addProject.loading")}
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-2.5">
          <div className="min-w-44 flex-1">
            <Label htmlFor="add-project-name" className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "addProject.nameLabel")}
            </Label>
            <Input
              id="add-project-name"
              value={m.nameInput}
              placeholder={t(language, "addProject.namePlaceholder")}
              onChange={(e) =>
                setModal((prev) => (prev?.kind === "add_project" ? { ...prev, nameInput: e.target.value } : prev))
              }
            />
          </div>
          <div className="min-w-44 flex-1">
            <Label htmlFor="add-project-privacy" className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "addProject.privacyLabel")}
            </Label>
            <SimpleSelect
              id="add-project-privacy"
              className="w-full"
              value={m.initPrivacy}
              onValueChange={(next) =>
                setModal((prev) =>
                  prev?.kind === "add_project"
                    ? { ...prev, initPrivacy: next as PrivacyMode | "none" }
                    : prev,
                )
              }
              options={[
                { value: "local", label: t(language, "addProject.privacyLocal") },
                { value: "tracked", label: t(language, "addProject.privacyTracked") },
                { value: "none", label: t(language, "addProject.privacyNone") },
              ]}
            />
          </div>
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button variant="ghost" type="button" onClick={close}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="submit-add-project-btn"
          disabled={busy}
          onAction={submitAddProject}
        >
          {t(language, "addProject.submit")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}
