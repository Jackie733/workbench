import { AlertTriangle, Check, Globe, Trash2 } from "lucide-react";
import type { OutputLanguage } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import type { ModalState } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";

type RoutingModalUpdater = (updater: (prev: Extract<ModalState, { kind: "routing" }>) => Extract<ModalState, { kind: "routing" }>) => void;

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";
const sectionTitle = "flex items-center gap-2 text-sm font-semibold";

export function GlobalSettingsSection({
  language,
  hubLangValue,
  giteeTokenValue,
  clearGiteeToken,
  giteeTokenConfigured,
  giteeTokenMasked,
  updateModal,
}: {
  language: UiLanguage;
  hubLangValue: OutputLanguage;
  giteeTokenValue: string;
  clearGiteeToken?: boolean;
  giteeTokenConfigured: boolean;
  giteeTokenMasked?: string | null;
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
          <div>
            <div className="mb-1 flex items-center justify-between gap-1.5">
              <Label
                className="text-xs text-muted-foreground font-normal"
                htmlFor="hub-gitee-token-input"
                title={t(language, "gitee.tokenTooltip")}
              >
                {t(language, "gitee.tokenLabel")}
              </Label>
              <Badge
                variant={
                  clearGiteeToken
                    ? "secondary"
                    : giteeTokenConfigured
                      ? "success"
                      : "warning"
                }
                size="sm"
                data-testid="hub-gitee-token-status"
              >
                <Icon
                  icon={
                    clearGiteeToken
                      ? Trash2
                      : giteeTokenConfigured
                        ? Check
                        : AlertTriangle
                  }
                  size={14}
                />{" "}
                {clearGiteeToken
                  ? t(language, "gitee.tokenClearOnSave")
                  : giteeTokenConfigured
                    ? t(language, "gitee.tokenConfigured", { masked: giteeTokenMasked ?? "••••" })
                    : t(language, "gitee.tokenUnconfigured")}
              </Badge>
            </div>
            <div className="flex gap-1.5">
              <Input
                id="hub-gitee-token-input"
                type="password"
                className="flex-1"
                data-testid="hub-gitee-token-input"
                value={giteeTokenValue}
                placeholder={
                  giteeTokenConfigured
                    ? t(language, "gitee.tokenPlaceholderReplace")
                    : t(language, "gitee.tokenPlaceholderNew")
                }
                onChange={(e) =>
                  updateModal((prev) => ({ ...prev, giteeTokenDraft: e.target.value, clearGiteeToken: false }))
                }
              />
              {giteeTokenConfigured && !clearGiteeToken && (
                <Button
                  variant="outline"
                  type="button"
                  data-testid="hub-gitee-token-clear"
                  onClick={() =>
                    updateModal((prev) => ({ ...prev, giteeTokenDraft: "", clearGiteeToken: true }))
                  }
                >
                  {t(language, "gitee.tokenClear")}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
