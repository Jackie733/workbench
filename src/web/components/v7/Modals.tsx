import { useEffect, useState } from "react";
import { ArrowUp, Folder, FolderGit2, Plus, RefreshCw, Trash2, X } from "lucide-react";
import {
  DEFAULT_PROJECT_AUTOMATION,
  DEFAULT_PROJECT_ROUTING,
  type HarnessId,
  type ProjectCheckCommand,
  type RoutingConfig,
} from "../../../core/types.ts";
import { api, type BrowseDirResponse } from "../../api.ts";
import { queryClient, qk, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";

export function AddProjectModal() {
  const open = useUiStore((s) => s.addProjectOpen);
  const setOpen = useUiStore((s) => s.setAddProjectOpen);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const [dirData, setDirData] = useState<BrowseDirResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [busy, setBusy] = useState(false);

  const browse = async (targetPath?: string) => {
    try {
      const res = await api.browseFs(targetPath);
      setDirData(res);
      setPathInput(res.path);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "浏览目录失败", "error");
    }
  };

  useEffect(() => {
    if (open) void browse();
  }, [open]);

  if (!open) return null;

  const handleAdd = async (targetPath: string) => {
    setBusy(true);
    try {
      const res = await api.addHubProject({ root: targetPath, initPrivacy: "local" });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      selectTask(null, res.project.id);
      setOpen(false);
      showToast(`已添加项目：${res.project.name}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "添加项目失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs">
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold">添加本地项目</h3>
          <Button size="icon-xs" variant="ghost" onClick={() => setOpen(false)}>
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex items-center gap-2 border-b border-border/70 px-4 py-2.5">
          {dirData?.parent && (
            <Button size="icon-xs" variant="outline" onClick={() => void browse(dirData.parent!)}>
              <ArrowUp className="size-3.5" />
            </Button>
          )}
          <input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void browse(pathInput);
            }}
            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1 font-mono text-xs outline-none"
          />
          <Button size="xs" disabled={busy || !pathInput.trim()} onClick={() => void handleAdd(pathInput.trim())}>
            添加当前目录
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {(dirData?.entries ?? []).map((entry) => (
            <div
              key={entry.path}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs hover:bg-accent"
            >
              <button
                type="button"
                onClick={() => void browse(entry.path)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                {entry.isGitRepo ? (
                  <FolderGit2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{entry.name}</span>
              </button>
              {entry.isGitRepo && (
                <Button size="xs" variant="outline" disabled={busy} onClick={() => void handleAdd(entry.path)}>
                  选择
                </Button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ProjectSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const setOpen = useUiStore((s) => s.setSettingsOpen);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery(open);
  const { data: projectData } = useProjectQuery(activeProjectId, open);
  const project = projectData?.project;

  const [routing, setRouting] = useState<RoutingConfig>(DEFAULT_PROJECT_ROUTING);
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoHeal, setAutoHeal] = useState(true);
  const [autoReview, setAutoReview] = useState(true);
  const [checks, setChecks] = useState<ProjectCheckCommand[]>([]);
  const [setupScript, setSetupScript] = useState("");
  const [previewCommand, setPreviewCommand] = useState("");
  const [idleHours, setIdleHours] = useState(24);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!project) return;
    setRouting(project.routing ?? DEFAULT_PROJECT_ROUTING);
    const auto = project.automation ?? DEFAULT_PROJECT_AUTOMATION;
    setAutoCheck(auto.autoCheck);
    setAutoHeal(auto.autoHeal);
    setAutoReview(auto.autoReview);
    setChecks(project.checks?.commands ?? []);
    setSetupScript(project.worktree?.setupScript ?? "");
    setPreviewCommand(project.worktree?.previewCommand ?? "");
    setIdleHours(project.worktree?.autoCleanupIdleHours ?? 24);
  }, [project, open]);

  if (!open || !project) return null;

  const harnesses = hub?.harnesses ?? [];

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateProject(
        {
          routing,
          automation: { autoCheck, autoHeal, autoReview },
          checks: { commands: checks.filter((c) => c.name.trim() && c.command.trim()) },
          worktree: {
            setupScript: setupScript.trim() || undefined,
            previewCommand: previewCommand.trim() || undefined,
            autoCleanupIdleHours: Math.max(0, Math.floor(idleHours)),
          },
        },
        activeProjectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.project(activeProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("项目配置已保存", "success");
      setOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h3 className="text-sm font-semibold">项目设置 · {project.name}</h3>
            <p className="text-[11px] text-muted-foreground">3 角色模型路由、L1 后台自动化闭环、Checks 与 Worktree</p>
          </div>
          <Button size="icon-xs" variant="ghost" onClick={() => setOpen(false)}>
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-5 text-xs">
          {/* 3-Role Routing */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <h4 className="font-semibold text-foreground">3 角色模型路由</h4>
              <Button
                size="xs"
                variant="ghost"
                onClick={async () => {
                  await api.refreshHarnesses();
                  await queryClient.invalidateQueries({ queryKey: qk.hub });
                  showToast("已重新探测本机 CLI 模型", "info");
                }}
              >
                <RefreshCw className="size-3" />
                <span>重新探测 CLI</span>
              </Button>
            </div>
            {(
              [
                ["defaultLead", "常规主力（defaultLead）"],
                ["sotaLead", "旗舰攻坚（sotaLead）"],
                ["reviewer", "独立异构审查（reviewer）"],
              ] as const
            ).map(([role, label]) => (
              <div key={role} className="grid grid-cols-3 items-center gap-2 rounded-xl border border-border/70 p-2.5">
                <span className="font-medium">{label}</span>
                <select
                  value={routing[role].primary.harness}
                  onChange={(e) => {
                    const h = e.target.value as HarnessId;
                    const firstModel = harnesses.find((x) => x.id === h)?.models[0]?.id ?? routing[role].primary.model;
                    setRouting((prev) => ({
                      ...prev,
                      [role]: { ...prev[role], primary: { ...prev[role].primary, harness: h, model: firstModel } },
                    }));
                  }}
                  className="rounded-lg border border-border bg-background px-2 py-1 font-mono text-xs"
                >
                  {(["codex", "qodercn", "opencode", "agy", "omp"] as const).map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
                <input
                  value={routing[role].primary.model}
                  onChange={(e) =>
                    setRouting((prev) => ({
                      ...prev,
                      [role]: { ...prev[role], primary: { ...prev[role].primary, model: e.target.value } },
                    }))
                  }
                  className="rounded-lg border border-border bg-background px-2 py-1 font-mono text-xs"
                  placeholder="模型 ID"
                />
              </div>
            ))}
          </section>

          {/* L1 Automation */}
          <section className="flex flex-col gap-2">
            <h4 className="font-semibold text-foreground">L1 后台异步闭环</h4>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={autoCheck} onChange={(e) => setAutoCheck(e.target.checked)} />
              <span>主程产码后自动运行 Checks</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={autoHeal} onChange={(e) => setAutoHeal(e.target.checked)} />
              <span>Checks 失败时自动修复（上限 2 轮，第 2 轮新会话破局）</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={autoReview} onChange={(e) => setAutoReview(e.target.checked)} />
              <span>Checks 通过后自动触发异构 Reviewer 盲审并回插对话（block 由人决定修不修）</span>
            </label>
          </section>

          {/* Project Checks */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h4 className="font-semibold text-foreground">项目 Checks 命令（仅透明信号，不阻断合并）</h4>
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  setChecks((prev) => [
                    ...prev,
                    { id: `chk-${Date.now().toString(36)}`, name: "Check", command: "", runOnAutoCheck: true },
                  ])
                }
              >
                <Plus className="size-3" />
                <span>添加</span>
              </Button>
            </div>
            {checks.map((c, idx) => (
              <div key={c.id} className="flex items-center gap-2">
                <input
                  value={c.name}
                  onChange={(e) =>
                    setChecks((prev) => prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item)))
                  }
                  placeholder="名称（如 Typecheck）"
                  className="w-32 rounded-lg border border-border bg-background px-2 py-1 text-xs"
                />
                <input
                  value={c.command}
                  onChange={(e) =>
                    setChecks((prev) => prev.map((item, i) => (i === idx ? { ...item, command: e.target.value } : item)))
                  }
                  placeholder="命令（如 bun run typecheck）"
                  className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2 py-1 font-mono text-xs"
                />
                <Button size="icon-xs" variant="ghost" onClick={() => setChecks((prev) => prev.filter((_, i) => i !== idx))}>
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </section>

          {/* Worktree Settings */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h4 className="font-semibold text-foreground">Worktree 隔离与回收</h4>
              <Button
                size="xs"
                variant="outline"
                onClick={async () => {
                  const res = await api.recycleWorktrees(0, activeProjectId);
                  showToast(`已回收 ${res.recycled.length} 个零改动空闲 Worktree`, "info");
                }}
              >
                立即清理空闲 Worktree
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">初始化脚本（setupScript）</span>
                <input
                  value={setupScript}
                  onChange={(e) => setSetupScript(e.target.value)}
                  placeholder="例如：cp -a --reflink=auto $WORKBENCH_PROJECT_ROOT/node_modules ."
                  className="rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">沙箱预览命令（previewCommand）</span>
                <input
                  value={previewCommand}
                  onChange={(e) => setPreviewCommand(e.target.value)}
                  placeholder="例如：bun run dev --port $PORT"
                  className="rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">空闲零改动自动回收阈值（小时，0 为关闭）：</span>
              <input
                type="number"
                min={0}
                value={idleHours}
                onChange={(e) => setIdleHours(Number(e.target.value))}
                className="w-20 rounded-lg border border-border bg-background px-2 py-1 text-xs"
              />
            </label>
          </section>
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
            {saving ? "保存中..." : "保存配置"}
          </Button>
        </div>
      </div>
    </div>
  );
}
