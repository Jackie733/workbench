import { t, type UiLanguage } from "../i18n.ts";
import type { ProjectGroupMode, ProjectSortMode } from "./contracts.ts";

export interface SortableProjectLike {
  id: string;
  name: string;
  nodeId?: string;
  nodeName?: string;
  addedAt: number;
  lastOpenedAt: number;
  activeCount: number;
  decisionCount: number;
  runningCount: number;
  pinned?: boolean;
}

export interface ProjectGroupSection<T extends SortableProjectLike> {
  key: string;
  label: string;
  projects: T[];
}

export function sortHubProjects<T extends SortableProjectLike>(
  projects: readonly T[],
  sortMode: ProjectSortMode,
  recentOrder?: ReadonlyMap<string, number>,
): T[] {
  const stableTieBreak = (a: T, b: T) =>
    a.name.localeCompare(b.name, "zh-CN") || a.addedAt - b.addedAt || a.id.localeCompare(b.id);

  return [...projects].sort((a, b) => {
    const aPin = a.pinned ? 1 : 0;
    const bPin = b.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    switch (sortMode) {
      case "attention": {
        if (a.decisionCount !== b.decisionCount) return b.decisionCount - a.decisionCount;
        if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
        if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
        return stableTieBreak(a, b);
      }
      case "recent": {
        const aTime = recentOrder?.get(a.id) ?? a.lastOpenedAt;
        const bTime = recentOrder?.get(b.id) ?? b.lastOpenedAt;
        return bTime - aTime || stableTieBreak(a, b);
      }
      case "name":
        return stableTieBreak(a, b);
      case "added":
        return b.addedAt - a.addedAt || stableTieBreak(a, b);
    }
  });
}

export function groupHubProjects<T extends SortableProjectLike>(
  projects: readonly T[],
  groupMode: ProjectGroupMode,
  sortMode: ProjectSortMode,
  language: UiLanguage = "zh-CN",
  recentOrder?: ReadonlyMap<string, number>,
): ProjectGroupSection<T>[] {
  const sorted = sortHubProjects(projects, sortMode, recentOrder);
  if (groupMode === "none" || sorted.length === 0) {
    return [{ key: "all", label: "", projects: sorted }];
  }
  if (groupMode === "node") {
    const local: T[] = [];
    const byNode = new Map<string, { label: string; list: T[] }>();
    for (const p of sorted) {
      const isRemote = Boolean(p.nodeId && p.nodeId !== "local");
      if (!isRemote) {
        local.push(p);
      } else {
        const key = p.nodeId!;
        let entry = byNode.get(key);
        if (!entry) {
          entry = { label: p.nodeName ?? key, list: [] };
          byNode.set(key, entry);
        }
        entry.list.push(p);
      }
    }
    const sections: ProjectGroupSection<T>[] = [];
    if (local.length > 0) {
      sections.push({ key: "node:local", label: t(language, "sidebar.group.local"), projects: local });
    }
    for (const [nodeId, entry] of byNode.entries()) {
      sections.push({ key: `node:${nodeId}`, label: entry.label, projects: entry.list });
    }
    return sections;
  }
  const active: T[] = [];
  const idle: T[] = [];
  for (const p of sorted) {
    if (p.decisionCount > 0 || p.runningCount > 0 || p.activeCount > 0) active.push(p);
    else idle.push(p);
  }
  const sections: ProjectGroupSection<T>[] = [];
  if (active.length > 0) {
    sections.push({ key: "status:active", label: t(language, "sidebar.group.active"), projects: active });
  }
  if (idle.length > 0) {
    sections.push({ key: "status:idle", label: t(language, "sidebar.group.idle"), projects: idle });
  }
  return sections;
}
