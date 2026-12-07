import { useMemo } from "react";
import {
  Bug,
  CircleAlert,
  Clock,
  FolderPlus,
  GitPullRequest,
  Link2,
  MessageSquare,
} from "lucide-react";
import type { OutputLanguage } from "../../core/types.ts";
import { t, translateRef } from "../i18n.ts";
import {
  backHome,
  initProjectSubmit,
  openAddProjectModal,
  openRequirement,
  startNewProjectThread,
  switchProject,
  syncSandboxBaseAction,
  useProjectQuery,
  useProjectSandboxesQuery,
  useRequirementsQuery,
  useThreadsQuery,
} from "../queries.ts";
import {
  filteredItems,
  findActiveRequirementRun,
  isBlockingDecisionRequirement,
  orderUnifiedRequirements,
  progressDetail,
  relativeTime,
  STAGE_META,
} from "../state.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { sandboxSyncKey, useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { RequirementListLoadingState } from "./RequirementListLoadingState.tsx";
import { AsyncButton } from "./ui/async-button.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "./ui/card.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./ui/empty.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Radio, RadioGroup } from "./ui/radio-group.tsx";
import { SimpleSelect } from "./ui/select.tsx";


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
            {t(language, "hub.addLocal")}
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
            {t(language, hasHistory ? "home.newRequirement" : "home.emptyNew")}
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="empty-discuss-btn"
            onClick={() => startNewProjectThread()}
          >
            {t(language, "drawer.newThread")}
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

/**
 * 刚创建需求/Bug 且当前没有选中项时的列表引导态。
 * 不自动进入新需求详情，用户可点击左侧列表中的新行继续。
 */
export function RequirementListHomeCard() {
  const language = useUiStore((s) => s.language);
  return (
    <div className="mx-auto my-12 max-w-lg" data-testid="list-home-card">
      <Empty className="py-10 md:py-12">
        <EmptyHeader>
          <EmptyTitle>{t(language, "home.listHomeTitle")}</EmptyTitle>
          <EmptyDescription>{t(language, "home.listHomeDesc")}</EmptyDescription>
        </EmptyHeader>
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
          {t(language, "init.submit")}
        </Button>
      </CardFooter>
    </Card>
  );
}

export interface HomeViewProps {
  projectId?: string | null;
  projectRoot?: string | null;
  initialized?: boolean;
  isActiveProject?: boolean;
}

export function HomeView(props: HomeViewProps = {}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const threadFocusMode = useUiStore((s) => s.threadFocusMode);
  const scope = useUiStore((s) => s.scope);
  const query = useUiStore((s) => s.query);
  const setQuery = useUiStore((s) => s.setQuery);

  const syncingSandboxes = useUiStore((s) => s.syncingSandboxes);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingApprovalsByRun = useStreamStore((s) => s.pendingApprovalsByRun);

  const isActiveProject = props.isActiveProject ?? true;
  const targetProjectId = props.projectId !== undefined ? props.projectId : activeProjectId;
  const projectKey = targetProjectId ?? "local";
  const activeThreadId = useUiStore((s) => s.activeThreadIdByProject[targetProjectId || "__local__"]);
  const { data: project } = useProjectQuery(isActiveProject ? activeProjectId : targetProjectId);
  const targetProjectRoot = props.projectRoot !== undefined ? props.projectRoot : project?.root ?? null;
  const isInitialized = props.initialized !== undefined ? props.initialized : Boolean(project?.initialized);

  const { data: allReqList, isError: reqListError } = useRequirementsQuery(targetProjectId, "all", isInitialized);
  const { data: sandboxesData } = useProjectSandboxesQuery(targetProjectId, isInitialized);
  const { data: threadsData } = useThreadsQuery(targetProjectId, isInitialized);

  const allBaseItems = useMemo(() => allReqList?.items ?? [], [allReqList]);
  const mergeOrder = sandboxesData?.mergeOrder ?? null;
  const activeSandboxes = useMemo(() => sandboxesData?.sandboxes ?? [], [sandboxesData]);
  const activeRunList = useMemo(() => Object.values(activeRuns), [activeRuns]);
  const approvalCountByReq = useMemo(() => {
    const counts = new Map<string, number>();
    for (const list of Object.values(pendingApprovalsByRun)) {
      for (const item of list) {
        if (!item.requirementId) continue;
        if (targetProjectId && item.projectId && item.projectId !== targetProjectId) continue;
        if (targetProjectRoot && item.root && item.root !== targetProjectRoot) continue;
        counts.set(item.requirementId, (counts.get(item.requirementId) ?? 0) + 1);
      }
    }
    return counts;
  }, [pendingApprovalsByRun, targetProjectId, targetProjectRoot]);

  const { items: listSource, pendingIdSet } = useMemo(() => orderUnifiedRequirements({
    allItems: allBaseItems,
    scope,
    runs: activeRunList,
    projectId: targetProjectId,
  }), [allBaseItems, scope, activeRunList, targetProjectId]);

  const mergeEntryMap = useMemo(() => {
    const map = new Map<string, { entry: NonNullable<typeof mergeOrder>["ordered"][number]; rank: number }>();
    (mergeOrder?.ordered ?? []).forEach((entry, idx) => {
      map.set(entry.requirementId, { entry, rank: idx + 1 });
    });
    return map;
  }, [mergeOrder]);
  const sandboxMap = useMemo(() => new Map(activeSandboxes.map((s) => [s.requirementId, s])), [activeSandboxes]);

  const visible = useMemo(() => filteredItems(listSource, query, language), [listSource, query, language]);
  const visibleThreads = useMemo(() => {
    // 左侧项目话题列表仅展示项目全局自由会话，需求专属会话归属各自需求详情页。
    const rawThreads = (threadsData?.threads ?? []).filter((thr) => !thr.requirementId);
    if (scope === "decisions" || scope === "done") return [];
    const q = query.trim().toLowerCase();
    if (!q) return rawThreads;
    return rawThreads.filter((thr) => {
      const hay = `${thr.title ?? ""} ${thr.relatedReqIds.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [threadsData?.threads, scope, query]);

  const handleOpenRequirement = async (reqId: string) => {
    if (!isActiveProject && targetProjectId) {
      await switchProject(targetProjectId);
    }
    await openRequirement(reqId);
  };

  const handleOpenThread = async (threadId: string) => {
    if (!isActiveProject && targetProjectId) {
      await switchProject(targetProjectId);
    }
    const ui = useUiStore.getState();
    ui.setMainView("workspace");
    ui.setSelectedId(null);
    ui.setSuppressDefaultSelection(true);
    ui.setThreadFocusMode(true);
    ui.setActiveThreadId(targetProjectId, threadId);
    ui.setSidebarOpen(false);
  };

  return (
    <div
      className="sb-tree-req-group"
      data-testid={isActiveProject ? "home-view" : `project-home-${projectKey}`}
    >
      <div id={isActiveProject ? "home-body" : `project-home-body-${projectKey}`}>
        {!allReqList ? (
          reqListError ? (
            <p className="muted xs" role="alert">
              {t(language, "home.loadFailed")}
            </p>
          ) : (
            <RequirementListLoadingState language={language} />
          )
        ) : listSource.length === 0 && visibleThreads.length === 0 ? (
          <div
            className="sb-empty-box py-3 px-2 text-center"
            data-testid={isActiveProject ? "sb-empty-state" : `project-empty-${projectKey}`}
          >
            <p className="muted xs" style={{ margin: 0 }}>
              {allBaseItems.length === 0
                ? t(language, "home.emptyTitle")
                : scope === "decisions"
                  ? t(language, "home.emptyDecisions")
                  : scope === "done"
                    ? t(language, "home.emptyDone")
                    : t(language, "home.emptyActive")}
            </p>
          </div>
        ) : visible.length === 0 && visibleThreads.length === 0 ? (
          <div
            className="sb-empty-box py-3 px-2 text-center"
            data-testid={isActiveProject ? "sb-empty-search" : `project-empty-search-${projectKey}`}
          >
            <p className="muted xs" style={{ margin: "0 0 8px" }}>
              {t(language, "home.noMatch", { query })}
            </p>
            <Button
              size="xs"
              type="button"
              variant="outline"
              data-action="clear-search"
              onClick={() => setQuery("")}
            >
              {t(language, "home.clearSearch")}
            </Button>
          </div>
        ) : (
          <>
            {visible.length > 0 && (
              <div
                className="req-list"
                data-testid={isActiveProject ? "req-list" : `project-req-list-${projectKey}`}
              >
                {visible.map((item) => {
                  const meta = STAGE_META[item.stage];
                  const detail = progressDetail(item, language);
                  const activeReqRun = findActiveRequirementRun(activeRunList, item.id, targetProjectId);
                  const reqApprovalCount = approvalCountByReq.get(item.id) ?? 0;
                  const isSelected = isActiveProject && !threadFocusMode && selectedId === item.id;
                  const isPendingDecision = pendingIdSet.has(item.id);
                  const isBlockingDecision = isPendingDecision && isBlockingDecisionRequirement(item);
                  const mergeInfo = mergeEntryMap.get(item.id);
                  const sbItem = sandboxMap.get(item.id);
                  const wrappingUp = item.completion?.status === "pending_wrapup" ||
                    (item.stage === "done" && item.github?.pr?.state === "merged");
                  const canAutoSync = !item.archivedAt && !wrappingUp && Boolean(sbItem?.drift?.canAutoSync);
                  const isSyncing = Boolean(syncingSandboxes[sandboxSyncKey(targetProjectId, item.id)]);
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
                  const reqDotTone =
                    reqApprovalCount > 0 || isBlockingDecision
                      ? "approval-pending"
                      : activeReqRun
                        ? "running"
                        : isPendingDecision
                          ? "warn"
                          : item.stage === "done"
                            ? "ready"
                            : item.stage === "planning" || item.stage === "coding"
                              ? "info"
                              : "";
                  const hasExtraMeta = Boolean(
                    item.github?.issue || item.github?.pr || activeReqRun || detail,
                  );
                  return (
                    <div
                      key={item.id}
                      className={`req-row ${isSelected ? "active" : ""} ${isBlockingDecision ? "is-blocking" : isPendingDecision ? "is-decision" : ""}`}
                      data-action="open-req"
                      data-id={item.id}
                      data-testid={isActiveProject ? `req-row-${item.id}` : `project-req-row-${projectKey}-${item.id}`}
                      data-pending-decision={isPendingDecision ? "true" : undefined}
                      data-merge-rank={mergeInfo ? String(mergeInfo.rank) : undefined}
                      aria-current={isSelected ? "true" : undefined}
                      tabIndex={0}
                      onClick={() => void handleOpenRequirement(item.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void handleOpenRequirement(item.id);
                        }
                      }}
                    >
                      <div
                        data-testid={isActiveProject ? `req-card-${item.id}` : `project-req-card-${projectKey}-${item.id}`}
                        className="sb-req-item-body"
                      >
                        <div className="sb-req-item-head">
                          <div className="sb-req-item-id-group">
                            <span className={`sb-dot ${reqDotTone}`} aria-hidden="true" />
                            <span className="req-id">{item.id}</span>
                            {!hasExtraMeta && !isPendingDecision && reqApprovalCount === 0 && item.kind !== "bug" && (
                              <span className="req-sub sb-req-stage-inline">{meta.labels[language]}</span>
                            )}
                            {reqApprovalCount > 0 && (
                              <Badge
                                variant="error"
                                size="sm"
                                data-testid={isActiveProject ? `req-approval-badge-${item.id}` : `project-req-approval-badge-${projectKey}-${item.id}`}
                              >
                                {t(language, "approval.reqBadge", { count: reqApprovalCount })}
                              </Badge>
                            )}
                            {item.kind === "bug" && (
                              <Badge
                                variant="error"
                                size="sm"
                                data-testid={isActiveProject ? `req-bug-badge-${item.id}` : `project-req-bug-badge-${projectKey}-${item.id}`}
                              >
                                <Icon icon={Bug} size={14} /> {t(language, "kind.bugBadge")}
                              </Badge>
                            )}
                            {isPendingDecision && (
                              <Badge
                                size="sm"
                                variant={isBlockingDecision ? "error" : "warning"}
                                data-testid={isActiveProject ? `req-decision-badge-${item.id}` : `project-req-decision-badge-${projectKey}-${item.id}`}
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
                        <div className="req-title" title={item.title}>{item.title}</div>
                        {(hasExtraMeta || isPendingDecision || reqApprovalCount > 0 || item.kind === "bug") && (
                          <div className="req-sub">
                            <span>{meta.labels[language]}</span>
                            {item.github?.issue && (
                              <span className="inline-flex items-center gap-0.5 font-mono text-xs text-muted-foreground">
                                <Icon icon={Link2} size={14} /> #{item.github.issue.number}
                              </span>
                            )}
                            {item.github?.pr && (
                              <span
                                className={`inline-flex items-center gap-0.5 font-mono text-xs ${
                                  item.github.pr.state === "merged" ? "text-success-foreground" : "text-info-foreground"
                                }`}
                              >
                                <Icon icon={GitPullRequest} size={14} /> #{item.github.pr.number}
                              </span>
                            )}
                            {activeReqRun && (
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-info-foreground">
                                <span className="pulse-dot" />
                                <span className="truncate max-w-[140px]">
                                  {t(language, "home.running", {
                                    harness: activeReqRun.harness,
                                    model: activeReqRun.model,
                                  })}
                                </span>
                              </span>
                            )}
                            {detail && (
                              <span
                                className="truncate"
                                data-testid={isActiveProject ? `req-completion-${item.id}` : `project-req-completion-${projectKey}-${item.id}`}
                                title={item.completion?.reason ?? undefined}
                              >
                                {detail}
                              </span>
                            )}
                          </div>
                        )}
                        {(mergeInfo || sbItem) && (
                          <div
                            className="req-sandbox-strip"
                            data-testid={isActiveProject ? `req-sandbox-strip-${item.id}` : `project-req-sandbox-strip-${projectKey}-${item.id}`}
                          >
                            <div className="req-sandbox-badges">
                              {wrappingUp ? (
                                <Badge variant="warning">{progressDetail(item, language)}</Badge>
                              ) : mergeInfo && reasonKey && reasonTone ? (
                                <>
                                  <Badge
                                    variant="secondary"
                                    data-testid={isActiveProject ? `merge-order-rank-${item.id}` : `project-merge-order-rank-${projectKey}-${item.id}`}
                                  >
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
                                disabled={isSyncing || Boolean(activeReqRun)}
                                loading={isSyncing}
                                onAction={(event) => {
                                  event.stopPropagation();
                                  return syncSandboxBaseAction(item.id, { projectId: targetProjectId });
                                }}
                              >
                                {t(language, "ws.sandboxDrift.sync")}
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

            {visibleThreads.length > 0 && (
              <div className="sb-thread-list" data-testid={isActiveProject ? "sidebar-thread-list" : `project-thread-list-${projectKey}`}>
                {visibleThreads.map((thr) => {
                  const isThreadSelected = isActiveProject && threadFocusMode && activeThreadId === thr.id;
                  const label = thr.title || t(language, "sidebar.threadFallback");
                  return (
                    <button
                      key={thr.id}
                      type="button"
                      className={`sb-thread-row ${isThreadSelected ? "active" : ""}`}
                      data-testid={isActiveProject ? `sidebar-thread-${thr.id}` : `project-thread-${projectKey}-${thr.id}`}
                      aria-current={isThreadSelected ? "true" : undefined}
                      title={label}
                      onClick={() => void handleOpenThread(thr.id)}
                    >
                      <Icon icon={MessageSquare} size={14} className="sb-thread-icon" />
                      <span className="sb-thread-title">{label}</span>
                      <span className="req-time">{relativeTime(thr.updatedAt, language)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
