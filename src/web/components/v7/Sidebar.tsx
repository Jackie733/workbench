import { useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Moon,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { TaskDerivedStatus, TaskSummary } from "../../../core/types.ts";
import { api, type HubProjectSummary } from "../../api.ts";
import { ApiError } from "../../api_error.ts";
import { invalidateProjectTasks, useHubStateQuery, useProjectQuery, useTasksQuery } from "../../queries.ts";
import { useUiStore, type TaskListFilter } from "../../stores/uiStore.ts";
import { BrandMark } from "../BrandMark.tsx";
import { Button } from "../ui/button.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";

function statusDotClass(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "bg-blue-500 animate-pulse shadow-[0_0_0_3px_rgba(59,130,246,0.2)]";
    case "needs_attention":
    case "checks_failed":
      return "bg-red-500 shadow-[0_0_0_3px_rgba(239,68,68,0.18)]";
    case "review_concern":
      return "bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.18)]";
    case "ready_to_deliver":
      return "bg-emerald-500";
    default:
      return "bg-neutral-400/70";
  }
}

function statusTooltip(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "后台运行中";
    case "needs_attention":
      return "需要你处理或审批";
    case "checks_failed":
      return "项目检查未通过";
    case "review_concern":
      return "有异构审查建议";
    case "ready_to_deliver":
      return "有改动待交付";
    case "closed":
      return "已关闭/已合并";
    default:
      return "空闲";
  }
}

function formatRelative(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function ProjectTaskRows({
  projectId,
  filter,
  searchQuery,
  onDirtyClosePrompt,
}: {
  projectId: string | null;
  filter: TaskListFilter;
  searchQuery: string;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const apiScope = filter === "closed" ? "closed" : "open";
  const { data } = useTasksQuery(projectId, apiScope, searchQuery, true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");

  const rawItems = data?.items ?? [];
  const items =
    filter === "attention"
      ? rawItems.filter(
          (t) =>
            t.derivedStatus === "needs_attention" ||
            t.derivedStatus === "checks_failed" ||
            t.derivedStatus === "review_concern",
        )
      : rawItems;

  if (items.length === 0) {
    return (
      <div className="px-3 py-1.5 text-xs text-muted-foreground/70">
        {filter === "attention" ? "暂无待处理任务" : filter === "closed" ? "暂无已关闭任务" : "暂无活跃任务"}
      </div>
    );
  }

  const commitRename = async (taskId: string) => {
    const clean = renameText.trim();
    setRenamingId(null);
    if (!clean) return;
    try {
      await api.updateTask(taskId, { title: clean }, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重命名失败", "error");
    }
  };

  const handleClose = async (task: TaskSummary) => {
    try {
      const res = await api.closeTask(task.id, {}, projectId);
      invalidateProjectTasks(projectId, task.id);
      if (selectedTaskId === task.id) selectTask(null, projectId);
      showToast(res.worktreeCleaned ? "已关闭并自动清理空 Worktree" : "已关闭任务", "success");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.details?.needsWorktreeDecision) {
        onDirtyClosePrompt(task, projectId);
        return;
      }
      showToast(err instanceof Error ? err.message : "关闭失败", "error");
    }
  };

  const handleReopen = async (task: TaskSummary) => {
    try {
      await api.reopenTask(task.id, projectId);
      invalidateProjectTasks(projectId, task.id);
      selectTask(task.id, projectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重新打开失败", "error");
    }
  };

  const handleDelete = async (task: TaskSummary) => {
    try {
      await api.deleteTask(task.id, false, projectId);
      invalidateProjectTasks(projectId, task.id);
      if (selectedTaskId === task.id) selectTask(null, projectId);
      showToast("已删除任务", "success");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (window.confirm(`任务「${task.title}」的 Worktree 还有未合并代码改动，确定强制丢弃并删除吗？`)) {
          await api.deleteTask(task.id, true, projectId);
          invalidateProjectTasks(projectId, task.id);
          if (selectedTaskId === task.id) selectTask(null, projectId);
          showToast("已强制删除任务及沙箱", "success");
        }
        return;
      }
      showToast(err instanceof Error ? err.message : "删除失败", "error");
    }
  };

  return (
    <div className="flex flex-col gap-0.5 px-1.5">
      {items.map((task) => {
        const isSelected = selectedTaskId === task.id && (activeProjectId ?? null) === (projectId ?? null);
        const hasDiff = task.diffStats.additions > 0 || task.diffStats.deletions > 0 || task.diffStats.filesChanged > 0;

        if (renamingId === task.id) {
          return (
            <div key={task.id} className="flex items-center gap-1 rounded-lg bg-accent px-2 py-1">
              <input
                autoFocus
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitRename(task.id);
                  if (e.key === "Escape") setRenamingId(null);
                }}
                onBlur={() => void commitRename(task.id)}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none"
              />
              <button type="button" onClick={() => void commitRename(task.id)} className="text-muted-foreground hover:text-foreground">
                <Check className="size-3.5" />
              </button>
              <button type="button" onClick={() => setRenamingId(null)} className="text-muted-foreground hover:text-foreground">
                <X className="size-3.5" />
              </button>
            </div>
          );
        }

        return (
          <div
            key={task.id}
            data-testid={`sidebar-task-${task.id}`}
            title={`${task.title}${task.branch ? ` · ${task.branch}` : ""} · ${formatRelative(task.updatedAt)}`}
            onClick={() => selectTask(task.id, projectId)}
            className={`group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors ${
              isSelected
                ? "bg-accent font-medium text-foreground"
                : "text-foreground/80 hover:bg-accent/55 hover:text-foreground"
            }`}
          >
            <span
              className={`size-2 shrink-0 rounded-full ${statusDotClass(task.derivedStatus)}`}
              title={statusTooltip(task.derivedStatus)}
            />
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            {hasDiff && (
              <span className="shrink-0 font-mono text-[11px] tabular-nums opacity-85 group-hover:hidden">
                <span className="text-emerald-600 dark:text-emerald-400">+{task.diffStats.additions}</span>
                {task.diffStats.deletions > 0 && (
                  <span className="ml-1 text-red-500 dark:text-red-400">-{task.diffStats.deletions}</span>
                )}
              </span>
            )}
            <div
              className="hidden shrink-0 items-center group-hover:flex"
              onClick={(e) => e.stopPropagation()}
            >
              <Menu>
                <MenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label="任务操作"
                      className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </button>
                  }
                />
                <MenuPopup align="end" sideOffset={4} className="min-w-36">
                  <MenuItem
                    nativeButton
                    onClick={() => {
                      setRenamingId(task.id);
                      setRenameText(task.title);
                    }}
                    render={<button type="button" />}
                  >
                    <Pencil className="size-3.5" />
                    <span>重命名</span>
                  </MenuItem>
                  {task.status === "open" ? (
                    <MenuItem nativeButton onClick={() => void handleClose(task)} render={<button type="button" />}>
                      <Archive className="size-3.5" />
                      <span>关闭任务</span>
                    </MenuItem>
                  ) : (
                    <MenuItem nativeButton onClick={() => void handleReopen(task)} render={<button type="button" />}>
                      <RotateCcw className="size-3.5" />
                      <span>重新打开</span>
                    </MenuItem>
                  )}
                  <MenuSeparator />
                  <MenuItem
                    nativeButton
                    variant="destructive"
                    onClick={() => void handleDelete(task)}
                    render={<button type="button" />}
                  >
                    <Trash2 className="size-3.5" />
                    <span>删除</span>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function Sidebar() {
  const theme = useUiStore((s) => s.theme);
  const toggleTheme = useUiStore((s) => s.toggleTheme);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const taskFilter = useUiStore((s) => s.taskFilter);
  const searchQuery = useUiStore((s) => s.searchQuery);
  const selectTask = useUiStore((s) => s.selectTask);
  const setTaskFilter = useUiStore((s) => s.setTaskFilter);
  const setSearchQuery = useUiStore((s) => s.setSearchQuery);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery();
  const { data: localProject } = useProjectQuery(activeProjectId, !hub?.hubMode);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [dirtyCloseTarget, setDirtyCloseTarget] = useState<{ task: TaskSummary; projectId: string | null } | null>(null);

  if (!sidebarOpen) return null;

  const projects: Array<{ id: string | null; name: string; root: string; runningCount: number }> = hub?.hubMode
    ? (hub.projects as HubProjectSummary[]).map((p) => ({
        id: p.id,
        name: p.name,
        root: p.root,
        runningCount: p.runningCount,
      }))
    : [
        {
          id: null,
          name: localProject?.project?.name ?? "当前项目",
          root: localProject?.root ?? "",
          runningCount: (localProject?.activeRuns ?? []).length,
        },
      ];

  const finishDirtyClose = async (discardWorktree: boolean) => {
    if (!dirtyCloseTarget) return;
    const { task, projectId } = dirtyCloseTarget;
    setDirtyCloseTarget(null);
    try {
      await api.closeTask(task.id, { discardWorktree }, projectId);
      invalidateProjectTasks(projectId, task.id);
      if (useUiStore.getState().selectedTaskId === task.id) selectTask(null, projectId);
      showToast(discardWorktree ? "已关闭任务并清理沙箱" : "已关闭任务（保留沙箱）", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    }
  };

  return (
    <aside
      data-testid="v7-sidebar"
      style={{ width: sidebarWidth }}
      className="flex h-full shrink-0 flex-col border-r border-border bg-muted/40 select-none"
    >
      {/* Top Bar */}
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <button
          type="button"
          className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground"
          onClick={() => selectTask(null, activeProjectId)}
        >
          <BrandMark className="size-5" />
          <span>Workbench</span>
        </button>
        <div className="flex items-center gap-0.5">
          {hub?.hubMode && (
            <Button
              size="icon-xs"
              variant="ghost"
              title="添加本地项目"
              data-testid="sidebar-add-project-btn"
              onClick={() => setAddProjectOpen(true)}
            >
              <FolderPlus className="size-3.5" />
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            title="项目与路由设置"
            data-testid="sidebar-settings-btn"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            title="切换明暗主题"
            onClick={toggleTheme}
          >
            {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
          </Button>
        </div>
      </div>

      {/* Search & Filter */}
      <div className="flex flex-col gap-2 px-2.5 pb-2">
        <div className="flex items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2 py-1 text-xs">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索任务或分支..."
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery("")} className="text-muted-foreground hover:text-foreground">
              <X className="size-3" />
            </button>
          )}
        </div>
        <div className="grid grid-cols-3 rounded-lg bg-muted p-0.5 text-[11px] font-medium">
          {(
            [
              ["open", "活跃"],
              ["attention", "待处理"],
              ["closed", "已关闭"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              data-testid={`sidebar-filter-${val}`}
              onClick={() => setTaskFilter(val)}
              className={`rounded-md py-1 transition-colors ${
                taskFilter === val ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Inline Dirty Worktree Close Confirmation */}
      {dirtyCloseTarget && (
        <div className="mx-2.5 mb-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
          <div className="font-medium text-foreground">沙箱有未合并改动</div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            「{dirtyCloseTarget.task.title}」仍有未合入代码，请选择清理方式：
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button size="xs" variant="outline" onClick={() => void finishDirtyClose(false)}>
              保留 Worktree 仅关闭
            </Button>
            <Button size="xs" variant="destructive" onClick={() => void finishDirtyClose(true)}>
              丢弃改动并清理
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setDirtyCloseTarget(null)}>
              取消
            </Button>
          </div>
        </div>
      )}

      {/* Flat Project -> Task Tree */}
      <div className="flex-1 overflow-y-auto pb-4">
        {projects.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
            <p>还没有纳管任何本地 Git 项目</p>
            <Button size="sm" onClick={() => setAddProjectOpen(true)}>
              <FolderPlus className="size-3.5" />
              <span>添加项目</span>
            </Button>
          </div>
        ) : (
          projects.map((proj) => {
            const key = proj.id ?? "__local__";
            const isCollapsed = Boolean(collapsed[key]);
            return (
              <div key={key} className="mb-2">
                <div className="group flex items-center justify-between px-2.5 py-1">
                  <button
                    type="button"
                    onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))}
                    className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                  >
                    {isCollapsed ? <ChevronRight className="size-3 shrink-0" /> : <ChevronDown className="size-3 shrink-0" />}
                    <span className="truncate">{proj.name}</span>
                    {proj.runningCount > 0 && (
                      <span className="ml-1 inline-flex size-4 items-center justify-center rounded-full bg-blue-500/15 font-mono text-[10px] text-blue-600 dark:text-blue-400">
                        {proj.runningCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    data-testid={`new-task-btn-${key}`}
                    title="新建任务"
                    onClick={async () => {
                      if (hub?.hubMode && proj.id && proj.id !== activeProjectId) {
                        await api.activateHubProject(proj.id).catch(() => {});
                      }
                      selectTask(null, proj.id);
                    }}
                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
                {!isCollapsed && (
                  <ProjectTaskRows
                    projectId={proj.id}
                    filter={taskFilter}
                    searchQuery={searchQuery}
                    onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                  />
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
