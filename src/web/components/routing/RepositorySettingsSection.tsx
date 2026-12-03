import { AlertTriangle, Check, GitBranch, Globe } from "lucide-react";
import type { GiteeEnvironmentStatus } from "../../../core/gitee.ts";
import type { GitHubEnvironmentStatus } from "../../../core/github.ts";
import type { GitRemoteProvider, OutputLanguage } from "../../../core/types.ts";
import { formatGiteeStatusReason, formatGitHubStatusReason, t, type UiLanguage } from "../../i18n.ts";
import type { ModalState } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";

type RoutingModalUpdater = (updater: (prev: Extract<ModalState, { kind: "routing" }>) => Extract<ModalState, { kind: "routing" }>) => void;

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";
const sectionTitle = "flex items-center gap-2 text-sm font-semibold";

export function RepositorySettingsSection({
  language,
  projectName,
  savedHubLang,
  projLangValue,
  projProviderValue,
  ghRepoValue,
  ghBaseValue,
  ghAutoCreateValue,
  ghAutoSyncValue,
  giteeRepoValue,
  giteeEnterpriseValue,
  giteeBaseValue,
  githubStatus,
  giteeStatus,
  giteeTokenConfigured,
  updateModal,
}: {
  language: UiLanguage;
  projectName: string;
  savedHubLang: OutputLanguage;
  projLangValue: OutputLanguage | "inherit";
  projProviderValue: GitRemoteProvider;
  ghRepoValue: string;
  ghBaseValue: string;
  ghAutoCreateValue: boolean;
  ghAutoSyncValue: boolean;
  giteeRepoValue: string;
  giteeEnterpriseValue: string;
  giteeBaseValue: string;
  githubStatus?: GitHubEnvironmentStatus;
  giteeStatus?: GiteeEnvironmentStatus;
  giteeTokenConfigured: boolean;
  updateModal: RoutingModalUpdater;
}) {
  return (
    <div data-testid="settings-pane-repository" className="space-y-3">
      <div className={sectionCard}>
        <div className="space-y-1">
          <h3 className={sectionTitle}>
            <Icon icon={Globe} size={16} />
            {t(language, "routing.projectLangTitle")}
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(language, "routing.outputLanguageCallout")}
          </p>
        </div>
        <div>
          <Label className="mb-1 block text-xs text-muted-foreground font-normal">
            {t(language, "routing.projectLangLabel", { name: projectName })}
          </Label>
          <SimpleSelect
            size="sm"
            className="w-full"
            data-testid="project-output-language-select"
            value={projLangValue}
            onValueChange={(next) =>
              updateModal((prev) => ({ ...prev, projLangDraft: next as OutputLanguage | "inherit" }))
            }
            options={[
              { value: "inherit", label: t(language, "routing.inheritHub", { lang: savedHubLang }) },
              { value: "zh-CN", label: t(language, "init.langZh") },
              { value: "en", label: t(language, "init.langEn") },
              { value: "auto", label: t(language, "routing.langAuto") },
            ]}
          />
        </div>
      </div>

      <div className={sectionCard}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className={sectionTitle}>
              <Icon icon={GitBranch} size={16} />
              {t(language, "gitee.providerTitle")}
            </h3>
            <SegmentedControl
              size="sm"
              aria-label={t(language, "gitee.providerTitle")}
              render={
                <RadioGroupPrimitive
                  className="flex items-center"
                  value={projProviderValue}
                  onValueChange={(next) => {
                    if (next === "github" || next === "gitee") {
                      updateModal((prev) => ({ ...prev, projProviderDraft: next }));
                    }
                  }}
                />
              }
            >
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="github" data-testid="project-provider-github" />}
              >
                GitHub
              </SegmentedControlItem>
              <SegmentedControlItem
                render={<RadioPrimitive.Root value="gitee" data-testid="project-provider-gitee" />}
              >
                Gitee
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
          {projProviderValue === "gitee"
            ? giteeStatus && (
                <Badge
                  variant={giteeStatus.ready ? "success" : "warning"}
                  size="sm"
                  data-testid="project-provider-status"
                >
                  <Icon icon={giteeStatus.ready ? Check : AlertTriangle} size={14} />
                  {giteeStatus.ready
                    ? t(language, "gitee.statusReady", { account: giteeStatus.account ?? "authenticated" })
                    : formatGiteeStatusReason(language, giteeStatus)}
                </Badge>
              )
            : githubStatus && (
                <Badge
                  variant={githubStatus.ready ? "success" : "warning"}
                  size="sm"
                  data-testid="project-provider-status"
                >
                  <Icon icon={githubStatus.ready ? Check : AlertTriangle} size={14} />
                  {githubStatus.ready
                    ? t(language, "gitee.statusGhReady", { account: githubStatus.account ?? "authenticated" })
                    : formatGitHubStatusReason(language, githubStatus)}
                </Badge>
              )}
        </div>

        {projProviderValue === "gitee" ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_150px]">
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "gitee.repoLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid="project-gitee-repo-input"
                  value={giteeRepoValue}
                  placeholder="owner/repo"
                  onChange={(e) => updateModal((prev) => ({ ...prev, giteeRepoDraft: e.target.value }))}
                />
              </div>
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "gitee.enterpriseLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid="project-gitee-enterprise-input"
                  value={giteeEnterpriseValue}
                  onChange={(e) => updateModal((prev) => ({ ...prev, giteeEnterpriseDraft: e.target.value }))}
                />
              </div>
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "gitee.baseBranchLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid="project-gitee-base-input"
                  value={giteeBaseValue}
                  placeholder="master"
                  onChange={(e) => updateModal((prev) => ({ ...prev, giteeBaseBranchDraft: e.target.value }))}
                />
              </div>
            </div>
            {!giteeTokenConfigured && (
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="goto-global-gitee-token-btn"
                  onClick={() => updateModal((prev) => ({ ...prev, tab: "global" }))}
                >
                  {t(language, "routing.gotoGlobalToken")}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="mb-1.5 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_180px]">
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "gitee.ghRepoLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid="project-github-repo-input"
                  value={ghRepoValue}
                  placeholder="owner/repo"
                  onChange={(e) => updateModal((prev) => ({ ...prev, ghRepoDraft: e.target.value }))}
                />
              </div>
              <div>
                <Label className="mb-1 block text-xs text-muted-foreground font-normal">
                  {t(language, "gitee.baseBranchLabel")}
                </Label>
                <Input
                  size="sm"
                  data-testid="project-github-base-input"
                  value={ghBaseValue}
                  placeholder="main"
                  onChange={(e) => updateModal((prev) => ({ ...prev, ghBaseBranchDraft: e.target.value }))}
                />
              </div>
            </div>
            <div className="mt-4 grid gap-3 border-t pt-3">
              <Label className="flex items-center gap-2 text-[13px] font-normal">
                <Checkbox
                  data-testid="project-github-autocreate"
                  checked={ghAutoCreateValue}
                  onCheckedChange={(checked) =>
                    updateModal((prev) => ({ ...prev, ghAutoCreateDraft: Boolean(checked) }))
                  }
                />
                <span>{t(language, "routing.ghAutoCreate")}</span>
              </Label>
              <Label className="flex items-center gap-2 text-[13px] font-normal">
                <Checkbox
                  data-testid="project-github-autosync"
                  checked={ghAutoSyncValue}
                  onCheckedChange={(checked) =>
                    updateModal((prev) => ({ ...prev, ghAutoSyncDraft: Boolean(checked) }))
                  }
                />
                <span>{t(language, "routing.ghAutoSync")}</span>
              </Label>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
