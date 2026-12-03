import { Globe } from "lucide-react";
import type { OutputLanguage } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import type { ModalState } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";

type RoutingModalUpdater = (updater: (prev: Extract<ModalState, { kind: "routing" }>) => Extract<ModalState, { kind: "routing" }>) => void;

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";
const sectionTitle = "flex items-center gap-2 text-sm font-semibold";

export function GlobalSettingsSection({
  language,
  hubLangValue,
  updateModal,
}: {
  language: UiLanguage;
  hubLangValue: OutputLanguage;
  updateModal: RoutingModalUpdater;
}) {
  return (
    <div data-testid="settings-pane-global" className="space-y-3">
      <div className={sectionCard}>
        <div className="space-y-1">
          <h3 className={sectionTitle}>
            <Icon icon={Globe} size={16} />
            {t(language, "routing.global")}
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(language, "routing.outputLanguageCallout")}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-4">
          <div>
            <Label className="mb-1 block text-xs text-muted-foreground font-normal">
              {t(language, "routing.hubLangLabel")}
            </Label>
            <SimpleSelect
              className="w-full"
              data-testid="hub-output-language-select"
              value={hubLangValue}
              onValueChange={(next) =>
                updateModal((prev) => ({ ...prev, hubLangDraft: next as OutputLanguage }))
              }
              options={[
                { value: "zh-CN", label: t(language, "routing.langZhDefault") },
                { value: "en", label: t(language, "init.langEn") },
                { value: "auto", label: t(language, "routing.langAuto") },
              ]}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
