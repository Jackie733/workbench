import { t } from "../i18n.ts";
import {
  useActiveThreadId,
  useDeliveryQuery,
  useGiteeStatusQuery,
  useGitHubStatusQuery,
  useHubStateQuery,
  useProjectQuery,
  useProjectSandboxesQuery,
  useRequirementAskRun,
  useRequirementQuery,
  useRequirementRunLock,
  useThreadRun,
} from "../queries.ts";
import type { ModalState } from "../state.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { ModalShell } from "./Primitives.tsx";
import { RoutingSettingsModal } from "./RoutingSettingsModal.tsx";
import { DialogHeader, DialogPanel, DialogTitle } from "./ui/dialog.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";
import { AddProjectModal } from "./modals/AddProjectModal.tsx";
import { DeliverModal } from "./modals/DeliverModal.tsx";
import { EditProjectModal } from "./modals/EditProjectModal.tsx";
import { NewRequirementModal } from "./modals/NewRequirementModal.tsx";
import { ObservabilityPricingModal } from "./modals/ObservabilityPricingModal.tsx";
import { RequirementRestoreDialog } from "./modals/RequirementRestoreDialog.tsx";
import {
  AcceptModal,
  LifecycleModal,
  RevisePlanModal,
  SpawnChildrenModal,
} from "./modals/RequirementLifecycleModals.tsx";
import {
  AnnotateAnchorModal,
  FeedbackModal,
  HandoffPreviewModal,
  LinkIssueModal,
} from "./modals/RequirementMiscModals.tsx";
import type { ModalCommonProps } from "./modals/shared.ts";

export function ActiveModal({ m }: { m: NonNullable<ModalState> }) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedId = useUiStore((s) => s.selectedId);
  const setModal = useUiStore((s) => s.setModal);
  const closeModal = useUiStore((s) => s.closeModal);
  const modalInstanceId = useUiStore((s) => s.modalInstanceId);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const setSelectedId = useUiStore((s) => s.setSelectedId);
  const setSelectedDiffFile = useUiStore((s) => s.setSelectedDiffFile);
  const setQuery = useUiStore((s) => s.setQuery);

  const { data: hub } = useHubStateQuery();
  const effectiveProjectId = activeProjectId ?? hub?.activeProjectId ?? null;
  const noHubProject = Boolean(hub?.hubMode && hub.projects.length === 0);
  const { data: project } = useProjectQuery(effectiveProjectId);
  const { data: projectSandboxes } = useProjectSandboxesQuery(
    effectiveProjectId,
    Boolean(!noHubProject && project?.initialized && m.kind === "new_req"),
  );
  const { data: reqData } = useRequirementQuery(effectiveProjectId, selectedId);
  const modalRequirementId = m.kind === "link_issue" ? m.requirementId : selectedId;
  const runLock = useRequirementRunLock(modalRequirementId);
  const askLock = useRequirementAskRun(modalRequirementId);
  const { activeThreadId } = useActiveThreadId(effectiveProjectId, Boolean(!noHubProject && project?.initialized));
  const threadRunLock = useThreadRun(activeThreadId);
  const { data: deliveryPreview } = useDeliveryQuery(
    activeProjectId,
    selectedId,
    Boolean(selectedId && m.kind === "deliver"),
  );
  const { data: githubStatus } = useGitHubStatusQuery(
    activeProjectId,
    Boolean(
      !noHubProject &&
        project?.initialized &&
        (m.kind === "new_req" || m.kind === "link_issue" || m.kind === "deliver"),
    ),
  );
  const { data: giteeStatus } = useGiteeStatusQuery(
    activeProjectId,
    Boolean(
      !noHubProject &&
        project?.initialized &&
        (m.kind === "new_req" || m.kind === "link_issue" || m.kind === "deliver"),
    ),
  );
  const isGiteeProject =
    project?.remoteProvider === "gitee" || Boolean(project?.project?.gitee);

  const close = () => setModal(null);
  // 异步提交完成时只关闭发起请求时的同一弹窗实例，避免旧请求误关用户后来打开的新弹窗。
  const closeSubmitted = () => {
    if (useUiStore.getState().activeProjectId === activeProjectId) closeModal(modalInstanceId);
  };
  const runLocked =
    m.kind === "accept" || m.kind === "accept_override"
      ? runLock !== null && runLock.action !== "review"
      : runLock !== null;
  const detail = reqData?.detail ?? null;

  const common: ModalCommonProps = {
    language,
    busy,
    activeProjectId,
    effectiveProjectId,
    selectedId,
    setModal,
    modalInstanceId,
    close,
    closeSubmitted,
    showToastKey,
    setActiveProjectId,
    setSelectedId,
    setSelectedDiffFile,
    setQuery,
    hub,
    project,
    projectSandboxes,
    detail,
    runLock,
    runLocked,
    askLock,
    threadRunLock,
    deliveryPreview,
    githubStatus,
    giteeStatus,
    isGiteeProject,
  };

  if (m.kind === "requirement_restore") return (
    <RequirementRestoreDialog
      key={`${modalInstanceId}:${m.projectId}:${m.id}`}
      projectId={m.projectId}
      id={m.id}
      onClose={() => closeModal(modalInstanceId)}
    />
  );
  if (m.kind === "new_req") return <NewRequirementModal m={m} common={common} />;
  if (m.kind === "add_project") return <AddProjectModal m={m} common={common} />;
  if (m.kind === "edit_project") return <EditProjectModal m={m} common={common} />;
  if (m.kind === "routing") return <RoutingSettingsModal modal={m} onClose={close} />;
  if (m.kind === "annotate_anchor") return <AnnotateAnchorModal m={m} common={common} />;
  if (m.kind === "handoff_preview") return <HandoffPreviewModal m={m} common={common} />;
  if (m.kind === "feedback") return <FeedbackModal m={m} common={common} />;
  if (m.kind === "accept" || m.kind === "accept_override") return <AcceptModal m={m} common={common} />;
  if (m.kind === "revise_plan") return <RevisePlanModal m={m} common={common} />;
  if (m.kind === "lifecycle") return <LifecycleModal m={m} common={common} />;
  if (m.kind === "link_issue") return <LinkIssueModal m={m} common={common} />;
  if (m.kind === "deliver") return <DeliverModal m={m} common={common} />;
  if (m.kind === "spawn_children") return <SpawnChildrenModal m={m} common={common} />;
  if (m.kind === "observability_pricing") return <ObservabilityPricingModal onClose={closeSubmitted} />;

  return (
    <ModalShell onClose={close} hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "debug.title")}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <ScrollArea className="h-auto max-h-[260px]" viewportProps={{ className: "max-h-[260px]" }} overscrollContain>
          <pre className="evidence-log">{m.text}</pre>
        </ScrollArea>
      </DialogPanel>
    </ModalShell>
  );
}
