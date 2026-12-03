import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Bug, ChevronDown, ExternalLink, Link2, Pencil, X, Zap } from "lucide-react";
import type { GiteeIssueFilter } from "../../../core/gitee.ts";
import type { RequirementKind, RequirementTier } from "../../../core/types.ts";
import {
  openRequirement,
  submitImportGiteeIssue,
  submitImportGitHubIssue,
  submitNewRequirement,
  useGiteeIssuesQuery,
  useGiteeImportOptionsQuery,
} from "../../queries.ts";
import { describeClientError, formatGiteeStatusReason, formatGitHubStatusReason, t } from "../../i18n.ts";
import {
  DEFAULT_GITEE_IMPORT_FILTER_PREFS,
  giteeFilterMemoryScope,
  loadGiteeImportFilterPrefs,
  saveGiteeImportFilterPrefs,
} from "../../giteeFilterPrefs.ts";
import { relativeTime } from "../../state.ts";
import { AttachmentPicker } from "../AttachmentPicker.tsx";
import { Icon } from "../Icon.tsx";
import { ModalShell } from "../Primitives.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Textarea } from "../ui/textarea.tsx";
import type { ModalCommonProps, ModalVariant } from "./shared.ts";

const GITEE_NO_PROGRAM_KEY = "__none__";

const GITEE_STATUS_COLORS: Record<string, string> = {
  待办的: "#f59e0b",
  待办: "#f59e0b",
  开启: "#f59e0b",
  开发中: "#3b82f6",
  进行中: "#3b82f6",
  开发完成: "#64748b",
  已完成: "#64748b",
  待测试: "#eab308",
  测试中: "#eab308",
  执行中: "#6366f1",
  测试未通过: "#ef4444",
  已拒绝: "#dc2626",
  已验收: "#10b981",
  已关闭: "#9ca3af",
};

const GITEE_PROJECT_DOT_COLORS = ["#2563eb", "#10b981", "#7c3aed", "#f59e0b", "#0ea5e9", "#ec4899"];

function giteeStatusDotColor(statusKey: string, rawState?: string): string {
  const known = GITEE_STATUS_COLORS[statusKey];
  if (known) return known;
  if (rawState === "progressing") return "#3b82f6";
  if (rawState === "closed" || rawState === "rejected") return "#9ca3af";
  return "#f59e0b";
}

function giteeProjectDotColor(name: string): string {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return GITEE_PROJECT_DOT_COLORS[hash % GITEE_PROJECT_DOT_COLORS.length]!;
}

interface GiteeFilterOption {
  value: string;
  label: string;
  count?: number;
  color?: string;
}

function GiteeIssueListSkeleton({ label, rows = 4 }: { label: string; rows?: number }): React.ReactElement {
  return (
    <div data-testid="gitee-issue-skeleton" aria-busy="true" className="flex flex-col gap-1.5">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="rounded-md border px-2.5 py-2">
          <div className="mb-1.5 flex items-center gap-1.5">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-5 w-14" />
            <Skeleton className="h-4 w-20" />
          </div>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="mt-1 h-4 w-2/5" />
          <div className="mt-1.5 flex items-center gap-2">
            <Skeleton className="size-4 rounded-full" />
            <Skeleton className="h-3 w-24" />
          </div>
        </div>
      ))}
    </div>
  );
}

function GiteeFilterSelect(props: {
  label: string;
  options: GiteeFilterOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  searchPlaceholder: string;
  clearLabel: string;
  emptyLabel: string;
  formatSelectedCount: (count: number) => string;
  testId: string;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const normalizedQuery = query.trim().toLowerCase();
  const visibleOptions = normalizedQuery
    ? props.options.filter((opt) => opt.label.toLowerCase().includes(normalizedQuery))
    : props.options;
  const selectedOptions = props.options.filter((opt) => props.selected.includes(opt.value));
  const firstSelected = selectedOptions[0];
  const restCount = selectedOptions.length - 1;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="inline-flex h-8 min-w-0 max-w-60 items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 text-sm shadow-xs/5 outline-none transition-shadow hover:border-ring focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24"
        aria-label={props.label}
        data-testid={props.testId}
      >
        {firstSelected ? (
          <>
            {firstSelected.color && (
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: firstSelected.color }}
              />
            )}
            <span className="truncate font-medium">{firstSelected.label}</span>
            {restCount > 0 && <span className="shrink-0 text-xs font-semibold text-info">+{restCount}</span>}
            <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold text-primary-foreground">
              {selectedOptions.length}
            </span>
          </>
        ) : (
          <span className="truncate text-muted-foreground">{props.label}</span>
        )}
        <ChevronDown className="ms-auto size-3.5 shrink-0 opacity-60" />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" sideOffset={6} className="w-72 p-0" viewportClassName="p-0">
        <div className="border-b p-2">
          <Input
            autoFocus
            value={query}
            className="h-8"
            placeholder={props.searchPlaceholder}
            aria-label={props.searchPlaceholder}
            data-testid={`${props.testId}-search`}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <ScrollArea
          className="h-auto max-h-64"
          viewportProps={{ className: "max-h-64 p-1", role: "listbox", "aria-multiselectable": true }}
          overscrollContain
        >
          {visibleOptions.map((opt) => {
            const checked = props.selected.includes(opt.value);
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={checked}
                data-testid={`${props.testId}-option`}
                data-value={opt.value}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent ${
                  checked ? "bg-accent/60" : ""
                }`}
                onClick={() =>
                  props.onChange(
                    checked ? props.selected.filter((value) => value !== opt.value) : [...props.selected, opt.value],
                  )
                }
              >
                <Checkbox checked={checked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
                {opt.color && (
                  <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: opt.color }} />
                )}
                <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                {opt.count !== undefined && <span className="shrink-0 text-xs text-muted-foreground">{opt.count}</span>}
              </button>
            );
          })}
          {visibleOptions.length === 0 && (
            <div className="p-4 text-center text-xs text-muted-foreground">{props.emptyLabel}</div>
          )}
        </ScrollArea>
        <div className="flex items-center justify-between border-t px-2 py-1">
          <Button
            variant="ghost"
            size="xs"
            type="button"
            data-testid={`${props.testId}-clear`}
            onClick={() => props.onChange([])}
          >
            {props.clearLabel}
          </Button>
          <span className="text-xs text-muted-foreground">{props.formatSelectedCount(props.selected.length)}</span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}


export function NewRequirementModal({ m, common }: { m: ModalVariant<"new_req">; common: ModalCommonProps }) {
  const { language, busy, activeProjectId, setModal, modalInstanceId, close, project, projectSandboxes, githubStatus, giteeStatus, isGiteeProject } = common;
  const giteeScope = giteeFilterMemoryScope({
    repo: project?.remoteRepo,
    projectId: project?.project?.projectId,
    activeProjectId,
  });
  const storedGiteeFilters = useMemo(
    () => loadGiteeImportFilterPrefs(giteeScope),
    [giteeScope, modalInstanceId],
  );
  const giteeFilter: GiteeIssueFilter =
    m?.kind === "new_req" ? (m.giteeFilter ?? storedGiteeFilters.filter) : DEFAULT_GITEE_IMPORT_FILTER_PREFS.filter;
  const giteeStatuses = m?.kind === "new_req" ? (m.giteeStatuses ?? storedGiteeFilters.statuses) : [];
  const giteeProjects = m?.kind === "new_req" ? (m.giteeProjects ?? storedGiteeFilters.projects) : [];
  const giteeSearch = m?.kind === "new_req" ? (m.giteeSearch ?? "") : "";
  const giteeBrowserEnabled = Boolean(
    m.mode === "import_issue" && isGiteeProject && giteeStatus?.authenticated,
  );
  const giteeOptionsQuery = useGiteeImportOptionsQuery(activeProjectId, giteeBrowserEnabled);
  const enterpriseEnabled = giteeOptionsQuery.data?.enterpriseEnabled === true;
  const stateIds = enterpriseEnabled
    ? giteeOptionsQuery.data!.states.filter((state) => giteeStatuses.includes(state.name)).map((state) => state.id)
    : [];
  const programIds = enterpriseEnabled
    ? [
        ...(giteeProjects.includes(GITEE_NO_PROGRAM_KEY) ? [0] : []),
        ...giteeOptionsQuery.data!.programs.filter((program) => giteeProjects.includes(program.name)).map((program) => program.id),
      ]
    : [];
  // A deleted remembered name must not turn a filtered request into an unfiltered request.
  const unmatchedGiteeFacets = enterpriseEnabled && (
    (giteeStatuses.length > 0 && stateIds.length === 0) ||
    (giteeProjects.length > 0 && programIds.length === 0)
  );
  const giteeIssuesQuery = useGiteeIssuesQuery(
    activeProjectId,
    {
      filter: giteeFilter, q: giteeSearch,
      ...(enterpriseEnabled ? { statuses: giteeStatuses, projects: giteeProjects, stateIds, programIds } : {}),
    },
    giteeBrowserEnabled && giteeOptionsQuery.isSuccess && !unmatchedGiteeFacets,
  );

  const giteeItems = unmatchedGiteeFacets ? [] : giteeIssuesQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const giteeStatusOptions: GiteeFilterOption[] = (() => {
    if (enterpriseEnabled) return giteeOptionsQuery.data!.states.map((state) => ({
      value: state.name, label: state.name, color: state.color ?? giteeStatusDotColor(state.name),
    }));
    const counts = new Map<string, { count: number; rawState?: string }>();
    for (const item of giteeItems) {
      const key = item.stateName ?? item.state;
      const prev = counts.get(key);
      counts.set(key, { count: (prev?.count ?? 0) + 1, rawState: prev?.rawState ?? item.state });
    }
    return [...counts.entries()]
      .map(([value, { count, rawState }]) => ({
        value,
        label: value,
        count,
        color: giteeStatusDotColor(value, rawState),
      }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label, "zh-CN"));
  })();
  const giteeProjectOptions: GiteeFilterOption[] = (() => {
    if (enterpriseEnabled) return [
      { value: GITEE_NO_PROGRAM_KEY, label: t(language, "gitee.noProgram") },
      ...giteeOptionsQuery.data!.programs.map((program) => ({
        value: program.name, label: program.name, color: program.color ?? giteeProjectDotColor(program.name),
      })),
    ];
    const counts = new Map<string, number>();
    for (const item of giteeItems) {
      const key = item.programName ?? GITEE_NO_PROGRAM_KEY;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({
        value,
        label: value === GITEE_NO_PROGRAM_KEY ? t(language, "gitee.noProgram") : value,
        count,
        color: value === GITEE_NO_PROGRAM_KEY ? undefined : giteeProjectDotColor(value),
      }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label, "zh-CN"));
  })();
  // Keep remembered facets visible even when the current result page no longer contains them,
  // otherwise the stored filter would silently hide every item with no way to clear it.
  for (const value of giteeStatuses) {
    if (giteeStatusOptions.some((opt) => opt.value === value)) continue;
    giteeStatusOptions.push({
      value,
      label: value,
      count: enterpriseEnabled ? undefined : 0,
      color: giteeStatusDotColor(value),
    });
  }
  for (const value of giteeProjects) {
    if (giteeProjectOptions.some((opt) => opt.value === value)) continue;
    giteeProjectOptions.push({
      value,
      label: value === GITEE_NO_PROGRAM_KEY ? t(language, "gitee.noProgram") : value,
      count: enterpriseEnabled ? undefined : 0,
      color: value === GITEE_NO_PROGRAM_KEY ? undefined : giteeProjectDotColor(value),
    });
  }
  const giteeVisibleItems = giteeItems.filter((item) => {
    if (enterpriseEnabled) return true;
    const statusKey = item.stateName ?? item.state;
    if (giteeStatuses.length > 0 && !giteeStatuses.includes(statusKey)) return false;
    const projectKey = item.programName ?? GITEE_NO_PROGRAM_KEY;
    if (giteeProjects.length > 0 && !giteeProjects.includes(projectKey)) return false;
    return true;
  });
  const hasGiteeFacetFilters = giteeStatuses.length > 0 || giteeProjects.length > 0;
  const patchGiteeFilters = (patch: {
    giteeFilter?: GiteeIssueFilter;
    giteeStatuses?: string[];
    giteeProjects?: string[];
    giteeSearch?: string;
  }) => {
    const touchesPrefs =
      patch.giteeFilter !== undefined ||
      patch.giteeStatuses !== undefined ||
      patch.giteeProjects !== undefined;
    if (touchesPrefs) {
      saveGiteeImportFilterPrefs(giteeScope, {
        filter: patch.giteeFilter ?? giteeFilter,
        statuses: patch.giteeStatuses ?? giteeStatuses,
        projects: patch.giteeProjects ?? giteeProjects,
      });
    }
    setModal((prev) =>
      prev?.kind === "new_req" ? { ...prev, ...patch, selectedGiteeIssue: null } : prev,
    );
  };
  const mode = m.mode ?? "create";
  const createIssueChecked =
    m.createGitHubIssue ?? Boolean(project?.project?.github?.autoCreateIssue && githubStatus?.ready);

  return (
    <ModalShell onClose={close} wide={mode === "import_issue" && isGiteeProject} testId="new-req-modal" hasExplicitTitle>
      <DialogHeader>
        <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
          <DialogTitle className="flex items-center gap-2">
            <span>{t(language, "newReq.title")}</span>
          </DialogTitle>
          <SegmentedControl
            size="sm"
            className="min-w-0 max-w-full"
            aria-label={t(language, "newReq.modeAria")}
            render={
              <RadioGroupPrimitive
                className="flex items-center"
                value={mode}
                onValueChange={(next) => {
                  if (next === "create") {
                    setModal((prev) => (prev?.kind === "new_req" ? { ...prev, mode: "create" } : prev));
                  } else if (next === "import_issue") {
                    setModal((prev) =>
                      prev?.kind === "new_req"
                        ? { ...prev, mode: "import_issue", issueRef: prev.issueRef ?? "" }
                        : prev,
                    );
                  }
                }}
              />
            }
          >
            <SegmentedControlItem
              className="h-auto min-h-7 min-w-0 shrink whitespace-normal py-1 text-start"
              render={<RadioPrimitive.Root value="create" data-testid="new-req-mode-create" />}
            >
              <Icon icon={Pencil} size={14} /> {t(language, "newReq.modeCreate")}
            </SegmentedControlItem>
            <SegmentedControlItem
              className="h-auto min-h-7 min-w-0 shrink whitespace-normal py-1 text-start"
              render={<RadioPrimitive.Root value="import_issue" data-testid="new-req-mode-import" />}
            >
              <Icon icon={Link2} size={14} /> {t(language, isGiteeProject ? "newReq.modeImportGitee" : "newReq.modeImport")}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      </DialogHeader>

      {mode === "create" ? (
        <>
          <DialogPanel className="space-y-3">
            <div>
              <Label htmlFor="new-req-goal" className="mb-1.5 block text-xs text-muted-foreground font-normal">
                {t(language, "newReq.goalLabel")}
              </Label>
              <Textarea
                id="new-req-goal"
                data-testid="new-req-goal"
                autoFocus
                value={m.goal}
                placeholder={t(language, "newReq.goalPlaceholder")}
                onChange={(e) =>
                  setModal((prev) => (prev?.kind === "new_req" ? { ...prev, goal: e.target.value } : prev))
                }
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{t(language, "kind.label")}</span>
              <SegmentedControl
                size="sm"
                aria-label={t(language, "kind.label")}
                render={
                  <RadioGroupPrimitive
                    className="flex items-center"
                    value={m.reqKind ?? "feature"}
                    onValueChange={(next) => {
                      if (next === "feature" || next === "bug") {
                        setModal((prev) =>
                          prev?.kind === "new_req" ? { ...prev, reqKind: next as RequirementKind } : prev,
                        );
                      }
                    }}
                  />
                }
              >
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="feature" data-testid="new-req-kind-feature" />}
                >
                  {t(language, "kind.feature")}
                </SegmentedControlItem>
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="bug" data-testid="new-req-kind-bug" />}
                >
                  <Icon icon={Bug} size={14} /> {t(language, "kind.bug")}
                </SegmentedControlItem>
              </SegmentedControl>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{t(language, "tier.label")}</span>
              <SegmentedControl
                size="sm"
                aria-label={t(language, "tier.label")}
                render={
                  <RadioGroupPrimitive
                    className="flex items-center"
                    value={m.tier ?? "standard"}
                    onValueChange={(next) => {
                      if (next === "standard" || next === "sota") {
                        setModal((prev) =>
                          prev?.kind === "new_req" ? { ...prev, tier: next as RequirementTier } : prev,
                        );
                      }
                    }}
                  />
                }
              >
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="standard" data-testid="new-req-tier-standard" />}
                >
                  {t(language, "tier.standard")}
                </SegmentedControlItem>
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="sota" data-testid="new-req-tier-sota" />}
                >
                  <Icon icon={Zap} size={14} /> {t(language, "tier.sota")}
                </SegmentedControlItem>
              </SegmentedControl>
            </div>
            <AttachmentPicker
              value={m.attachments ?? []}
              onChange={(attachments) =>
                setModal((prev) => (prev?.kind === "new_req" ? { ...prev, attachments } : prev))
              }
              disabled={busy}
            />
            {!isGiteeProject && (
              <Label className="flex items-center gap-2 text-[13px] font-normal">
                <Checkbox
                  data-testid="new-req-create-issue"
                  checked={createIssueChecked}
                  disabled={githubStatus !== undefined && !githubStatus.ready}
                  onCheckedChange={(checked) =>
                    setModal((prev) =>
                      prev?.kind === "new_req" ? { ...prev, createGitHubIssue: Boolean(checked) } : prev,
                    )
                  }
                />
                <span>
                  {t(language, "newReq.syncIssue")}
                  {githubStatus?.repo ? ` (${githubStatus.repo})` : ""}
                  {githubStatus && !githubStatus.ready ? ` — ${formatGitHubStatusReason(language, githubStatus)}` : ""}
                </span>
              </Label>
            )}
            {project?.git?.isGitRepo && (
              <div className="space-y-2">
                <Label className="flex items-center gap-2 text-[13px] font-normal">
                  <Checkbox
                    data-testid="new-req-create-sandbox"
                    checked={Boolean(m.createSandbox)}
                    onCheckedChange={(checked) =>
                      setModal((prev) =>
                        prev?.kind === "new_req" ? { ...prev, createSandbox: Boolean(checked) } : prev,
                      )
                    }
                  />
                  <span>{t(language, "newReq.createSandbox")}</span>
                </Label>
                {m.createSandbox && (projectSandboxes?.sandboxes.length ?? 0) > 0 && (
                  <div className="new-req-stack-row">
                    <span className="xs muted new-req-stack-label">{t(language, "newReq.stackedOn")}</span>
                    <SimpleSelect
                      size="sm"
                      className="new-req-stack-select min-h-7 w-0 min-w-0 max-w-full flex-1"
                      data-testid="new-req-stack-select"
                      value={m.stackedOnReqId ?? ""}
                      onValueChange={(next) =>
                        setModal((prev) =>
                          prev?.kind === "new_req" ? { ...prev, stackedOnReqId: next || undefined } : prev,
                        )
                      }
                      options={[
                        { value: "", label: t(language, "newReq.stackMain") },
                        ...projectSandboxes!.sandboxes
                          .filter((sb) => sb.stage !== "cancelled")
                          .map((sb) => ({
                            value: sb.requirementId,
                            label: `${sb.requirementId} (${sb.branch})`,
                          })),
                      ]}
                    />
                  </div>
                )}
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" type="button" onClick={close}>
              {t(language, "common.cancel")}
            </Button>
            <AsyncButton
              variant="outline"
              type="button"
              data-testid="save-draft-btn"
              disabled={busy}
              onAction={() =>
                submitNewRequirement(
                  m.goal,
                  false,
                  isGiteeProject ? false : createIssueChecked,
                  (m.attachments ?? []).map((a) => a.id),
                  {
                    createSandbox: m.createSandbox,
                    stackedOnReqId: m.stackedOnReqId,
                    tier: m.tier,
                    reqKind: m.reqKind ?? "feature",
                  },
                )
              }
            >
              {m.reqKind === "bug" ? t(language, "newReq.saveBugOnly") : t(language, "newReq.saveDraft")}
            </AsyncButton>
            <AsyncButton
              variant="default"
              type="button"
              data-testid="create-and-dispatch-btn"
              disabled={busy}
              onAction={() =>
                submitNewRequirement(
                  m.goal,
                  true,
                  isGiteeProject ? false : createIssueChecked,
                  (m.attachments ?? []).map((a) => a.id),
                  {
                    createSandbox: m.createSandbox,
                    stackedOnReqId: m.stackedOnReqId,
                    tier: m.tier,
                    reqKind: m.reqKind ?? "feature",
                    startImmediately: m.reqKind === "bug",
                  },
                )
              }
            >
              {m.reqKind === "bug" ? t(language, "newReq.createStartBug") : t(language, "newReq.createDispatch")}
            </AsyncButton>
          </DialogFooter>
        </>
      ) : isGiteeProject ? (
        <div data-testid="gitee-import-pane" className="contents">
          <DialogPanel className="flex h-[540px] flex-col gap-3">
            {giteeStatus && !giteeStatus.authenticated ? (
              <Alert variant="warning">
                <Icon icon={AlertTriangle} size={14} />
                <AlertDescription>
                  <div>{formatGiteeStatusReason(language, giteeStatus)}</div>
                </AlertDescription>
              </Alert>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <SimpleSelect
                    size="sm"
                    className="w-44"
                    aria-label={t(language, "gitee.filterAria")}
                    data-testid="gitee-owner-filter"
                    value={giteeFilter}
                    onValueChange={(next) => {
                      if (next === "assigned" || next === "created" || next === "all" || next === "collaborator") {
                        patchGiteeFilters({ giteeFilter: next });
                      }
                    }}
                    options={[
                      { value: "assigned", label: t(language, "gitee.filterAssigned") },
                      { value: "created", label: t(language, "gitee.filterCreated") },
                      { value: "collaborator", label: t(language, "gitee.filterCollaborator") },
                      { value: "all", label: t(language, "gitee.filterRelated") },
                    ]}
                  />
                  <GiteeFilterSelect
                    testId="gitee-status-filter"
                    label={t(language, "gitee.statusFilterLabel")}
                    options={giteeStatusOptions}
                    selected={giteeStatuses}
                    onChange={(next) => patchGiteeFilters({ giteeStatuses: next })}
                    searchPlaceholder={t(language, "gitee.filterSearchPlaceholder")}
                    clearLabel={t(language, "gitee.clearOptions")}
                    emptyLabel={t(language, "gitee.noMatchingOptions")}
                    formatSelectedCount={(count) => t(language, "gitee.selectedCount", { count })}
                  />
                  <GiteeFilterSelect
                    testId="gitee-project-filter"
                    label={t(language, "gitee.projectFilterLabel")}
                    options={giteeProjectOptions}
                    selected={giteeProjects}
                    onChange={(next) => patchGiteeFilters({ giteeProjects: next })}
                    searchPlaceholder={t(language, "gitee.filterSearchPlaceholder")}
                    clearLabel={t(language, "gitee.clearOptions")}
                    emptyLabel={t(language, "gitee.noMatchingOptions")}
                    formatSelectedCount={(count) => t(language, "gitee.selectedCount", { count })}
                  />
                  <span className="ms-auto text-xs text-muted-foreground" data-testid="gitee-result-count">
                    {giteeOptionsQuery.isSuccess && t(language, "gitee.resultCount", {
                      count: enterpriseEnabled
                        ? unmatchedGiteeFacets ? 0 : giteeIssuesQuery.data?.pages[0]?.totalCount ?? 0
                        : giteeVisibleItems.length,
                    })}
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    type="button"
                    data-testid="refresh-gitee-issues-btn"
                    disabled={giteeOptionsQuery.isFetching || giteeIssuesQuery.isFetching}
                    onClick={() => {
                      if (giteeOptionsQuery.isError) void giteeOptionsQuery.refetch();
                      else if (giteeOptionsQuery.isSuccess && !unmatchedGiteeFacets) void giteeIssuesQuery.refetch();
                    }}
                  >
                    {t(language, "gitee.refresh")}
                  </Button>
                </div>

                {hasGiteeFacetFilters && (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="gitee-active-filters">
                    {giteeStatusOptions
                      .filter((opt) => giteeStatuses.includes(opt.value))
                      .map((opt) => (
                        <span
                          key={`status:${opt.value}`}
                          className="inline-flex items-center gap-1 rounded-md border bg-secondary/50 py-0.5 pe-0.5 ps-2 text-xs"
                        >
                          {opt.color && (
                            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: opt.color }} />
                          )}
                          <span>{opt.label}</span>
                          <button
                            type="button"
                            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                            aria-label={opt.label}
                            onClick={() =>
                              patchGiteeFilters({ giteeStatuses: giteeStatuses.filter((value) => value !== opt.value) })
                            }
                          >
                            <X className="size-3" />
                          </button>
                        </span>
                      ))}
                    {giteeProjectOptions
                      .filter((opt) => giteeProjects.includes(opt.value))
                      .map((opt) => (
                        <span
                          key={`project:${opt.value}`}
                          className="inline-flex items-center gap-1 rounded-md border bg-secondary/50 py-0.5 pe-0.5 ps-2 text-xs"
                        >
                          {opt.color && (
                            <span className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: opt.color }} />
                          )}
                          <span>{opt.label}</span>
                          <button
                            type="button"
                            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                            aria-label={opt.label}
                            onClick={() =>
                              patchGiteeFilters({ giteeProjects: giteeProjects.filter((value) => value !== opt.value) })
                            }
                          >
                            <X className="size-3" />
                          </button>
                        </span>
                      ))}
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      data-testid="gitee-clear-filters"
                      onClick={() => patchGiteeFilters({ giteeStatuses: [], giteeProjects: [] })}
                    >
                      {t(language, "gitee.clearFilters")}
                    </Button>
                  </div>
                )}

                <Input
                  data-testid="gitee-issue-search"
                  value={giteeSearch}
                  placeholder={t(language, "gitee.searchPlaceholder")}
                  onChange={(e) => patchGiteeFilters({ giteeSearch: e.target.value })}
                />

                <ScrollArea
                  className="min-h-0 flex-1 rounded-lg border"
                  viewportProps={{ className: "h-full", render: <div data-testid="gitee-issue-list" /> }}
                  contentProps={{ className: "flex flex-col gap-1.5 p-1.5" }}
                  overscrollContain
                >
                  {giteeOptionsQuery.isLoading || giteeIssuesQuery.isLoading ? (
                    <GiteeIssueListSkeleton label={t(language, "gitee.loading")} />
                  ) : giteeOptionsQuery.isError ? (
                    <Alert variant="error" data-testid="gitee-options-error">
                      <Icon icon={AlertTriangle} size={14} />
                      <AlertDescription>
                        {t(language, "gitee.optionsLoadFailed")}
                        {describeClientError(language, giteeOptionsQuery.error)}
                      </AlertDescription>
                    </Alert>
                  ) : giteeIssuesQuery.isError ? (
                    <Alert variant="error">
                      <Icon icon={AlertTriangle} size={14} />
                      <AlertDescription>
                        {t(language, "gitee.loadFailed")}
                        {describeClientError(language, giteeIssuesQuery.error)}
                      </AlertDescription>
                    </Alert>
                  ) : giteeVisibleItems.length === 0 ? (
                    <div className="muted xs flex flex-col items-center gap-2 p-4 text-center">
                      <div>
                        {t(language, "gitee.empty")}
                        {giteeStatus?.enterprise
                          ? t(language, "gitee.enterpriseSuffix", { enterprise: giteeStatus.enterprise })
                          : ""}
                      </div>
                    </div>
                  ) : (
                    giteeVisibleItems.map((item) => {
                      const isSelected = m.selectedGiteeIssue?.ident === item.ident;
                      const statusKey = item.stateName ?? item.state;
                      const statusColor = giteeStatusDotColor(statusKey, item.state);
                      const updatedMs = Date.parse(item.updatedAt);
                      return (
                        <div
                          key={item.ident}
                          data-testid={`gitee-issue-item-${item.ident}`}
                          onClick={() => {
                            if (item.importedRequirementId) return;
                            setModal((prev) =>
                              prev?.kind === "new_req"
                                ? { ...prev, selectedGiteeIssue: item, issueRef: item.ident }
                                : prev,
                            );
                          }}
                          className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 ${
                            isSelected ? "border-primary bg-accent/60" : "border-border bg-transparent"
                          } ${item.importedRequirementId ? "cursor-default" : "cursor-pointer"}`}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="mb-0.5 flex flex-wrap items-center gap-1.5">
                              <code className="xs">#{item.ident}</code>
                              {item.issueType && <Badge variant="outline" size="sm">{item.issueType}</Badge>}
                              <span
                                className="inline-flex h-5 items-center gap-1 rounded-[4px] border px-1.5 text-xs font-medium"
                                style={{
                                  color: statusColor,
                                  borderColor: `${statusColor}55`,
                                  backgroundColor: `${statusColor}14`,
                                }}
                              >
                                <span className="size-1.5 rounded-full" style={{ backgroundColor: statusColor }} />
                                {statusKey}
                              </span>
                              {item.programName ? (
                                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                                  <span
                                    className="size-1.5 rounded-[2px]"
                                    style={{ backgroundColor: giteeProjectDotColor(item.programName) }}
                                  />
                                  {item.programName}
                                </span>
                              ) : (
                                <span className="xs muted">{t(language, "gitee.noProgram")}</span>
                              )}
                              <span className="xs muted">
                                {item.repository ? item.repository : t(language, "gitee.unlinkedRepo")}
                              </span>
                            </div>
                            <div className="text-[13px] font-medium">{item.title}</div>
                            <div className="xs muted mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              {item.assignee && (
                                <span className="inline-flex items-center gap-1">
                                  <span className="inline-flex size-4 items-center justify-center rounded-full bg-secondary text-xs font-semibold">
                                    {item.assignee.slice(0, 1).toUpperCase()}
                                  </span>
                                  {item.assignee}
                                </span>
                              )}
                              {Number.isFinite(updatedMs) && <span>{relativeTime(updatedMs, language)}</span>}
                            </div>
                          </div>
                          {item.importedRequirementId && (
                            <Button
                              variant="outline"
                              size="xs"
                              type="button"
                              data-testid={`open-imported-gitee-${item.ident}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setModal(null);
                                void openRequirement(item.importedRequirementId!);
                              }}
                            >
                              <Icon icon={ExternalLink} size={14} /> {t(language, "gitee.imported", { id: item.importedRequirementId })}
                            </Button>
                          )}
                        </div>
                      );
                    })
                  )}
                </ScrollArea>
                {!unmatchedGiteeFacets && giteeIssuesQuery.hasNextPage && (
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid="gitee-load-more"
                    disabled={giteeIssuesQuery.isFetching}
                    onClick={() => void giteeIssuesQuery.fetchNextPage()}
                  >
                    {t(language, "gitee.loadMore")}
                  </Button>
                )}
              </>
            )}

            <div>
              <Label htmlFor="import-issue-ref" className="mb-1 block text-xs text-muted-foreground font-normal">
                {t(language, "gitee.manualLabel")}
              </Label>
              <Input
                id="import-issue-ref"
                data-testid="import-issue-ref"
                value={m.issueRef ?? ""}
                placeholder={t(language, "gitee.manualPlaceholder")}
                onChange={(e) =>
                  setModal((prev) =>
                    prev?.kind === "new_req"
                      ? { ...prev, issueRef: e.target.value, selectedGiteeIssue: null }
                      : prev,
                  )
                }
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" type="button" onClick={close}>
              {t(language, "common.cancel")}
            </Button>
            <AsyncButton
              variant="outline"
              type="button"
              data-testid="import-issue-draft-btn"
              disabled={busy || (!m.selectedGiteeIssue && !(m.issueRef ?? "").trim())}
              onAction={() =>
                submitImportGiteeIssue({
                  issue: m.selectedGiteeIssue,
                  issueRef: m.issueRef,
                  dispatchAgent: false,
                })
              }
            >
              {t(language, "gitee.importDraft")}
            </AsyncButton>
            <AsyncButton
              variant="default"
              type="button"
              data-testid="import-issue-dispatch-btn"
              disabled={busy || (!m.selectedGiteeIssue && !(m.issueRef ?? "").trim())}
              onAction={() =>
                submitImportGiteeIssue({
                  issue: m.selectedGiteeIssue,
                  issueRef: m.issueRef,
                  dispatchAgent: true,
                })
              }
            >
              {t(language, "gitee.importDispatch")}
            </AsyncButton>
          </DialogFooter>
        </div>
      ) : (
        <>
          <DialogPanel className="space-y-3">
            <div>
              <Label htmlFor="import-issue-ref" className="mb-1.5 block text-xs text-muted-foreground font-normal">
                {githubStatus?.repo
                  ? t(language, "newReq.importLabelRepo", { repo: githubStatus.repo })
                  : t(language, "newReq.importLabel")}
              </Label>
              <Input
                id="import-issue-ref"
                data-testid="import-issue-ref"
                autoFocus
                value={m.issueRef ?? ""}
                placeholder={t(language, "newReq.importPlaceholder")}
                onChange={(e) =>
                  setModal((prev) => (prev?.kind === "new_req" ? { ...prev, issueRef: e.target.value } : prev))
                }
              />
            </div>
            {githubStatus && !githubStatus.ready && (
              <Alert variant="warning">
                <Icon icon={AlertTriangle} size={14} />
                <AlertDescription>{formatGitHubStatusReason(language, githubStatus)}</AlertDescription>
              </Alert>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" type="button" onClick={close}>
              {t(language, "common.cancel")}
            </Button>
            <AsyncButton
              variant="outline"
              type="button"
              data-testid="import-issue-draft-btn"
              disabled={busy}
              onAction={() => submitImportGitHubIssue(m.issueRef ?? "", false)}
            >
              {t(language, "newReq.importDraft")}
            </AsyncButton>
            <AsyncButton
              variant="default"
              type="button"
              data-testid="import-issue-dispatch-btn"
              disabled={busy}
              onAction={() => submitImportGitHubIssue(m.issueRef ?? "", true)}
            >
              {t(language, "newReq.importDispatch")}
            </AsyncButton>
          </DialogFooter>
        </>
      )}
    </ModalShell>
  );
}
