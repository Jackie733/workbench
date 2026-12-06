import { Folder, GitBranch, Globe, Layers, RefreshCw, Settings, ShieldCheck } from "lucide-react";
import { DEFAULT_PROJECT_ROUTING, type ExecutionAutonomyMode, type GitRemoteProvider, type OutputLanguage } from "../../core/types.ts";
import type { ModelTarget, RoutingConfig } from "../../hub/types.ts";
import { api } from "../api.ts";
import { t, type MessageKey } from "../i18n.ts";
import {
  resolveEffectiveRouting,
  runBusy,
  useGiteeStatusQuery,
  useGitHubStatusQuery,
  useHubStateQuery,
  useProjectQuery,
} from "../queries.ts";
import type { ModalState, SettingsTab } from "../state.ts";
import { useDraftStore } from "../stores/draftStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { ModalShell } from "./Primitives.tsx";
import { GlobalSettingsSection } from "./routing/GlobalSettingsSection.tsx";
import { RepositorySettingsSection } from "./routing/RepositorySettingsSection.tsx";
import { RoutingRoleCards } from "./routing/RoutingRoleCards.tsx";
import { VerificationSettingsSection } from "./routing/VerificationSettingsSection.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "./ui/dialog.tsx";
import { Label } from "./ui/label.tsx";
import { Radio, RadioGroup } from "./ui/radio-group.tsx";

type RoutingModalData = Extract<ModalState, { kind: "routing" }>;
type ResolvedSection = "routing" | "verification" | "repository" | "global";

const sectionCard = "min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5";

function resolveSettingsSection(tab?: SettingsTab): ResolvedSection {
  if (tab === "verification") return "verification";
  if (tab === "repository" || tab === "project") return "repository";
  if (tab === "global") return "global";
  return "routing";
}

function isVerificationDirty(lm: RoutingModalData): boolean {
  return (
    lm.fastCmdDraft !== undefined ||
    lm.fullCmdDraft !== undefined ||
    lm.autoScreenshotsDraft !== undefined ||
    lm.worktreeEnabledDraft !== undefined ||
    lm.worktreeSetupScriptDraft !== undefined ||
    lm.worktreeCopyFilesDraft !== undefined ||
    lm.worktreePreviewCommandDraft !== undefined
  );
}

function isRepositoryDirty(lm: RoutingModalData): boolean {
  return (
    lm.projLangDraft !== undefined ||
    lm.projProviderDraft !== undefined ||
    lm.ghRepoDraft !== undefined ||
    lm.ghBaseBranchDraft !== undefined ||
    lm.ghAutoCreateDraft !== undefined ||
    lm.ghAutoSyncDraft !== undefined ||
    lm.giteeRepoDraft !== undefined ||
    lm.giteeEnterpriseDraft !== undefined ||
    lm.giteeBaseBranchDraft !== undefined
  );
}

function isHubDirty(lm: RoutingModalData, savedHubLang: OutputLanguage): boolean {
  return lm.hubLangDraft !== undefined && lm.hubLangDraft !== savedHubLang;
}

const SECTION_META: Record<
  ResolvedSection,
  {
    labelKey: MessageKey;
    descKey: MessageKey;
    icon: typeof Layers;
    scope: "project" | "hub";
  }
> = {
  routing: {
    labelKey: "routing.tab.routing",
    descKey: "routing.sectionDesc.routing",
    icon: Layers,
    scope: "project",
  },
  verification: {
    labelKey: "routing.tab.verification",
    descKey: "routing.sectionDesc.verification",
    icon: ShieldCheck,
    scope: "project",
  },
  repository: {
    labelKey: "routing.tab.repository",
    descKey: "routing.sectionDesc.repository",
    icon: GitBranch,
    scope: "project",
  },
  global: {
    labelKey: "routing.tab.global",
    descKey: "routing.sectionDesc.global",
    icon: Globe,
    scope: "hub",
  },
};

const PROJECT_NAV_SECTIONS: ResolvedSection[] = ["routing", "verification", "repository"];
const HUB_NAV_SECTIONS: ResolvedSection[] = ["global"];

export function RoutingSettingsModal({
  modal: m,
  onClose,
}: {
  modal: RoutingModalData;
  onClose: () => void;
}) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setModal = useUiStore((s) => s.setModal);
  const closeModal = useUiStore((s) => s.closeModal);
  const showToastKey = useUiStore((s) => s.showToastKey);

  const { data: hub } = useHubStateQuery();
  const noHubProject = Boolean(hub?.hubMode && hub.projects.length === 0);
  const { data: project } = useProjectQuery(activeProjectId);
  const { data: githubStatus } = useGitHubStatusQuery(
    activeProjectId,
    Boolean(!noHubProject && project?.initialized),
  );
  const { data: giteeStatus } = useGiteeStatusQuery(
    activeProjectId,
    Boolean(!noHubProject && project?.initialized),
  );

  const isGiteeProject = project?.remoteProvider === "gitee" || Boolean(project?.project?.gitee);
  const harnesses = hub?.harnesses ?? [];
  const routing = resolveEffectiveRouting(project);
  const section = resolveSettingsSection(m.tab);
  const cfg = m.draft ?? routing;

  const hubLangValue = m.hubLangDraft ?? hub?.outputLanguage ?? "zh-CN";
  const savedHubLang = hub?.outputLanguage ?? "zh-CN";
  const projLangValue = m.projLangDraft ?? project?.project?.outputLanguage ?? "inherit";
  const projProviderValue: GitRemoteProvider = m.projProviderDraft ?? (isGiteeProject ? "gitee" : "github");
  const ghRepoValue = m.ghRepoDraft ?? project?.project?.github?.repo ?? githubStatus?.repo ?? "";
  const ghBaseValue =
    m.ghBaseBranchDraft ?? project?.project?.github?.defaultBaseBranch ?? githubStatus?.defaultBaseBranch ?? "main";
  const ghAutoCreateValue = m.ghAutoCreateDraft ?? Boolean(project?.project?.github?.autoCreateIssue);
  const ghAutoSyncValue = m.ghAutoSyncDraft ?? (project?.project?.github?.autoSyncIssue ?? true);
  const giteeRepoValue = m.giteeRepoDraft ?? project?.project?.gitee?.repo ?? giteeStatus?.repo ?? "";
  const giteeEnterpriseValue =
    m.giteeEnterpriseDraft ?? project?.project?.gitee?.enterprise ?? giteeStatus?.enterprise ?? "";
  const giteeBaseValue =
    m.giteeBaseBranchDraft ?? project?.project?.gitee?.defaultBaseBranch ?? giteeStatus?.defaultBaseBranch ?? "master";
  const fastCmdValue = m.fastCmdDraft ?? project?.project?.verification?.fastCommand ?? "";
  const fullCmdValue = m.fullCmdDraft ?? project?.project?.verification?.fullCommand ?? "";
  const existingAutoScreenshots = project?.project?.verification?.autoScreenshots;
  const autoScreenshotsValue = m.autoScreenshotsDraft ?? existingAutoScreenshots === true;
  const existingWorktreeEnabled = project?.project?.worktree?.enabled;
  const worktreeEnabledValue = m.worktreeEnabledDraft ?? existingWorktreeEnabled !== false;
  const worktreeSetupScriptValue = m.worktreeSetupScriptDraft ?? project?.project?.worktree?.setupScript ?? "";
  const worktreeCopyFilesValue =
    m.worktreeCopyFilesDraft ?? (project?.project?.worktree?.copyFiles ?? []).join(", ");
  const worktreePreviewCommandValue =
    m.worktreePreviewCommandDraft ?? project?.project?.worktree?.previewCommand ?? "";

  const updateModal = (updater: (prev: RoutingModalData) => RoutingModalData) => {
    setModal((prev) => (prev?.kind === "routing" ? updater(prev) : prev));
  };

  const updateDraft = (updater: (base: RoutingConfig) => RoutingConfig) => {
    updateModal((prev) => {
      const base = prev.draft ?? routing;
      if (!base) return prev;
      return { ...prev, draft: updater(base) };
    });
  };

  const refreshHarnesses = async () => {
    const res = await runBusy(() => api.refreshHarnesses());
    if (res) {
      showToastKey("routing.refreshedModels");
    }
  };

  const routingDirty = Boolean(m.draft && routing && JSON.stringify(m.draft) !== JSON.stringify(routing));
  const verificationDirty = isVerificationDirty(m);
  const repositoryDirty = isRepositoryDirty(m);
  const globalDirty = isHubDirty(m, savedHubLang);

  const sectionDirtyMap: Record<ResolvedSection, boolean> = {
    routing: routingDirty,
    verification: verificationDirty,
    repository: repositoryDirty,
    global: globalDirty,
  };

  const dirtySectionLabels = (["routing", "verification", "repository", "global"] as ResolvedSection[])
    .filter((id) => sectionDirtyMap[id])
    .map((id) => t(language, SECTION_META[id].labelKey));

  const saveAll = async () => {
    const requestProjectId = useUiStore.getState().activeProjectId;
    const modalInstanceId = useUiStore.getState().modalInstanceId;
    const snapModal = useUiStore.getState().modal;
    const lm = snapModal?.kind === "routing" ? snapModal : m;
    const currentSection = resolveSettingsSection(lm.tab);
    const latestCfg = lm.draft ?? routing;

    const shouldSaveHub = lm.hubLangDraft !== undefined;
    const projectDraftDirty = isVerificationDirty(lm) || isRepositoryDirty(lm);
    const routingChanged = Boolean(lm.draft && routing && JSON.stringify(lm.draft) !== JSON.stringify(routing));

    const projectInitialized = !noHubProject && Boolean(project?.initialized);
    const saveHub = shouldSaveHub;
    const saveProject =
      projectInitialized &&
      (projectDraftDirty ||
        (!saveHub && !routingChanged && (currentSection === "verification" || currentSection === "repository")));
    const saveRoute =
      projectInitialized &&
      Boolean(latestCfg) &&
      (routingChanged || (!saveHub && !saveProject && currentSection === "routing"));

    const res = await runBusy(async () => {
      if (saveHub) {
        await api.updateHubPreferences(
          lm.hubLangDraft !== undefined ? { outputLanguage: lm.hubLangDraft } : {},
        );
      }

      if (saveProject && project) {
        const latestProjLang = lm.projLangDraft ?? project.project?.outputLanguage ?? "inherit";
        const latestProjProvider: GitRemoteProvider = lm.projProviderDraft ?? (isGiteeProject ? "gitee" : "github");
        const latestGhRepo = lm.ghRepoDraft ?? project.project?.github?.repo ?? githubStatus?.repo ?? "";
        const latestGhBase =
          lm.ghBaseBranchDraft ?? project.project?.github?.defaultBaseBranch ?? githubStatus?.defaultBaseBranch ?? "main";
        const latestGhAutoCreate = lm.ghAutoCreateDraft ?? Boolean(project.project?.github?.autoCreateIssue);
        const latestGhAutoSync = lm.ghAutoSyncDraft ?? (project.project?.github?.autoSyncIssue ?? true);
        const latestGiteeRepo = lm.giteeRepoDraft ?? project.project?.gitee?.repo ?? giteeStatus?.repo ?? "";
        const latestGiteeEnterprise =
          lm.giteeEnterpriseDraft ?? project.project?.gitee?.enterprise ?? giteeStatus?.enterprise ?? "";
        const latestGiteeBase =
          lm.giteeBaseBranchDraft ??
          project.project?.gitee?.defaultBaseBranch ??
          giteeStatus?.defaultBaseBranch ??
          "master";
        const latestFastCmd = lm.fastCmdDraft ?? project.project?.verification?.fastCommand ?? "";
        const latestFullCmd = lm.fullCmdDraft ?? project.project?.verification?.fullCommand ?? "";
        const latestWtEnabled = lm.worktreeEnabledDraft ?? existingWorktreeEnabled !== false;
        const latestWtScript = (lm.worktreeSetupScriptDraft ?? project.project?.worktree?.setupScript ?? "").trim();
        const latestWtPreview = (lm.worktreePreviewCommandDraft ?? project.project?.worktree?.previewCommand ?? "").trim();
        const latestWtFilesRaw =
          lm.worktreeCopyFilesDraft ?? (project.project?.worktree?.copyFiles ?? []).join(", ");
        const latestWtFiles = latestWtFilesRaw
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean);

        await api.updateProjectSettings(
          {
            outputLanguage: latestProjLang,
            verification: {
              fastCommand: latestFastCmd.trim(),
              fullCommand: latestFullCmd.trim(),
              ...(lm.autoScreenshotsDraft !== undefined
                ? { autoScreenshots: lm.autoScreenshotsDraft }
                : existingAutoScreenshots !== undefined
                  ? { autoScreenshots: existingAutoScreenshots }
                  : {}),
            },
            worktree: {
              enabled: latestWtEnabled,
              setupScript: latestWtScript,
              previewCommand: latestWtPreview,
              copyFiles: latestWtFiles,
            },
            ...(latestProjProvider === "gitee"
              ? {
                  gitee: {
                    repo: latestGiteeRepo.trim(),
                    enterprise: latestGiteeEnterprise.trim(),
                    defaultBaseBranch: latestGiteeBase.trim() || "master",
                  },
                  github: null,
                }
              : {
                  github: {
                    repo: latestGhRepo.trim(),
                    defaultBaseBranch: latestGhBase.trim() || "main",
                    autoCreateIssue: latestGhAutoCreate,
                    autoSyncIssue: latestGhAutoSync,
                  },
                  gitee: null,
                }),
          },
          requestProjectId,
        );
      }

      if (saveRoute && latestCfg) {
        await api.saveRouting(latestCfg, requestProjectId);
      }

      return { saveRoute, saveProject, saveHub };
    });

    if (res) {
      if (res.saveRoute && useUiStore.getState().activeProjectId === requestProjectId) {
        useDraftStore.getState().clearRunnerOverrides();
      }
      // A later draft must survive the response for the snapshot saved above.
      if (
        useUiStore.getState().activeProjectId === requestProjectId &&
        useUiStore.getState().modal === lm
      ) {
        closeModal(modalInstanceId);
      }
      showToastKey(
        res.saveHub && !res.saveProject && !res.saveRoute ? "routing.savedGlobal" : "routing.savedSettings",
      );
    }
  };

  const firstInstalledTarget = (): ModelTarget => {
    for (const h of harnesses) {
      if (h.installed && h.models.length > 0) {
        return { harness: h.id, model: h.models[0]!.id };
      }
    }
    return { ...DEFAULT_PROJECT_ROUTING.defaultLead.primary };
  };

  const renderNavButton = (id: ResolvedSection) => {
    const meta = SECTION_META[id];
    const active = section === id;
    const dirty = sectionDirtyMap[id];
    return (
      <button
        key={id}
        type="button"
        data-testid={`settings-tab-${id}`}
        aria-current={active ? "page" : undefined}
        onClick={() => updateModal((prev) => ({ ...prev, tab: id }))}
        className={`flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors md:w-full ${
          active
            ? "bg-background text-foreground shadow-xs ring-1 ring-border"
            : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Icon icon={meta.icon} size={14} className="shrink-0" />
          <span className="truncate">{t(language, meta.labelKey)}</span>
        </span>
        {dirty && <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />}
      </button>
    );
  };

  const activeMeta = SECTION_META[section];
  const projectUnready = activeMeta.scope === "project" && (noHubProject || !project?.initialized);

  return (
    <ModalShell
      onClose={onClose}
      wide
      testId="routing-modal"
      hasExplicitTitle
      className="sm:max-w-4xl h-[min(740px,85vh)] [&_[data-slot=dialog-panel]]:p-4 sm:[&_[data-slot=dialog-panel]]:p-5 [&_[data-slot=dialog-footer]]:flex-row [&_[data-slot=dialog-footer]]:items-center [&_[data-slot=dialog-footer]]:justify-between [&_[data-slot=dialog-footer]]:bg-background [&_[data-slot=dialog-footer]]:py-3"
    >
      <DialogHeader className="shrink-0 border-b px-4 pt-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5 pe-8">
          <DialogTitle className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg border bg-muted">
              <Icon icon={Settings} size={16} />
            </span>
            <span className="truncate">{t(language, "routing.title")}</span>
          </DialogTitle>
          {!noHubProject && project?.project?.name && (
            <Badge variant="secondary" size="sm" className="max-w-[160px] shrink-0 truncate font-normal">
              <Icon icon={Folder} size={14} />
              <span className="truncate">{project.project.name}</span>
            </Badge>
          )}
        </div>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        <nav
          aria-label={t(language, "routing.scopeAria")}
          className="shrink-0 overflow-x-auto border-b bg-muted/25 px-3 py-2 md:w-48 md:overflow-y-auto md:border-b-0 md:border-e md:p-3"
        >
          <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-4">
            <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-1">
              <span className="hidden px-2.5 text-xs font-medium text-muted-foreground md:block">
                {t(language, "routing.navGroup.project")}
              </span>
              {PROJECT_NAV_SECTIONS.map(renderNavButton)}
            </div>
            <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-1">
              <span className="hidden px-2.5 text-xs font-medium text-muted-foreground md:block">
                {t(language, "routing.navGroup.hub")}
              </span>
              {HUB_NAV_SECTIONS.map(renderNavButton)}
            </div>
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted/40">
          <DialogPanel className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <h2 className="text-sm font-semibold">{t(language, activeMeta.labelKey)}</h2>
                <p className="text-xs text-muted-foreground">{t(language, activeMeta.descKey)}</p>
              </div>
              {section === "routing" && (
                <AsyncButton
                  variant="outline"
                  size="xs"
                  type="button"
                  data-testid="refresh-harnesses-btn"
                  disabled={busy}
                  onAction={refreshHarnesses}
                >
                  <Icon icon={RefreshCw} size={14} />
                  {t(language, "routing.refreshHarnesses")}
                </AsyncButton>
              )}
            </div>

            {projectUnready ? (
              <div className="rounded-lg border border-dashed bg-background p-6 text-center text-xs text-muted-foreground">
                {section === "routing" ? t(language, "routing.uninitializedHint") : t(language, "routing.projectEmpty")}
              </div>
            ) : section === "routing" ? (
              !cfg ? (
                <div className="rounded-lg border border-dashed bg-background p-6 text-center text-xs text-muted-foreground">
                  {t(language, "routing.uninitializedHint")}
                </div>
              ) : (
                <div data-testid="settings-pane-routing" className="space-y-4">
                  <RoutingRoleCards
                    cfg={cfg}
                    harnesses={harnesses}
                    language={language}
                    updateDraft={updateDraft}
                    firstInstalledTarget={firstInstalledTarget}
                  />

                  <div className={sectionCard}>
                    <h3 className="text-sm font-semibold">{t(language, "routing.automationTitle")}</h3>
                    <div className="grid gap-3">
                      <Label className="flex items-center gap-2 text-[13px] font-normal">
                        <Checkbox
                          data-testid="routing-auto-review-checkbox"
                          checked={cfg.autoReview !== false}
                          onCheckedChange={(checked) =>
                            updateDraft((base) => ({ ...base, autoReview: Boolean(checked) }))
                          }
                        />
                        <span>{t(language, "routing.autoReviewLabel")}</span>
                      </Label>
                      <Label className="flex items-center gap-2 text-[13px] font-normal">
                        <Checkbox
                          data-testid="routing-auto-heal-checkbox"
                          checked={cfg.autoHeal !== false}
                          onCheckedChange={(checked) =>
                            updateDraft((base) => ({ ...base, autoHeal: Boolean(checked) }))
                          }
                        />
                        <span>{t(language, "routing.autoHealLabel")}</span>
                      </Label>
                      <Label className="flex items-center gap-2 text-[13px] font-normal">
                        <Checkbox
                          data-testid="routing-turbo-mode-checkbox"
                          checked={cfg.speedProfile === "turbo"}
                          onCheckedChange={(checked) =>
                            updateDraft((base) => ({
                              ...base,
                              speedProfile: checked ? "turbo" : "standard",
                            }))
                          }
                        />
                        <span>{t(language, "routing.turboModeLabel")}</span>
                      </Label>
                    </div>
                  </div>

                  <div className={sectionCard} data-testid="routing-autonomy-section">
                    <h3 className="text-sm font-semibold">{t(language, "routing.autonomyTitle")}</h3>
                    <RadioGroup
                      className="gap-2"
                      value={cfg.autonomyMode ?? "sandbox_auto"}
                      onValueChange={(next) =>
                        updateDraft((base) => ({
                          ...base,
                          autonomyMode: next as ExecutionAutonomyMode,
                        }))
                      }
                    >
                      {(
                        [
                          {
                            value: "sandbox_auto",
                            titleKey: "routing.autonomySandboxAuto",
                            descKey: "routing.autonomySandboxAutoDesc",
                          },
                          {
                            value: "full_auto",
                            titleKey: "routing.autonomyFullAuto",
                            descKey: "routing.autonomyFullAutoDesc",
                          },
                          {
                            value: "cautious",
                            titleKey: "routing.autonomyCautious",
                            descKey: "routing.autonomyCautiousDesc",
                          },
                        ] as const
                      ).map((opt) => (
                        <Label
                          key={opt.value}
                          data-testid={`routing-autonomy-${opt.value}`}
                          className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 has-data-checked:border-primary/48 has-data-checked:bg-accent/50"
                        >
                          <Radio className="mt-0.5" value={opt.value} />
                          <div>
                            <div className="text-[13px] font-semibold">{t(language, opt.titleKey)}</div>
                            <div className="muted xs mt-0.5 font-normal">{t(language, opt.descKey)}</div>
                          </div>
                        </Label>
                      ))}
                    </RadioGroup>
                  </div>
                </div>
              )
            ) : section === "verification" ? (
              <VerificationSettingsSection
                language={language}
                context={project?.context}
                fastCmdValue={fastCmdValue}
                fullCmdValue={fullCmdValue}
                autoScreenshotsValue={autoScreenshotsValue}
                worktreeEnabledValue={worktreeEnabledValue}
                worktreeSetupScriptValue={worktreeSetupScriptValue}
                worktreeCopyFilesValue={worktreeCopyFilesValue}
                worktreePreviewCommandValue={worktreePreviewCommandValue}
                updateModal={updateModal}
              />
            ) : section === "repository" ? (
              <RepositorySettingsSection
                language={language}
                projectName={project?.project?.name ?? ""}
                savedHubLang={savedHubLang}
                projLangValue={projLangValue}
                projProviderValue={projProviderValue}
                ghRepoValue={ghRepoValue}
                ghBaseValue={ghBaseValue}
                ghAutoCreateValue={ghAutoCreateValue}
                ghAutoSyncValue={ghAutoSyncValue}
                giteeRepoValue={giteeRepoValue}
                giteeEnterpriseValue={giteeEnterpriseValue}
                giteeBaseValue={giteeBaseValue}
                githubStatus={githubStatus}
                giteeStatus={giteeStatus}
                updateModal={updateModal}
              />
            ) : (
              <GlobalSettingsSection
                language={language}
                hubLangValue={hubLangValue}
                updateModal={updateModal}
              />
            )}
          </DialogPanel>
        </div>
      </div>

      <DialogFooter>
        <div
          className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
          data-testid="settings-dirty-indicator"
        >
          {dirtySectionLabels.length > 0 && (
            <>
              <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
              <span className="truncate">
                {t(language, "routing.unsavedChanges", { sections: dirtySectionLabels.join(" · ") })}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" type="button" onClick={onClose}>
            {t(language, "common.cancel")}
          </Button>
          <AsyncButton
            variant="default"
            type="button"
            data-testid="save-settings-btn"
            disabled={busy}
            onAction={saveAll}
          >
            {t(language, "routing.saveAll")}
          </AsyncButton>
        </div>
      </DialogFooter>
    </ModalShell>
  );
}
