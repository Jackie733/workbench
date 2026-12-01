import type { ModalState } from "../../state.ts";
import type {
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
} from "../../queries.ts";
import type { useUiStore } from "../../stores/uiStore.ts";
import type { UiLanguage } from "../../i18n.ts";

export interface ModalCommonProps {
  language: UiLanguage;
  busy: boolean;
  activeProjectId: string | null;
  effectiveProjectId: string | null;
  selectedId: string | null;
  setModal: ReturnType<typeof useUiStore.getState>["setModal"];
  modalInstanceId: number;
  close: () => void;
  closeSubmitted: () => void;
  showToastKey: ReturnType<typeof useUiStore.getState>["showToastKey"];
  setActiveProjectId: ReturnType<typeof useUiStore.getState>["setActiveProjectId"];
  setSelectedId: ReturnType<typeof useUiStore.getState>["setSelectedId"];
  setSelectedDiffFile: ReturnType<typeof useUiStore.getState>["setSelectedDiffFile"];
  setQuery: ReturnType<typeof useUiStore.getState>["setQuery"];
  hub: ReturnType<typeof useHubStateQuery>["data"];
  project: ReturnType<typeof useProjectQuery>["data"];
  projectSandboxes: ReturnType<typeof useProjectSandboxesQuery>["data"];
  detail: NonNullable<ReturnType<typeof useRequirementQuery>["data"]>["detail"] | null;
  runLock: ReturnType<typeof useRequirementRunLock>;
  runLocked: boolean;
  askLock: ReturnType<typeof useRequirementAskRun>;
  threadRunLock: ReturnType<typeof useThreadRun>;
  deliveryPreview: ReturnType<typeof useDeliveryQuery>["data"];
  githubStatus: ReturnType<typeof useGitHubStatusQuery>["data"];
  giteeStatus: ReturnType<typeof useGiteeStatusQuery>["data"];
  isGiteeProject: boolean;
}

export type ModalVariant<K extends NonNullable<ModalState>["kind"]> = Extract<NonNullable<ModalState>, { kind: K }>;
