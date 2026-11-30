import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Bug,
  Check,
  CircleAlert,
  Clock,
  Copy,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitPullRequest,
  Info,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from "lucide-react";
import type { OutputLanguage } from "../../core/types.ts";
import { api, type HubProjectSummary, type ProjectSandboxesResponse } from "../api.ts";
import { t, translateRef } from "../i18n.ts";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import {
  backHome,
  initProjectSubmit,
  openAddProjectModal,
  openRequirement,
  queryClient,
  queryKeys,
  runBusy,
  syncSandboxBaseAction,
  useHubStateQuery,
  useProjectQuery,
  useProjectSandboxesQuery,
  useRequirementsQuery,
} from "../queries.ts";
import {
  filteredItems,
  filterRequirementsByScope,
  findActiveRequirementRun,
  isBlockingDecisionRequirement,
  orderUnifiedRequirements,
  progressDetail,
  relativeTime,
  type Scope,
  STAGE_META,
} from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { Icon, STAGE_ICONS } from "./Icon.tsx";
import { RequirementListLoadingState } from "./RequirementListLoadingState.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "./ui/card.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./ui/empty.tsx";
import { Input } from "./ui/input.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group.tsx";
import { Label } from "./ui/label.tsx";
import { Radio, RadioGroup, RadioGroupPrimitive, RadioPrimitive } from "./ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";

export function RemoteNodeOfflineCard({ project }: { project: HubProjectSummary }) {
  const language = useUiStore((s) => s.language);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const { refetch } = useHubStateQuery();
  const nodeLabel = project.nodeName ?? project.nodeId ?? "remote";
  const reconnectCommand = "wb node reconnect";
  return (
    <Card className="mx-auto my-8 max-w-xl rounded-xl shadow-xs" data-testid="remote-node-offline-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Icon icon={WifiOff} size={20} />
          <span>{t(language, "remote.title", { node: nodeLabel })}</span>
        </CardTitle>
        <CardDescription>
          {t(language, "remote.descPrefix")}
          <strong>{project.name}</strong>
          {t(language, "remote.descMiddle")}
          <code>{project.root}</code>
          {t(language, "remote.descMid2")}
          <strong>{nodeLabel}</strong>
          {t(language, "remote.descSuffix")}
        </CardDescription>
      </CardHeader>
      <CardPanel>
        <Alert variant="info" className="text-xs">
          <Icon icon={Info} size={14} />
          <AlertDescription className="text-foreground">
            <div>{t(language, "remote.reconnect", { node: nodeLabel })}</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="select-all">{reconnectCommand}</code>
              <AsyncButton
                type="button"
                size="xs"
                variant="ghost"
                onAction={async () => {
                  const copied = await copyTextToClipboard(reconnectCommand);
                  showToastKey(copied ? "fallback.copied" : "remote.copyFailed", undefined, !copied);
                }}
              >
                <Icon icon={Copy} size={14} /> {t(language, "common.copy")}
              </AsyncButton>
            </div>
          </AlertDescription>
        </Alert>
      </CardPanel>
      <CardFooter>
        <AsyncButton
          type="button"
          variant="outline"
          data-testid="remote-node-refresh-btn"
          onAction={async () => {
            const { data } = await refetch({ throwOnError: true });
            if (data?.projects.find((item) => item.id === project.id)?.nodeOnline === false) {
              showToastKey("remote.stillOffline");
            }
          }}
        >
          <Icon icon={RefreshCw} size={14} /> {t(language, "remote.refresh")}
        </AsyncButton>
      </CardFooter>
    </Card>
  );
}

export function EmptyHubCard() {
  const language = useUiStore((s) => s.language);
  return (
    <div className="mx-auto my-12 max-w-lg" data-testid="empty-hub-card">
      <Empty className="py-10 md:py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Icon icon={FolderPlus} size={20} />
          </EmptyMedia>
          <EmptyTitle>{t(language, "hub.emptyTitle")}</EmptyTitle>
          <EmptyDescription>{t(language, "hub.emptyDesc")}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            type="button"
            data-testid="empty-hub-add-btn"
            onClick={() => void openAddProjectModal()}
          >
            <Icon icon={Plus} size={16} /> {t(language, "hub.addLocal")}
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  );
}

export function EmptyRequirementsCard({ hasHistory }: { hasHistory: boolean }) {
  const language = useUiStore((s) => s.language);
  const setModal = useUiStore((s) => s.setModal);
  const setScope = useUiStore((s) => s.setScope);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);
  return (
    <div className="mx-auto my-12 max-w-lg" data-testid="empty-state">
      <Empty className="py-10 md:py-12">
        <EmptyHeader>
          <EmptyTitle>{t(language, hasHistory ? "home.emptyActive" : "home.emptyTitle")}</EmptyTitle>
          <EmptyDescription>{t(language, hasHistory ? "home.emptyActiveDesc" : "home.emptyDesc")}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center gap-2">
          <Button
            type="button"
            data-action="open-new-req"
            data-testid="empty-new-req-btn"
            onClick={() => setModal({ kind: "new_req", goal: "" })}
          >
            <Icon icon={Plus} size={14} /> {t(language, hasHistory ? "home.newRequirement" : "home.emptyNew")}
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="empty-discuss-btn"
            onClick={() => {
              setDrawerOpen(true);
              setDrawerTab("discuss");
            }}
          >
            <Icon icon={MessageSquare} size={14} /> {t(language, "drawer.newThread")}
          </Button>
          {hasHistory && (
            <Button
              type="button"
              variant="outline"
              data-testid="empty-view-all-req-btn"
              onClick={() => {
                setScope("all");
                backHome();
              }}
            >
              {t(language, "home.viewAll")}
            </Button>
          )}
        </EmptyContent>
      </Empty>
    </div>
  );
}

export function InitCard() {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const initName = useUiStore((s) => s.initName);
  const initPrivacy = useUiStore((s) => s.initPrivacy);
  const initOutputLanguage = useUiStore((s) => s.initOutputLanguage);
  const busy = useUiStore((s) => s.busy);
  const setInitName = useUiStore((s) => s.setInitName);
  const setInitPrivacy = useUiStore((s) => s.setInitPrivacy);
  const setInitOutputLanguage = useUiStore((s) => s.setInitOutputLanguage);

  const { data: project } = useProjectQuery(activeProjectId);
  const rootLabel = project?.root ?? "";

  return (
    <Card className="mx-auto my-8 max-w-xl rounded-xl shadow-xs" data-testid="init-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon icon={FolderGit2} size={20} />
          <span>{t(language, "init.title")}</span>
        </CardTitle>
        <CardDescription>
          {t(language, "init.descPrefix")}
          <code>{rootLabel}</code>
          {t(language, "init.descMiddle")}
          <code>.workbench/</code>
          {t(language, "init.descSuffix")}
        </CardDescription>
      </CardHeader>
      <CardPanel className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <Label className="text-xs text-muted-foreground" htmlFor="init-name">
            {t(language, "init.nameLabel")}
          </Label>
          <Input
            id="init-name"
            value={initName}
            placeholder={t(language, "init.namePlaceholder")}
            onChange={(e) => setInitName(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label className="text-xs text-muted-foreground" htmlFor="init-output-language">
            {t(language, "init.outputLanguageLabel")}
          </Label>
          <SimpleSelect
            id="init-output-language"
            className="w-full"
            options={[
              { value: "inherit", label: t(language, "init.langInherit") },
              { value: "zh-CN", label: t(language, "init.langZh") },
              { value: "en", label: t(language, "init.langEn") },
              { value: "auto", label: t(language, "init.langAuto") },
            ]}
            value={initOutputLanguage}
            onValueChange={(next) => setInitOutputLanguage(next as OutputLanguage | "inherit")}
          />
        </div>
        <RadioGroup
          className="gap-2"
          value={initPrivacy}
          onValueChange={(next) => setInitPrivacy(next as "local" | "tracked")}
        >
          <Label className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors has-data-checked:border-primary/48 has-data-checked:bg-accent/50">
            <Radio className="mt-0.5" value="local" />
            <div className="flex flex-col gap-1">
              <strong className="text-sm font-medium">{t(language, "init.localTitle")}</strong>
              <span className="text-xs font-normal text-muted-foreground">
                {t(language, "init.localDescPrefix")}
                <code>.git/info/exclude</code>
                {t(language, "init.localDescSuffix")}
              </span>
            </div>
          </Label>
          <Label className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors has-data-checked:border-primary/48 has-data-checked:bg-accent/50">
            <Radio className="mt-0.5" value="tracked" />
            <div className="flex flex-col gap-1">
              <strong className="text-sm font-medium">{t(language, "init.trackedTitle")}</strong>
              <span className="text-xs font-normal text-muted-foreground">
                {t(language, "init.trackedDesc")}
              </span>
            </div>
          </Label>
        </RadioGroup>
      </CardPanel>
      <CardFooter>
        <Button
          type="button"
          data-action="submit-init"
          data-testid="init-submit-btn"
          disabled={busy}
          loading={busy}
          onClick={() => void initProjectSubmit()}
        >
          <Icon icon={Check} size={14} /> {t(language, "init.submit")}
        </Button>
      </CardFooter>
    </Card>
  );
}

export function HomeView() {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const scope = useUiStore((s) => s.scope);
  const query = useUiStore((s) => s.query);
  const setScope = useUiStore((s) => s.setScope);
  const setQuery = useUiStore((s) => s.setQuery);
  const setModal = useUiStore((s) => s.setModal);

  const busy = useUiStore((s) => s.busy);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef(0);
  const prevProjectRef = useRef(activeProjectId);

  const { data: project } = useProjectQuery(activeProjectId);
  const { data: allReqList, isError: reqListError } = useRequirementsQuery(activeProjectId, "all", Boolean(project?.initialized));
  const { data: sandboxesData } = useProjectSandboxesQuery(activeProjectId, Boolean(project?.initialized));

  const allBaseItems = useMemo(() => allReqList?.items ?? [], [allReqList]);
  const activeBaseItems = filterRequirementsByScope(allBaseItems, "active");
  const mergeOrder = sandboxesData?.mergeOrder ?? null;
  const activeSandboxes = useMemo(() => sandboxesData?.sandboxes ?? [], [sandboxesData]);
  const activeRunList = useMemo(() => Object.values(activeRuns), [activeRuns]);

  const { items: listSource, pendingDecisions, pendingIdSet } = useMemo(() => orderUnifiedRequirements({
    allItems: allBaseItems,
    scope,
    runs: activeRunList,
    projectId: activeProjectId,
    mergeOrder,
    activeSandboxes,
  }), [allBaseItems, scope, activeRunList, activeProjectId, mergeOrder, activeSandboxes]);

  const activeCnt = activeBaseItems.length;
  const decisionCnt = pendingDecisions.length;
  const doneCnt = filterRequirementsByScope(allBaseItems, "done").length;
  const scopeCounts = {
    active: activeCnt,
    decisions: decisionCnt,
    done: doneCnt,
    all: allBaseItems.length,
  } as const;

  const mergeEntryMap = new Map<string, { entry: NonNullable<typeof mergeOrder>["ordered"][number]; rank: number }>();
  (mergeOrder?.ordered ?? []).forEach((entry, idx) => {
    mergeEntryMap.set(entry.requirementId, { entry, rank: idx + 1 });
  });
  const sandboxMap = new Map(activeSandboxes.map((s) => [s.requirementId, s]));
  const sandboxCount = new Set([...sandboxMap.keys(), ...mergeEntryMap.keys()]).size;
  const hasSandboxConflict = (mergeOrder?.ordered ?? []).some(
    (entry) => entry.reason === "main_conflict" || entry.reason === "sibling_conflict",
  );

  const visible = filteredItems(listSource, query, language);

  useLayoutEffect(() => {
    if (prevProjectRef.current !== activeProjectId) {
      prevProjectRef.current = activeProjectId;
      scrollTopRef.current = 0;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      return;
    }
    if (scrollRef.current && scrollTopRef.current > 0 && Math.abs(scrollRef.current.scrollTop - scrollTopRef.current) > 2) {
      scrollRef.current.scrollTop = scrollTopRef.current;
    }
  }, [activeProjectId, listSource.length, scope]);

  return (
    <div className="sb-req-panel" data-testid="home-view">
      <div className="sb-req-top">
        <div className="sb-head" style={{ padding: "0 2px" }}>
          <span>{t(language, "sidebar.requirementsTitle")}</span>
          <Button
            size="xs"
            type="button"
            data-action="open-new-req"
            data-testid="new-req-btn"
            onClick={() => setModal({ kind: "new_req", goal: "" })}
          >
            <Icon icon={Plus} size={14} /> {t(language, "home.newRequirement")}
          </Button>
        </div>

        <InputGroup>
          <InputGroupAddon>
            <Icon icon={Search} size={14} />
          </InputGroupAddon>
          <InputGroupInput
            id="search-input"
            data-testid="search-input"
            size="sm"
            type="search"
            value={query}
            placeholder={t(language, "home.searchPlaceholder")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </InputGroup>

        <SegmentedControl
          size="sm"
          className="sb-scope-tabs w-full"
          data-testid="scope-tabs"
          render={
            <RadioGroupPrimitive
              aria-label={t(language, "sidebar.requirementsTitle")}
              value={scope === "sandboxes" ? "" : scope}
              onValueChange={(next) => {
                if (next) setScope(next as Scope);
              }}
            />
          }
        >
          {(["active", "decisions", "done", "all"] as const).map((sc) => (
            <SegmentedControlItem
              key={sc}
              className="grow min-w-0 px-1.5 text-[11.5px]"
              render={
                <RadioPrimitive.Root
                  value={sc}
                  data-action="set-scope"
                  data-value={sc}
                />
              }
            >
              <span className="sb-scope-tab">
                <span className="truncate">
                  {sc === "active"
                    ? t(language, "home.scope.active")
                    : sc === "decisions"
                      ? t(language, "home.scope.decisions")
                      : sc === "done"
                        ? t(language, "home.scope.done")
                        : t(language, "home.scope.all")}
                </span>
                {allReqList && (
                  <span className="sb-scope-count" data-testid={`scope-count-${sc}`}>
                    {scopeCounts[sc]}
                  </span>
                )}
                {sc === "decisions" && decisionCnt > 0 && (
                  <span className="sb-scope-alert-dot" data-testid="scope-decisions-alert" aria-hidden="true" />
                )}
              </span>
            </SegmentedControlItem>
          ))}
        </SegmentedControl>

        {sandboxCount > 0 && (
          <div className="sb-sandbox-toolbar" data-testid="sandbox-toolbar">
            <Button
              type="button"
              size="xs"
              variant={scope === "sandboxes" ? "default" : "outline"}
              className="sb-sandbox-filter-btn flex-1 shrink min-w-0 justify-start"
              data-testid="scope-sandboxes-btn"
              aria-pressed={scope === "sandboxes"}
              title={t(language, "home.mergeOrderHint")}
              onClick={() => setScope(scope === "sandboxes" ? "active" : "sandboxes")}
            >
              <Icon icon={GitBranch} size={14} />
              <span className="truncate">{t(language, "home.scope.sandboxes", { count: sandboxCount })}</span>
              {hasSandboxConflict && <span className="sb-sandbox-alert-dot" aria-hidden="true" />}
            </Button>
            <AsyncButton
              size="icon-xs"
              type="button"
              variant="ghost"
              data-testid="refresh-sandboxes-remote-btn"
              disabled={busy}
              title={t(language, "home.sandboxesRefresh")}
              aria-label={t(language, "home.sandboxesRefresh")}
              onAction={async () => {
                const fresh = await runBusy(() => api.getProjectSandboxes(activeProjectId, true));
                if (fresh) {
                  queryClient.setQueryData<ProjectSandboxesResponse>(
                    queryKeys.projectSandboxes(activeProjectId),
                    fresh,
                  );
                  await queryClient.invalidateQueries({ queryKey: ["requirement"] });
                }
              }}
            >
              <Icon icon={RefreshCw} size={14} />
            </AsyncButton>
          </div>
        )}
      </div>

      <ScrollArea
        className="sb-req-scroll-area"
        overscrollContain
        scrollbarGutter
        viewportProps={{
          id: "home-content",
          ref: scrollRef,
          className: "sb-req-scroll",
          onScroll: (e) => {
            scrollTopRef.current = e.currentTarget.scrollTop;
          },
        }}
      >
        <div id="home-body">
          {!allReqList ? (
            reqListError ? (
              <p className="muted xs" role="alert">
                {t(language, "home.loadFailed")}
              </p>
            ) : (
              <RequirementListLoadingState language={language} />
            )
          ) : listSource.length === 0 ? (
            <div className="sb-empty-box py-6 px-3 text-center" data-testid="sb-empty-state">
              <p className="muted xs" style={{ margin: "0 0 10px" }}>
                {allBaseItems.length === 0
                  ? t(language, "home.emptyTitle")
                  : scope === "decisions"
                    ? t(language, "home.emptyDecisions")
                    : scope === "sandboxes"
                      ? t(language, "home.emptySandboxes")
                      : scope === "done"
                        ? t(language, "home.emptyDone")
                        : t(language, "home.emptyActive")}
              </p>
              {allBaseItems.length === 0 && (
                <Button
                  size="xs"
                  type="button"
                  data-action="open-new-req"
                  onClick={() => setModal({ kind: "new_req", goal: "" })}
                >
                  <Icon icon={Plus} size={14} /> {t(language, "home.emptyNew")}
                </Button>
              )}
            </div>
          ) : visible.length === 0 ? (
            <div className="sb-empty-box py-6 px-3 text-center" data-testid="sb-empty-search">
              <p className="muted xs" style={{ margin: "0 0 10px" }}>
                {t(language, "home.noMatch", { query })}
              </p>
              <Button
                size="xs"
                type="button"
                variant="outline"
                data-action="clear-search"
                onClick={() => setQuery("")}
              >
                <Icon icon={X} size={14} /> {t(language, "home.clearSearch")}
              </Button>
            </div>
          ) : (
            <div className="req-list" data-testid="req-list">
              {visible.map((item) => {
                const meta = STAGE_META[item.stage];
                const detail = progressDetail(item, language);
                const activeReqRun = findActiveRequirementRun(activeRunList, item.id, activeProjectId);
                const isSelected = selectedId === item.id;
                const isPendingDecision = pendingIdSet.has(item.id);
                const isBlockingDecision = isPendingDecision && isBlockingDecisionRequirement(item);
                const mergeInfo = mergeEntryMap.get(item.id);
                const sbItem = sandboxMap.get(item.id);
                const wrappingUp = item.completion?.status === "pending_wrapup" ||
                  (item.stage === "done" && item.github?.pr?.state === "merged");
                const canAutoSync = !wrappingUp && Boolean(sbItem?.drift?.canAutoSync);
                const reasonKey = mergeInfo ? (`home.orderReason.${mergeInfo.entry.reason}` as const) : null;
                const reasonTone = mergeInfo
                  ? mergeInfo.entry.reason === "main_conflict"
                    ? "error"
                    : mergeInfo.entry.reason === "sibling_conflict"
                      ? "warning"
                      : mergeInfo.entry.reason === "auto_mergeable"
                        ? "info"
                        : "success"
                  : null;
                const stageDotTone =
                  meta.tone === "danger"
                    ? "error"
                    : meta.tone === "warning"
                      ? "warning"
                      : meta.tone === "success"
                        ? "success"
                        : meta.tone === "info"
                          ? "info"
                          : "";
                return (
                  <div
                    key={item.id}
                    className={`req-row ${isSelected ? "active" : ""} ${isBlockingDecision ? "is-blocking" : isPendingDecision ? "is-decision" : ""}`}
                    data-action="open-req"
                    data-id={item.id}
                    data-testid={`req-row-${item.id}`}
                    data-pending-decision={isPendingDecision ? "true" : undefined}
                    data-merge-rank={mergeInfo ? String(mergeInfo.rank) : undefined}
                    aria-current={isSelected ? "true" : undefined}
                    tabIndex={0}
                    onClick={() => void openRequirement(item.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void openRequirement(item.id);
                      }
                    }}
                  >
                    <div data-testid={`req-card-${item.id}`} className="sb-req-item-body">
                      <div className="sb-req-item-head">
                        <div className="sb-req-item-id-group">
                          <span className="req-id">{item.id}</span>
                          {item.kind === "bug" && (
                            <Badge variant="error" size="sm" data-testid={`req-bug-badge-${item.id}`}>
                              <Icon icon={Bug} size={14} /> {t(language, "kind.bugBadge")}
                            </Badge>
                          )}
                          {isPendingDecision && (
                            <Badge
                              size="sm"
                              variant={isBlockingDecision ? "error" : "warning"}
                              data-testid={`req-decision-badge-${item.id}`}
                            >
                              <Icon icon={isBlockingDecision ? CircleAlert : Clock} size={14} />{" "}
                              {translateRef(
                                language,
                                item.decisionReasonKey,
                                item.decisionReason ?? t(language, "home.decisionFallback"),
                                item.decisionReasonParams,
                              )}
                            </Badge>
                          )}
                        </div>
                        <span className="req-time">{relativeTime(item.updatedAt, language)}</span>
                      </div>
                      <div className="req-title">{item.title}</div>
                      <div className="req-sub">
                        <span className="inline-flex items-center gap-1 text-foreground/80">
                          <span className={`status-dot ${stageDotTone}`} aria-hidden="true" />
                          <Icon icon={STAGE_ICONS[item.stage]} size={14} className="text-muted-foreground" />
                          <span>{meta.labels[language]}</span>
                        </span>
                        {item.github?.issue && (
                          <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-muted-foreground">
                            <Icon icon={Link2} size={14} /> #{item.github.issue.number}
                          </span>
                        )}
                        {item.github?.pr && (
                          <span
                            className={`inline-flex items-center gap-0.5 font-mono text-[11px] ${
                              item.github.pr.state === "merged" ? "text-success-foreground" : "text-info-foreground"
                            }`}
                          >
                            <Icon icon={GitPullRequest} size={14} /> #{item.github.pr.number}
                          </span>
                        )}
                        {activeReqRun && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-info-foreground">
                            <span className="pulse-dot" />
                            <span className="truncate max-w-[140px]">
                              {t(language, "home.running", {
                                harness: activeReqRun.harness,
                                model: activeReqRun.model,
                              })}
                            </span>
                          </span>
                        )}
                        {detail && <span className="truncate" data-testid={`req-completion-${item.id}`} title={item.completion?.reason ?? undefined}>{detail}</span>}
                      </div>
                      {(mergeInfo || sbItem) && (
                        <div className="req-sandbox-strip" data-testid={`req-sandbox-strip-${item.id}`}>
                          <div className="req-sandbox-badges">
                            {wrappingUp ? (
                              <Badge variant="warning">{progressDetail(item, language)}</Badge>
                            ) : mergeInfo && reasonKey && reasonTone ? (
                              <>
                                <Badge variant="secondary" data-testid={`merge-order-rank-${item.id}`}>
                                  #{mergeInfo.rank}
                                </Badge>
                                <Badge variant={reasonTone}>{t(language, reasonKey)}</Badge>
                                {mergeInfo.entry.behindCount > 0 && (
                                  <Badge variant={mergeInfo.entry.conflictFiles.length > 0 ? "error" : "warning"}>
                                    -{mergeInfo.entry.behindCount}
                                  </Badge>
                                )}
                              </>
                            ) : null}
                          </div>
                          {canAutoSync && (
                            <AsyncButton
                              size="xs"
                              type="button"
                              variant="outline"
                              data-testid={`req-sync-sandbox-btn-${item.id}`}
                              disabled={busy}
                              onAction={(event) => {
                                event.stopPropagation();
                                return syncSandboxBaseAction(item.id);
                              }}
                            >
                              <Icon icon={RefreshCw} size={14} /> {t(language, "ws.sandboxDrift.sync")}
                            </AsyncButton>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
