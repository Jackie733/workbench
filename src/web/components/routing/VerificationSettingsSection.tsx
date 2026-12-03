import { Folder, ShieldCheck } from "lucide-react";
import type { ProjectContextSummary } from "../../../core/context.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import type { ModalState } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

type RoutingModalUpdater = (updater: (prev: Extract<ModalState, { kind: "routing" }>) => Extract<ModalState, { kind: "routing" }>) => void;

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";
const sectionTitle = "flex items-center gap-2 text-sm font-semibold";

export function VerificationSettingsSection({
  language,
  context,
  fastCmdValue,
  fullCmdValue,
  autoScreenshotsValue,
  worktreeEnabledValue,
  worktreeSetupScriptValue,
  worktreeCopyFilesValue,
  worktreePreviewCommandValue,
  updateModal,
}: {
  language: UiLanguage;
  context?: ProjectContextSummary;
  fastCmdValue: string;
  fullCmdValue: string;
  autoScreenshotsValue: boolean;
  worktreeEnabledValue: boolean;
  worktreeSetupScriptValue: string;
  worktreeCopyFilesValue: string;
  worktreePreviewCommandValue: string;
  updateModal: RoutingModalUpdater;
}) {
  return (
    <div data-testid="settings-pane-verification" className="space-y-3">
      <div className={sectionCard}>
        <div className="grid gap-3">
          <h3 className={sectionTitle}>
            <Icon icon={ShieldCheck} size={16} />
            {t(language, "routing.verificationTitle")}
          </h3>
          <Label className="flex items-start gap-2 text-xs leading-relaxed font-normal">
            <Checkbox
              data-testid="project-auto-screenshots"
              checked={autoScreenshotsValue}
              onCheckedChange={(checked) =>
                updateModal((prev) => ({ ...prev, autoScreenshotsDraft: Boolean(checked) }))
              }
            />
            <span>{t(language, "routing.autoScreenshotsLabel")}</span>
          </Label>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "routing.fastCmdLabel")}
            </Label>
            <Input
              size="sm"
              data-testid="project-fast-cmd-input"
              value={fastCmdValue}
              placeholder={context?.fastCommand ?? t(language, "routing.fastCmdPlaceholder")}
              onChange={(e) => updateModal((prev) => ({ ...prev, fastCmdDraft: e.target.value }))}
            />
          </div>
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "routing.fullCmdLabel")}
            </Label>
            <Input
              size="sm"
              data-testid="project-full-cmd-input"
              value={fullCmdValue}
              placeholder={context?.fullCommand ?? t(language, "routing.fullCmdPlaceholder")}
              onChange={(e) => updateModal((prev) => ({ ...prev, fullCmdDraft: e.target.value }))}
            />
          </div>
        </div>
      </div>

      <div className={sectionCard}>
        <div className="grid gap-3">
          <h3 className={sectionTitle}>
            <Icon icon={Folder} size={16} />
            {t(language, "routing.worktreeTitle")}
          </h3>
          <Label className="flex items-start gap-2 text-xs leading-relaxed font-normal">
            <Checkbox
              data-testid="project-worktree-enabled"
              checked={worktreeEnabledValue}
              onCheckedChange={(checked) =>
                updateModal((prev) => ({ ...prev, worktreeEnabledDraft: Boolean(checked) }))
              }
            />
            <span>{t(language, "routing.worktreeEnabledLabel")}</span>
          </Label>
          {!worktreeEnabledValue && (
            <p className="text-xs text-muted-foreground">{t(language, "routing.worktreeDisabledHint")}</p>
          )}
        </div>
        <div className={worktreeEnabledValue ? "space-y-3" : "space-y-3 opacity-60"}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                {t(language, "routing.worktreeSetupScriptLabel")}
              </Label>
              <Input
                size="sm"
                disabled={!worktreeEnabledValue}
                data-testid="project-worktree-setup-script"
                value={worktreeSetupScriptValue}
                placeholder={t(language, "routing.worktreeSetupScriptPlaceholder")}
                onChange={(e) => updateModal((prev) => ({ ...prev, worktreeSetupScriptDraft: e.target.value }))}
              />
            </div>
            <div>
              <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                {t(language, "routing.worktreeCopyFilesLabel")}
              </Label>
              <Input
                size="sm"
                disabled={!worktreeEnabledValue}
                data-testid="project-worktree-copy-files"
                value={worktreeCopyFilesValue}
                placeholder={t(language, "routing.worktreeCopyFilesPlaceholder")}
                onChange={(e) => updateModal((prev) => ({ ...prev, worktreeCopyFilesDraft: e.target.value }))}
              />
            </div>
          </div>
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "routing.worktreePreviewCommandLabel")}
            </Label>
            <Input
              size="sm"
              disabled={!worktreeEnabledValue}
              data-testid="project-worktree-preview-command"
              value={worktreePreviewCommandValue}
              placeholder={t(language, "routing.worktreePreviewCommandPlaceholder")}
              onChange={(e) => updateModal((prev) => ({ ...prev, worktreePreviewCommandDraft: e.target.value }))}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
