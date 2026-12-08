import { create } from "zustand";
import type {
  AttachmentMeta,
  ModelTarget,
  TaskFileMention,
  TaskInteractionMode,
  TaskPermissionMode,
  TaskTier,
} from "../../core/types.ts";

export interface TaskComposerDraft {
  text: string;
  mode: TaskInteractionMode;
  permissionMode: TaskPermissionMode;
  tier: TaskTier;
  useWorktree: boolean;
  runnerOverride: ModelTarget | null;
  attachments: AttachmentMeta[];
  mentions: TaskFileMention[];
  skillName: string | null;
}

export const EMPTY_DRAFT: TaskComposerDraft = {
  text: "",
  mode: "auto",
  permissionMode: "sandbox_auto",
  tier: "standard",
  useWorktree: true,
  runnerOverride: null,
  attachments: [],
  mentions: [],
  skillName: null,
};

interface DraftStoreState {
  draftsByKey: Record<string, TaskComposerDraft>;
  getDraft: (key: string) => TaskComposerDraft;
  patchDraft: (key: string, patch: Partial<TaskComposerDraft>) => void;
  addMention: (key: string, mention: TaskFileMention) => void;
  removeMention: (key: string, path: string) => void;
  addAttachments: (key: string, items: AttachmentMeta[]) => void;
  removeAttachment: (key: string, id: string) => void;
  clearAfterSend: (key: string) => void;
}

export const useDraftStore = create<DraftStoreState>((set, get) => ({
  draftsByKey: {},
  getDraft: (key) => get().draftsByKey[key] ?? EMPTY_DRAFT,
  patchDraft: (key, patch) =>
    set((s) => ({
      draftsByKey: {
        ...s.draftsByKey,
        [key]: { ...(s.draftsByKey[key] ?? EMPTY_DRAFT), ...patch },
      },
    })),
  addMention: (key, mention) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      if (prev.mentions.some((m) => m.path === mention.path && m.startLine === mention.startLine)) {
        return s;
      }
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, mentions: [...prev.mentions, mention] },
        },
      };
    }),
  removeMention: (key, filePath) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, mentions: prev.mentions.filter((m) => m.path !== filePath) },
        },
      };
    }),
  addAttachments: (key, items) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      const seen = new Set(prev.attachments.map((a) => a.id));
      const merged = [...prev.attachments, ...items.filter((i) => !seen.has(i.id))];
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, attachments: merged },
        },
      };
    }),
  removeAttachment: (key, id) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, attachments: prev.attachments.filter((a) => a.id !== id) },
        },
      };
    }),
  clearAfterSend: (key) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: {
            ...prev,
            text: "",
            attachments: [],
            mentions: [],
            skillName: null,
          },
        },
      };
    }),
}));
