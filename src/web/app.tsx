import { QueryRefreshNotice } from "./components/QueryRefreshNotice.tsx";
import { Component, Suspense, lazy, useEffect, useMemo, useRef, type ErrorInfo, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { AnchoredToastProvider, ToastProvider } from "./components/ui/toast.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import {
  EmptyHubCard,
  EmptyRequirementsCard,
  InitCard,
  RequirementListHomeCard,
} from "./components/HomeView.tsx";
import { CenterStage } from "./components/CenterStage.tsx";
import { HubSidebar } from "./components/HubSidebar.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { Modals } from "./components/Modals.tsx";
import { RightInspector } from "./components/RightInspector.tsx";
import { Topbar } from "./components/Topbar.tsx";
import { WorkspaceLoadingState } from "./components/WorkspaceLoadingState.tsx";
import { ScrollArea } from "./components/ui/scroll-area.tsx";
import { Spinner } from "./components/ui/spinner.tsx";

const InsightsView = lazy(() =>
  import("./components/InsightsView.tsx").then((m) => ({ default: m.InsightsView })),
);
import {
  isRequirementNotFoundError,
  queryClient,
  queryKeys,
  useAuthStatusQuery,
  useHubStateQuery,
  useProjectQuery,
  useRequirementQuery,
  useRequirementsQuery,
  useWorkbenchWsSync,
} from "./queries.ts";
import {
  filterRequirementsByScope,
  partitionPendingDecisions,
  pickDefaultRequirementId,
  shouldAutoSelectRequirement,
  type WorkspaceTab,
} from "./state.ts";
import { useStreamStore } from "./stores/streamStore.ts";
import { useUiStore } from "./stores/uiStore.ts";
import { applyDocumentLanguage, describeClientError, t } from "./i18n.ts";
import { countHubAttention, formatAttentionDocumentTitle } from "./notifications/attention.ts";

class RootErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): { hasError: boolean; message: string } {
    return { hasError: true, message: error?.message || "Unexpected UI render error" };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[workbench] UI render error:", error, info.componentStack);
  }

  override render() {
    if (!this.state.hasError) return this.props.children;
    const isEn = useUiStore.getState().language === "en";
    return (
      <div className="shell" data-testid="root-error-fallback" style={{ paddingTop: 48 }}>
        <div className="surface-card" style={{ maxWidth: 560, margin: "0 auto", padding: 20 }}>
          <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>
            {isEn ? "Interface encountered a runtime error" : "工作台界面发生渲染异常"}
          </h2>
          <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
            {this.state.message}
          </p>
          <button
            type="button"
            className="btn sm primary"
            onClick={() => {
              this.setState({ hasError: false, message: "" });
              if (typeof window !== "undefined") window.location.reload();
            }}
          >
            {isEn ? "Reload Workbench" : "重新加载工作台"}
          </button>
        </div>
      </div>
    );
  }
}

function WorkbenchShell() {
  useWorkbenchWsSync(true);
  const theme = useUiStore((s) => s.theme);
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const mainView = useUiStore((s) => s.mainView);
  const selectedId = useUiStore((s) => s.selectedId);
  const threadFocusMode = useUiStore((s) => s.threadFocusMode);
  const suppressDefaultSelection = useUiStore((s) => s.suppressDefaultSelection);
  const scope = useUiStore((s) => s.scope);
  const drawerOpen = useUiStore((s) => s.drawerOpen);
  const desktopSidebarOpen = useUiStore((s) => s.desktopSidebarOpen);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const urlInitializedRef = useRef(false);

  useEffect(() => {
    if (urlInitializedRef.current || typeof window === "undefined") return;
    urlInitializedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const reqParam = params.get("req")?.trim();
    const tabParam = params.get("tab")?.trim() as WorkspaceTab | null;
    const ui = useUiStore.getState();
    if (reqParam && /^REQ-\d+$/i.test(reqParam)) {
      ui.setSelectedId(reqParam.toUpperCase());
    }
    if (tabParam === "spec" || tabParam === "diff" || tabParam === "changes" || tabParam === "timeline") {
      ui.setWorkspaceTab(tabParam);
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (mainView === "insights") {
      url.searchParams.set("view", "insights");
    } else {
      url.searchParams.delete("view");
    }
    if (url.toString() !== window.location.href) {
      window.history.replaceState(null, "", url.toString());
    }
  }, [mainView]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    applyDocumentLanguage(language);
  }, [language]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "\\") {
        const ui = useUiStore.getState();
        if (ui.mainView !== "insights") {
          ev.preventDefault();
          ui.setDrawerOpen(!ui.drawerOpen);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const {
    data: hub,
    isLoading: hubLoading,
    isError: hubIsError,
    error: hubError,
    refetch: refetchHub,
  } = useHubStateQuery();
  const {
    data: project,
    isLoading: projectLoading,
    isError: projectIsError,
    error: projectError,
    refetch: refetchProject,
  } = useProjectQuery(activeProjectId);

  const noHubProject = Boolean(hub?.hubMode && hub.projects.length === 0);
  const projectReady = Boolean(project?.initialized && !noHubProject);
  const hubLoadError = hubIsError && !hub;
  const projectLoadError = !noHubProject && projectIsError && !project;
  const workspacePending = (hubLoading && !hub) ||
    (!noHubProject && projectLoading && !project);
  // Reserve the final workspace geometry before project data arrives.
  const workspaceLayout = projectReady || (mainView !== "insights" && (workspacePending || hubLoadError || projectLoadError));
  const showSidebar = Boolean(hub?.hubMode || project?.initialized || (mainView !== "insights" && workspacePending));
  const canShowDrawer = Boolean(projectReady && mainView !== "insights" && selectedId);
  const showDrawer = canShowDrawer && drawerOpen;
  const shellWide = mainView === "insights";

  const { data: allReqList, isError: reqListError } = useRequirementsQuery(activeProjectId, "all", projectReady);
  const {
    data: selectedReqData,
    isError: selectedReqIsError,
    error: selectedReqError,
    refetch: refetchSelectedReq,
  } = useRequirementQuery(
    activeProjectId,
    projectReady ? selectedId : null,
  );
  const selectedReqNotFound = selectedReqIsError && isRequirementNotFoundError(selectedReqError);
  const selectedReqLoadError = selectedReqIsError && !selectedReqNotFound;
  const showCenterStage = Boolean(
    mainView !== "insights" &&
      projectReady &&
      !workspacePending &&
      ((selectedId && Boolean(selectedReqData?.detail)) || threadFocusMode),
  );

  const attentionCount = hub?.hubMode
    ? countHubAttention(hub.projects ?? [])
    : partitionPendingDecisions(
        filterRequirementsByScope(allReqList?.items ?? [], "active"),
        Object.values(activeRuns),
        activeProjectId,
      ).humanPending.length;

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatAttentionDocumentTitle(attentionCount, language);
  }, [attentionCount, language]);

  useEffect(() => {
    if (!projectReady || !selectedId || !selectedReqNotFound) return;
    useUiStore.getState().setSelectedId(null);
  }, [projectReady, selectedId, selectedReqNotFound]);

  const defaultId = useMemo(() => {
    if (!projectReady || selectedId !== null || !allReqList) return null;
    const allItems = allReqList.items.filter(
      (item) =>
        !isRequirementNotFoundError(
          queryClient.getQueryState(queryKeys.requirement(activeProjectId, item.id))?.error,
        ),
    );
    if (allItems.length === 0) return null;
    const runsList = Object.values(activeRuns);
    const scopedItems =
      scope === "decisions"
        ? partitionPendingDecisions(filterRequirementsByScope(allItems, "active"), runsList, activeProjectId).humanPending
        : filterRequirementsByScope(allItems, scope);
    return pickDefaultRequirementId(scopedItems, runsList, activeProjectId);
  }, [projectReady, selectedId, scope, allReqList, activeRuns, activeProjectId]);

  useEffect(() => {
    const ui = useUiStore.getState();
    if (
      ui.activeProjectId === activeProjectId &&
      ui.scope === scope &&
      shouldAutoSelectRequirement({
        projectReady,
        selectedId: ui.selectedId,
        defaultId,
        suppressDefaultSelection,
      }) &&
      defaultId
    ) {
      ui.setSelectedId(defaultId);
    }
  }, [activeProjectId, defaultId, projectReady, scope, selectedId, suppressDefaultSelection]);

  return (
    <>
      <div id="main-root" className={`app-shell isolate ${workspaceLayout ? "detail-mode" : ""} ${mainView === "insights" ? "insights-mode" : ""}`}>
        <Topbar />
        <div
          ref={layoutRef}
          className={`hub-layout ${showSidebar ? "with-sidebar" : ""} ${showSidebar && !desktopSidebarOpen ? "sidebar-collapsed" : ""} ${showDrawer ? "with-drawer" : ""}`}
        >
          {showSidebar && <HubSidebar layoutRef={layoutRef} />}
          <div className="hub-workspace" ref={workspaceRef}>
            <div className="main-stage">
              {showCenterStage ? (
                <>
                  <QueryRefreshNotice projectId={activeProjectId} />
                  <CenterStage />
                </>
              ) : (
                <ScrollArea
                  className={`shell-scroll ${mainView === "insights" || !workspaceLayout ? "is-page-scroll" : ""}`}
                  overscrollContain
                  fill={mainView !== "insights" && workspaceLayout}
                >
                  <div className={`shell ${shellWide ? "shell-wide" : ""}`}>
                    <QueryRefreshNotice projectId={activeProjectId} />
                    {mainView === "insights" ? (
                      <Suspense fallback={<WorkspaceLoadingState selectedId={null} language={language} />}>
                        <InsightsView />
                      </Suspense>
                    ) : hubLoadError || projectLoadError ? (
                      <WorkspaceLoadingState
                        selectedId={null}
                        language={language}
                        isError
                        errorTitle={t(language, hubLoadError ? "ws.hubLoadFailedTitle" : "ws.projectLoadFailedTitle")}
                        errorMessage={describeClientError(language, hubLoadError ? hubError : projectError)}
                        onRetry={() => (hubLoadError ? refetchHub() : refetchProject())}
                      />
                    ) : workspacePending || (projectReady && selectedId && !selectedReqData?.detail) ? (
                      <WorkspaceLoadingState
                        selectedId={selectedId}
                        language={language}
                        isError={selectedReqLoadError}
                        errorMessage={selectedReqLoadError ? describeClientError(language, selectedReqError) : undefined}
                        onRetry={selectedReqLoadError ? () => refetchSelectedReq() : undefined}
                      />
                    ) : noHubProject ? (
                      <EmptyHubCard />
                    ) : !project?.initialized ? (
                      <InitCard />
                    ) : suppressDefaultSelection ? (
                      <RequirementListHomeCard />
                    ) : !allReqList || defaultId ? (
                      reqListError && !allReqList ? (
                        <p className="muted" role="alert">
                          {t(language, "home.loadFailed")}
                        </p>
                      ) : (
                        <WorkspaceLoadingState
                          selectedId={null}
                          language={language}
                        />
                      )
                    ) : (
                      <EmptyRequirementsCard hasHistory={allReqList.items.length > 0} />
                    )}
                  </div>
                </ScrollArea>
              )}
            </div>
            {canShowDrawer && <RightInspector workspaceRef={workspaceRef} />}
          </div>
        </div>
      </div>
      <div id="modal-root">
        <Modals />
      </div>
    </>
  );
}

function AuthGate() {
  const theme = useUiStore((s) => s.theme);
  const language = useUiStore((s) => s.language);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    applyDocumentLanguage(language);
  }, [language]);

  useEffect(() => {
    const onUnauthorized = () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.authStatus });
    };
    window.addEventListener("wb:unauthorized", onUnauthorized);
    return () => window.removeEventListener("wb:unauthorized", onUnauthorized);
  }, []);

  const { data: auth, isLoading } = useAuthStatusQuery();

  if (isLoading && !auth) {
    return (
      <div className="app-boot" role="status" aria-label={t(language, "app.authChecking")}>
        <Spinner aria-hidden="true" aria-label={undefined} role={undefined} className="app-boot-spinner" />
        <strong>Workbench</strong>
      </div>
    );
  }

  if (auth?.required && !auth.authenticated) {
    return (
      <LoginView
        onAuthenticated={() => {
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  return <WorkbenchShell />;
}

applyDocumentLanguage(useUiStore.getState().language);
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "insights") {
  useUiStore.getState().setMainView("insights");
}
const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ToastProvider position="top-right" timeout={4000} limit={4}>
          <AnchoredToastProvider>
            <TooltipProvider delay={300}>
              <AuthGate />
            </TooltipProvider>
          </AnchoredToastProvider>
        </ToastProvider>
      </QueryClientProvider>
    </RootErrorBoundary>,
  );
}
